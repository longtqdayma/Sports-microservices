import { AppError } from '@voltgo/common';

export class BookingRepository {
  constructor(pool) { this.pool = pool; }

  async create(client, b) {
    try {
      const { rows } = await client.query(
        `INSERT INTO bookings (id, user_id, user_email, station_id, connector_id, start_at,
                               estimated_kwh, price_per_kwh, amount, status, saga_state, idempotency_key)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'PENDING_PAYMENT','CONNECTOR_RESERVED',$10)
         RETURNING *`,
        [b.id, b.userId, b.userEmail, b.stationId, b.connectorId, b.startAt,
          b.estimatedKwh, b.pricePerKwh, b.amount, b.idempotencyKey || null]);
      return rows[0];
    } catch (e) {
      if (e.code === '23505') throw AppError.conflict('Yêu cầu trùng lặp (idempotency key đã dùng)');
      throw e;
    }
  }

  async findById(id) { const { rows } = await this.pool.query('SELECT * FROM bookings WHERE id=$1', [id]); return rows[0] || null; }

  async lockById(client, id) {
    const { rows } = await client.query('SELECT * FROM bookings WHERE id=$1 FOR UPDATE', [id]);
    return rows[0] || null;
  }

  async findByIdempotencyKey(userId, key) {
    const { rows } = await this.pool.query('SELECT * FROM bookings WHERE user_id=$1 AND idempotency_key=$2', [userId, key]);
    return rows[0] || null;
  }

  async listByUser(userId, { status, limit = 20, offset = 0 }) {
    const params = [userId];
    let where = 'user_id = $1';
    if (status) { params.push(status); where += ` AND status = $${params.length}`; }
    params.push(limit, offset);
    const { rows } = await this.pool.query(
      `SELECT * FROM bookings WHERE ${where} ORDER BY created_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
    return rows;
  }

  /** Transition có guard trạng thái nguồn -> tránh cập nhật sai thứ tự event. */
  async transition(client, id, fromStatuses, toStatus, extra = {}) {
    const { rows } = await client.query(
      `UPDATE bookings SET status=$3,
              saga_state=COALESCE($4, saga_state),
              payment_id=COALESCE($5, payment_id),
              failure_reason=COALESCE($6, failure_reason),
              updated_at=NOW()
        WHERE id=$1 AND status = ANY($2::text[]) RETURNING *`,
      [id, fromStatuses, toStatus, extra.sagaState ?? null, extra.paymentId ?? null, extra.failureReason ?? null]);
    return rows[0] || null;
  }

  async setSagaState(client, id, sagaState, paymentId) {
    await client.query('UPDATE bookings SET saga_state=$2, payment_id=COALESCE($3,payment_id), updated_at=NOW() WHERE id=$1',
      [id, sagaState, paymentId ?? null]);
  }

  toDto(b) {
    return {
      id: b.id, userId: b.user_id, stationId: b.station_id, connectorId: b.connector_id,
      startAt: b.start_at, estimatedKwh: Number(b.estimated_kwh), pricePerKwh: b.price_per_kwh,
      amount: b.amount, currency: 'VND', status: b.status, sagaState: b.saga_state,
      paymentId: b.payment_id, failureReason: b.failure_reason,
      createdAt: b.created_at, updatedAt: b.updated_at
    };
  }
}
