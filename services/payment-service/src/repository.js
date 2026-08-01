import { AppError } from '@voltgo/common';

export class PaymentRepository {
  constructor(pool) { this.pool = pool; }

  async create(client, p) {
    const { rows } = await client.query(
      `INSERT INTO payments (id, booking_id, user_id, amount, currency, provider, order_id,
                             request_id, status, expires_at)
       VALUES ($1,$2,$3,$4,'VND',$5,$6,$7,'PENDING', NOW() + ($8 || ' seconds')::interval)
       RETURNING *`,
      [p.id, p.bookingId, p.userId, p.amount, p.provider, p.orderId, p.requestId, String(p.expireSeconds)]
    ).catch((e) => {
      if (e.code === '23505') throw AppError.conflict('Booking này đã có giao dịch thanh toán đang hoạt động', { bookingId: p.bookingId });
      throw e;
    });
    return rows[0];
  }

  async attachProviderData(client, id, { payUrl, deeplink, qrCodeUrl, requestId }) {
    const { rows } = await client.query(
      `UPDATE payments SET pay_url=$2, deeplink=$3, qr_code_url=$4, request_id=$5, updated_at=NOW()
        WHERE id=$1 RETURNING *`, [id, payUrl, deeplink, qrCodeUrl, requestId]);
    return rows[0];
  }

  findById(id) { return this.#one('SELECT * FROM payments WHERE id = $1', [id]); }
  findByOrderId(orderId) { return this.#one('SELECT * FROM payments WHERE order_id = $1', [orderId]); }
  findActiveByBooking(bookingId) {
    return this.#one(`SELECT * FROM payments WHERE booking_id=$1 AND status IN ('PENDING','SUCCEEDED')
                      ORDER BY created_at DESC LIMIT 1`, [bookingId]);
  }

  /** Lock row trước khi transition trạng thái (chống race giữa IPN và reconciler). */
  async lockByOrderId(client, orderId) {
    const { rows } = await client.query('SELECT * FROM payments WHERE order_id=$1 FOR UPDATE', [orderId]);
    return rows[0] || null;
  }

  /**
   * State machine: PENDING -> SUCCEEDED | FAILED | EXPIRED; SUCCEEDED -> REFUNDED.
   * Guard bằng WHERE status IN (...) nên transition sai sẽ trả rowCount = 0.
   */
  async transition(client, id, fromStatuses, toStatus, extra = {}) {
    const { rows } = await client.query(
      `UPDATE payments
          SET status=$3, partner_trans_id=COALESCE($4, partner_trans_id),
              result_code=COALESCE($5, result_code), result_message=COALESCE($6, result_message),
              refunded_amount=COALESCE($7, refunded_amount), updated_at=NOW()
        WHERE id=$1 AND status = ANY($2::text[])
      RETURNING *`,
      [id, fromStatuses, toStatus, extra.partnerTransId ?? null, extra.resultCode ?? null,
        extra.resultMessage ?? null, extra.refundedAmount ?? null]);
    return rows[0] || null;
  }

  async findStalePending(olderThanSeconds, limit = 50) {
    const { rows } = await this.pool.query(
      `SELECT * FROM payments
        WHERE status='PENDING' AND created_at < NOW() - ($1 || ' seconds')::interval
        ORDER BY created_at ASC LIMIT $2`, [String(olderThanSeconds), limit]);
    return rows;
  }

  /** Chống replay IPN: chữ ký là khoá tự nhiên duy nhất của mỗi notification. */
  async recordIpn(client, dedupeKey, orderId, resultCode) {
    const { rowCount } = await client.query(
      `INSERT INTO ipn_receipts (dedupe_key, order_id, result_code) VALUES ($1,$2,$3)
       ON CONFLICT (dedupe_key) DO NOTHING`, [dedupeKey, orderId, resultCode]);
    return rowCount > 0;
  }

  async #one(sql, params) { const { rows } = await this.pool.query(sql, params); return rows[0] || null; }
}

export class PartnerTxLogRepository {
  constructor(pool) { this.pool = pool; }
  async log({ paymentId, direction, operation, requestBody, responseBody, httpStatus, durationMs, correlationId }) {
    await this.pool.query(
      `INSERT INTO partner_transaction_log
        (payment_id, direction, operation, request_body, response_body, http_status, duration_ms, correlation_id)
       VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6,$7,$8)`,
      [paymentId || null, direction, operation, JSON.stringify(requestBody ?? null),
        JSON.stringify(responseBody ?? null), httpStatus, durationMs, correlationId || null]);
  }
  async listByPayment(paymentId) {
    const { rows } = await this.pool.query(
      'SELECT * FROM partner_transaction_log WHERE payment_id=$1 ORDER BY created_at DESC LIMIT 50', [paymentId]);
    return rows;
  }
}
