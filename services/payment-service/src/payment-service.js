import { randomUUID, createHash } from 'node:crypto';
import { AppError, withTransaction, enqueueEvent, TOPICS, businessCounter, envInt } from '@voltgo/common';

/**
 * Application service - chứa toàn bộ business rule của bounded context Payment.
 * Không biết Express, không biết MoMo (chỉ biết interface `gateway`).
 */
export class PaymentService {
  constructor({ pool, repo, gateway, logger }) {
    Object.assign(this, { pool, repo, gateway, logger });
  }

  async initiatePayment({ bookingId, userId, amount, description, extra }) {
    if (!bookingId || !userId) throw AppError.badRequest('bookingId và userId là bắt buộc');
    if (!Number.isInteger(amount) || amount < 1000 || amount > 50_000_000) {
      throw AppError.badRequest('amount phải là số nguyên VND trong khoảng 1.000 - 50.000.000');
    }

    // Idempotent: cùng booking gọi lại -> trả về payment đang có, không tạo mới.
    const existing = await this.repo.findActiveByBooking(bookingId);
    if (existing) {
      this.logger.info({ bookingId, paymentId: existing.id }, 'payment_initiate_idempotent_hit');
      return this.toDto(existing);
    }

    const paymentId = `pay_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
    // orderId phải duy nhất tuyệt đối phía partner -> gắn timestamp để retry sau
    // khi FAILED vẫn tạo được orderId mới cho cùng booking.
    const orderId = `VG${Date.now()}${bookingId.slice(-6)}`;
    const expireSeconds = envInt('PAYMENT_EXPIRE_SECONDS', 600);

    const created = await withTransaction(this.pool, (c) => this.repo.create(c, {
      id: paymentId, bookingId, userId, amount, provider: this.gateway.providerName,
      orderId, requestId: orderId, expireSeconds
    }));

    let providerRes;
    try {
      providerRes = await this.gateway.createPayment({
        paymentId, orderId, amount,
        orderInfo: description || `VoltGo - Thanh toan phien sac ${bookingId}`,
        extra: { bookingId, userId, ...extra }
      });
    } catch (e) {
      // Partner lỗi -> đánh dấu FAILED ngay để không giữ khoá unique booking.
      await withTransaction(this.pool, async (c) => {
        await this.repo.transition(c, paymentId, ['PENDING'], 'FAILED', {
          resultCode: e.details?.providerResultCode ?? -1,
          resultMessage: e.details?.providerMessage || e.message
        });
        await enqueueEvent(c, {
          topic: TOPICS.PAYMENT, type: 'payment.failed', key: bookingId,
          payload: { paymentId, bookingId, userId, amount, reason: 'PARTNER_INITIATE_FAILED', detail: e.message }
        });
      });
      businessCounter.inc({ service: 'payment-service', event: 'payment_initiate', outcome: 'partner_error' });
      throw e;
    }

    const final = await withTransaction(this.pool, async (c) => {
      const p = await this.repo.attachProviderData(c, paymentId, providerRes);
      await enqueueEvent(c, {
        topic: TOPICS.PAYMENT, type: 'payment.initiated', key: bookingId,
        payload: { paymentId, bookingId, userId, amount, provider: this.gateway.providerName, orderId }
      });
      return p;
    });

    businessCounter.inc({ service: 'payment-service', event: 'payment_initiate', outcome: 'success' });
    return this.toDto(final);
  }

  /**
   * Xử lý IPN từ partner. Yêu cầu bắt buộc: idempotent (MoMo gửi at-least-once)
   * và phải trả lời trong 15 giây -> mọi việc nặng đẩy qua Kafka.
   */
  async handleIpn(body) {
    const result = this.gateway.verifyIpn(body);   // ném 403 nếu chữ ký sai

    return withTransaction(this.pool, async (client) => {
      // Khoá dedupe XÁC ĐỊNH theo nội dung nghiệp vụ, không dùng trực tiếp
      // signature: nếu partner gửi lại với responseTime khác thì signature đổi,
      // trong khi (orderId, transId, resultCode) mô tả đúng một sự kiện duy nhất.
      const dedupeKey = createHash('sha256')
        .update(`${result.orderId}|${result.partnerTransId}|${result.resultCode}`)
        .digest('hex');
      const fresh = await this.repo.recordIpn(client, dedupeKey, result.orderId, result.resultCode);
      if (!fresh) {
        this.logger.info({ orderId: result.orderId }, 'ipn_duplicate_ignored');
        businessCounter.inc({ service: 'payment-service', event: 'ipn', outcome: 'duplicate' });
        return { handled: true, duplicate: true };
      }

      const payment = await this.repo.lockByOrderId(client, result.orderId);
      if (!payment) throw AppError.notFound(`Không tìm thấy payment cho orderId ${result.orderId}`);

      // Kiểm tra số tiền: chống IPN bị sửa amount.
      if (Number(result.amount) !== Number(payment.amount)) {
        this.logger.error({ orderId: result.orderId, expected: payment.amount, got: result.amount }, 'ipn_amount_mismatch');
        businessCounter.inc({ service: 'payment-service', event: 'ipn', outcome: 'amount_mismatch' });
        throw AppError.unprocessable('Số tiền trong IPN không khớp bản ghi nội bộ');
      }

      if (payment.status !== 'PENDING') {
        this.logger.info({ orderId: result.orderId, status: payment.status }, 'ipn_on_terminal_payment');
        return { handled: true, duplicate: true };
      }

      await this.#applyResult(client, payment, result, 'IPN');
      return { handled: true, duplicate: false, status: result.status };
    });
  }

  /** Reconciliation job: nguồn sự thật thứ hai khi IPN thất lạc. */
  async reconcilePending() {
    const graceSeconds = envInt('RECONCILE_AFTER_SECONDS', 90);
    const stale = await this.repo.findStalePending(graceSeconds);
    let updated = 0;
    for (const p of stale) {
      try {
        const expired = p.expires_at && new Date(p.expires_at) < new Date();
        const result = expired
          ? { status: 'EXPIRED', resultCode: 1005, message: 'Payment window expired', partnerTransId: null }
          : await this.gateway.queryPayment({ paymentId: p.id, orderId: p.order_id });

        if (result.status === 'PENDING') continue;
        await withTransaction(this.pool, async (client) => {
          const locked = await this.repo.lockByOrderId(client, p.order_id);
          if (locked?.status !== 'PENDING') return;
          await this.#applyResult(client, locked, result, 'RECONCILE');
          updated += 1;
        });
      } catch (e) {
        this.logger.warn({ paymentId: p.id, err: e.message }, 'reconcile_item_failed');
      }
    }
    if (updated) this.logger.info({ updated, scanned: stale.length }, 'reconcile_completed');
    return { scanned: stale.length, updated };
  }

  async refund({ paymentId, amount, reason, actor }) {
    const payment = await this.repo.findById(paymentId);
    if (!payment) throw AppError.notFound(`Payment ${paymentId} không tồn tại`);
    if (payment.status !== 'SUCCEEDED') throw AppError.unprocessable(`Chỉ hoàn tiền được giao dịch SUCCEEDED (hiện tại: ${payment.status})`);
    const refundAmount = amount ?? payment.amount;
    const remaining = payment.amount - payment.refunded_amount;
    if (refundAmount <= 0 || refundAmount > remaining) {
      throw AppError.unprocessable(`Số tiền hoàn không hợp lệ. Còn có thể hoàn: ${remaining}`);
    }

    const res = await this.gateway.refundPayment({
      paymentId, orderId: payment.order_id, amount: refundAmount,
      transId: payment.partner_trans_id, description: reason || 'VoltGo refund'
    });

    return withTransaction(this.pool, async (client) => {
      const totalRefunded = payment.refunded_amount + refundAmount;
      const updated = await this.repo.transition(client, paymentId, ['SUCCEEDED'], 'REFUNDED', {
        refundedAmount: totalRefunded, resultMessage: `Refunded ${totalRefunded}/${payment.amount}`
      });
      await enqueueEvent(client, {
        topic: TOPICS.PAYMENT, type: 'payment.refunded', key: payment.booking_id,
        payload: {
          paymentId, bookingId: payment.booking_id, userId: payment.user_id,
          refundAmount, totalRefunded, refundTransId: res.refundTransId, reason, actor
        }
      });
      businessCounter.inc({ service: 'payment-service', event: 'refund', outcome: 'success' });
      return this.toDto(updated);
    });
  }

  async getById(id, requester) {
    const p = await this.repo.findById(id);
    if (!p) throw AppError.notFound(`Payment ${id} không tồn tại`);
    // Ownership check: driver chỉ xem được payment của mình.
    if (requester && !requester.roles.includes('operator') && p.user_id !== requester.sub) {
      throw AppError.forbidden('Không có quyền truy cập giao dịch này');
    }
    return this.toDto(p);
  }

  /** Ép đồng bộ trạng thái với partner theo yêu cầu (dùng cho support/debug). */
  async syncWithPartner(id) {
    const p = await this.repo.findById(id);
    if (!p) throw AppError.notFound(`Payment ${id} không tồn tại`);
    const result = await this.gateway.queryPayment({ paymentId: p.id, orderId: p.order_id });
    if (p.status === 'PENDING' && result.status !== 'PENDING') {
      await withTransaction(this.pool, async (client) => {
        const locked = await this.repo.lockByOrderId(client, p.order_id);
        if (locked?.status === 'PENDING') await this.#applyResult(client, locked, result, 'MANUAL_SYNC');
      });
    }
    return { local: await this.getById(id), partner: { status: result.status, resultCode: result.resultCode, message: result.message } };
  }

  /** Áp kết quả từ partner + phát event trong CÙNG transaction (outbox). */
  async #applyResult(client, payment, result, source) {
    const target = result.status === 'SUCCEEDED' ? 'SUCCEEDED' : result.status === 'EXPIRED' ? 'EXPIRED' : 'FAILED';
    await this.repo.transition(client, payment.id, ['PENDING'], target, {
      partnerTransId: result.partnerTransId, resultCode: result.resultCode, resultMessage: result.message
    });
    const type = target === 'SUCCEEDED' ? 'payment.succeeded' : 'payment.failed';
    await enqueueEvent(client, {
      topic: TOPICS.PAYMENT, type, key: payment.booking_id,
      payload: {
        paymentId: payment.id, bookingId: payment.booking_id, userId: payment.user_id,
        amount: payment.amount, provider: payment.provider, orderId: payment.order_id,
        partnerTransId: result.partnerTransId, resultCode: result.resultCode,
        reason: target === 'SUCCEEDED' ? null : (target === 'EXPIRED' ? 'PAYMENT_EXPIRED' : 'PAYMENT_DECLINED'),
        source
      }
    });
    businessCounter.inc({ service: 'payment-service', event: 'payment_settled', outcome: target.toLowerCase() });
    this.logger.info({ paymentId: payment.id, target, source, resultCode: result.resultCode }, 'payment_settled');
  }

  toDto(p) {
    return {
      id: p.id, bookingId: p.booking_id, userId: p.user_id,
      amount: p.amount, currency: p.currency, provider: p.provider,
      status: p.status, orderId: p.order_id,
      checkout: p.status === 'PENDING' ? { payUrl: p.pay_url, deeplink: p.deeplink, qrCodeUrl: p.qr_code_url } : undefined,
      partnerTransId: p.partner_trans_id, refundedAmount: p.refunded_amount,
      resultCode: p.result_code, resultMessage: p.result_message,
      expiresAt: p.expires_at, createdAt: p.created_at, updatedAt: p.updated_at
    };
  }
}
