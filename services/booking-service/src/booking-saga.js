import { randomUUID } from 'node:crypto';
import { AppError, withTransaction, enqueueEvent, markProcessed, TOPICS, businessCounter, envInt } from '@voltgo/common';

/**
 * ============================================================================
 * SAGA ORCHESTRATOR — "Book & Pay"
 * ----------------------------------------------------------------------------
 *  T1  Reserve connector          (station-service, sync)   C1 Release connector
 *  T2  Create booking             (local DB)                C2 Cancel booking
 *  T3  Initiate payment           (payment-service, sync)   C3 (payment tự FAILED)
 *  T4  Wait payment.succeeded     (Kafka, async)            C4 Refund
 *  T5  Confirm connector          (station-service, sync)
 *
 * Chọn ORCHESTRATION thay vì choreography: luồng thanh toán cần trạng thái
 * tường minh, thứ tự bù trừ rõ ràng và khả năng truy vết cho đối soát tài chính.
 * ============================================================================
 */
export class BookingSaga {
  constructor({ pool, repo, stationClient, paymentClient, logger }) {
    Object.assign(this, { pool, repo, stationClient, paymentClient, logger });
  }

  async createBooking({ user, stationId, connectorId, startAt, estimatedKwh, idempotencyKey }) {
    /* ------------------------------ Validate ------------------------------ */
    if (!connectorId) throw AppError.badRequest('connectorId là bắt buộc');
    const kwh = Number(estimatedKwh);
    if (!Number.isFinite(kwh) || kwh <= 0 || kwh > 200) throw AppError.badRequest('estimatedKwh phải trong khoảng 0-200');
    const start = startAt ? new Date(startAt) : new Date();
    if (Number.isNaN(start.getTime())) throw AppError.badRequest('startAt không hợp lệ');
    if (start.getTime() < Date.now() - 60_000) throw AppError.badRequest('startAt không được ở quá khứ');
    if (start.getTime() > Date.now() + 7 * 864e5) throw AppError.badRequest('Chỉ đặt trước tối đa 7 ngày');

    if (idempotencyKey) {
      const dup = await this.repo.findByIdempotencyKey(user.sub, idempotencyKey);
      if (dup) return { booking: this.repo.toDto(dup), replayed: true };
    }

    const bookingId = `bkg_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
    const holdSeconds = envInt('CONNECTOR_HOLD_SECONDS', 900);

    /* --------------------------- T1: reserve ------------------------------ */
    let reservation;
    try {
      reservation = await this.stationClient.reserve(connectorId, bookingId, holdSeconds);
    } catch (e) {
      businessCounter.inc({ service: 'booking-service', event: 'booking_create', outcome: 'reserve_failed' });
      throw e;
    }
    if (reservation.stationId !== stationId && stationId) {
      await this.#compensateRelease(connectorId, bookingId, 'STATION_MISMATCH');
      throw AppError.badRequest('connectorId không thuộc stationId đã cung cấp');
    }

    const amount = Math.round(kwh * reservation.pricePerKwh);

    /* ------------------- T2: tạo booking + phát event --------------------- */
    let booking;
    try {
      booking = await withTransaction(this.pool, async (c) => {
        const b = await this.repo.create(c, {
          id: bookingId, userId: user.sub, userEmail: user.email,
          stationId: reservation.stationId, connectorId, startAt: start.toISOString(),
          estimatedKwh: kwh, pricePerKwh: reservation.pricePerKwh, amount, idempotencyKey
        });
        await enqueueEvent(c, {
          topic: TOPICS.BOOKING, type: 'booking.created', key: bookingId,
          payload: { bookingId, userId: user.sub, userEmail: user.email, stationId: reservation.stationId, connectorId, amount, startAt: start.toISOString() }
        });
        return b;
      });
    } catch (e) {
      await this.#compensateRelease(connectorId, bookingId, 'BOOKING_PERSIST_FAILED');
      throw e;
    }

    /* --------------------------- T3: thanh toán --------------------------- */
    let payment;
    try {
      payment = await this.paymentClient.initiate({
        bookingId, userId: user.sub, amount,
        description: `VoltGo - Sac xe tai ${reservation.stationId}`,
        extra: { connectorId, kwh }
      });
      await withTransaction(this.pool, (c) => this.repo.setSagaState(c, bookingId, 'PAYMENT_INITIATED', payment.id));
    } catch (e) {
      // C1 + C2: bù trừ ngược lại theo đúng thứ tự.
      this.logger.error({ bookingId, err: e.message }, 'saga_payment_initiate_failed');
      await withTransaction(this.pool, async (c) => {
        await this.repo.transition(c, bookingId, ['PENDING_PAYMENT'], 'CANCELLED', {
          sagaState: 'COMPENSATED', failureReason: `PAYMENT_INITIATE_FAILED: ${e.message}`
        });
        await enqueueEvent(c, {
          topic: TOPICS.BOOKING, type: 'booking.cancelled', key: bookingId,
          payload: { bookingId, userId: user.sub, reason: 'PAYMENT_INITIATE_FAILED', detail: e.message }
        });
      });
      await this.#compensateRelease(connectorId, bookingId, 'PAYMENT_INITIATE_FAILED');
      businessCounter.inc({ service: 'booking-service', event: 'booking_create', outcome: 'payment_failed' });
      throw e;
    }

    businessCounter.inc({ service: 'booking-service', event: 'booking_create', outcome: 'success' });
    return {
      booking: { ...this.repo.toDto(booking), paymentId: payment.id, sagaState: 'PAYMENT_INITIATED' },
      payment: { id: payment.id, status: payment.status, amount: payment.amount, expiresAt: payment.expiresAt },
      checkout: payment.checkout,
      holdExpiresAt: reservation.holdExpiresAt
    };
  }

  /* ------------------ T4/T5: xử lý event từ payment-service ---------------- */
  async onPaymentEvent(event, consumerGroup) {
    const { type, eventId, data } = event;
    if (!['payment.succeeded', 'payment.failed', 'payment.refunded'].includes(type)) return;

    await withTransaction(this.pool, async (client) => {
      // Idempotent consumer: Kafka at-least-once nên event có thể lặp.
      const fresh = await markProcessed(client, eventId, consumerGroup);
      if (!fresh) { this.logger.debug({ eventId, type }, 'event_already_processed'); return; }

      const booking = await this.repo.lockById(client, data.bookingId);
      if (!booking) { this.logger.warn({ bookingId: data.bookingId, type }, 'booking_not_found_for_event'); return; }

      if (type === 'payment.succeeded') {
        const ok = await this.repo.transition(client, booking.id, ['PENDING_PAYMENT'], 'CONFIRMED', {
          sagaState: 'PAYMENT_CONFIRMED', paymentId: data.paymentId
        });
        if (!ok) { this.logger.info({ bookingId: booking.id, status: booking.status }, 'skip_transition_not_pending'); return; }
        await enqueueEvent(client, {
          topic: TOPICS.BOOKING, type: 'booking.confirmed', key: booking.id,
          payload: {
            bookingId: booking.id, userId: booking.user_id, userEmail: booking.user_email,
            stationId: booking.station_id, connectorId: booking.connector_id,
            startAt: booking.start_at, amount: booking.amount, paymentId: data.paymentId
          }
        });
        businessCounter.inc({ service: 'booking-service', event: 'booking_confirmed', outcome: 'success' });
        // T5 chạy ngoài transaction (side-effect ngoài hệ thống).
        setImmediate(() => this.#confirmConnector(booking));
      } else if (type === 'payment.failed') {
        const ok = await this.repo.transition(client, booking.id, ['PENDING_PAYMENT'], 'CANCELLED', {
          sagaState: 'COMPENSATED', failureReason: data.reason || 'PAYMENT_FAILED'
        });
        if (!ok) return;
        await enqueueEvent(client, {
          topic: TOPICS.BOOKING, type: 'booking.cancelled', key: booking.id,
          payload: { bookingId: booking.id, userId: booking.user_id, userEmail: booking.user_email, reason: data.reason || 'PAYMENT_FAILED' }
        });
        businessCounter.inc({ service: 'booking-service', event: 'booking_cancelled', outcome: 'payment_failed' });
        setImmediate(() => this.#compensateRelease(booking.connector_id, booking.id, data.reason || 'PAYMENT_FAILED'));
      } else if (type === 'payment.refunded') {
        await this.repo.transition(client, booking.id, ['CONFIRMED', 'CANCELLED'], 'REFUNDED', { sagaState: 'REFUNDED' });
        await enqueueEvent(client, {
          topic: TOPICS.BOOKING, type: 'booking.refunded', key: booking.id,
          payload: { bookingId: booking.id, userId: booking.user_id, userEmail: booking.user_email, refundAmount: data.refundAmount }
        });
        setImmediate(() => this.#compensateRelease(booking.connector_id, booking.id, 'REFUNDED'));
      }
    });
  }

  async cancelBooking(bookingId, user, reason) {
    const booking = await this.repo.findById(bookingId);
    if (!booking) throw AppError.notFound(`Booking ${bookingId} không tồn tại`);
    if (booking.user_id !== user.sub && !user.roles.includes('operator')) throw AppError.forbidden('Không có quyền huỷ booking này');
    if (!['PENDING_PAYMENT', 'CONFIRMED'].includes(booking.status)) {
      throw AppError.unprocessable(`Không thể huỷ booking ở trạng thái ${booking.status}`);
    }
    // Đã CONFIRMED nghĩa là đã thu tiền -> phát yêu cầu hoàn tiền (bù trừ C4).
    const needRefund = booking.status === 'CONFIRMED' && booking.payment_id;

    const updated = await withTransaction(this.pool, async (client) => {
      const b = await this.repo.transition(client, bookingId, ['PENDING_PAYMENT', 'CONFIRMED'], 'CANCELLED', {
        sagaState: needRefund ? 'REFUND_REQUESTED' : 'COMPENSATED',
        failureReason: reason || 'CANCELLED_BY_USER'
      });
      if (!b) throw AppError.conflict('Trạng thái booking đã thay đổi, thử lại');
      await enqueueEvent(client, {
        topic: TOPICS.BOOKING, type: 'booking.cancelled', key: bookingId,
        payload: {
          bookingId, userId: booking.user_id, userEmail: booking.user_email,
          reason: reason || 'CANCELLED_BY_USER', refundRequired: needRefund, paymentId: booking.payment_id
        }
      });
      return b;
    });

    await this.#compensateRelease(booking.connector_id, bookingId, 'CANCELLED_BY_USER');
    return { ...this.repo.toDto(updated), refundRequested: needRefund };
  }

  async #confirmConnector(booking) {
    try { await this.stationClient.confirm(booking.connector_id, booking.id); }
    catch (e) { this.logger.error({ bookingId: booking.id, err: e.message }, 'connector_confirm_failed_will_expire'); }
  }

  async #compensateRelease(connectorId, bookingId, reason) {
    try {
      await this.stationClient.release(connectorId, bookingId, reason);
      this.logger.info({ connectorId, bookingId, reason }, 'compensation_release_ok');
    } catch (e) {
      // Không throw: hold sẽ tự hết hạn nhờ sweeper của station-service (self-healing).
      this.logger.error({ connectorId, bookingId, err: e.message }, 'compensation_release_failed_relying_on_ttl');
    }
  }
}
