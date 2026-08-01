/** Data access layer - tách khỏi HTTP layer, dễ thay đổi persistence. */
export class StationRepository {
  constructor(pool) { this.pool = pool; }

  async findStations({ city, connectorType, lat, lng, radiusKm, limit = 20, offset = 0 }) {
    const where = ["s.status = 'ACTIVE'"];
    const params = [];
    if (city) { params.push(city); where.push(`s.city ILIKE $${params.length}`); }
    if (connectorType) {
      params.push(connectorType);
      where.push(`EXISTS (SELECT 1 FROM connectors c WHERE c.station_id = s.id AND c.connector_type = $${params.length})`);
    }
    // Bounding-box filter trước, tính khoảng cách chính xác sau -> dùng được index.
    if (lat != null && lng != null && radiusKm) {
      const dLat = radiusKm / 111;
      const dLng = radiusKm / (111 * Math.cos((lat * Math.PI) / 180) || 1);
      params.push(lat - dLat, lat + dLat, lng - dLng, lng + dLng);
      where.push(`s.latitude BETWEEN $${params.length - 3} AND $${params.length - 2}`);
      where.push(`s.longitude BETWEEN $${params.length - 1} AND $${params.length}`);
    }
    params.push(limit, offset);
    const sql = `
      SELECT s.*,
             COUNT(c.id) FILTER (WHERE c.status = 'AVAILABLE')::int AS available_connectors,
             COUNT(c.id)::int AS total_connectors
      FROM stations s LEFT JOIN connectors c ON c.station_id = s.id
      WHERE ${where.join(' AND ')}
      GROUP BY s.id
      ORDER BY s.name
      LIMIT $${params.length - 1} OFFSET $${params.length}`;
    const { rows } = await this.pool.query(sql, params);
    return rows.map((r) => this.#toStation(r, lat, lng));
  }

  async findStationById(id) {
    const { rows } = await this.pool.query('SELECT * FROM stations WHERE id = $1', [id]);
    if (!rows[0]) return null;
    const { rows: conns } = await this.pool.query(
      'SELECT id, code, connector_type, power_kw, status FROM connectors WHERE station_id = $1 ORDER BY code', [id]);
    return { ...this.#toStation(rows[0]), connectors: conns.map(this.#toConnector) };
  }

  async findConnector(id) {
    const { rows } = await this.pool.query(
      `SELECT c.*, s.price_per_kwh, s.name AS station_name FROM connectors c
       JOIN stations s ON s.id = c.station_id WHERE c.id = $1`, [id]);
    return rows[0] || null;
  }

  /**
   * Reserve bằng conditional UPDATE (compare-and-swap) -> an toàn khi nhiều
   * request cùng giành 1 trụ, không cần SELECT ... FOR UPDATE.
   * Idempotent: gọi lại với cùng bookingId trả về thành công.
   */
  async reserveConnector(connectorId, bookingId, holdSeconds) {
    const { rows } = await this.pool.query(
      `UPDATE connectors
          SET status = 'RESERVED', held_by_booking = $2,
              hold_expires_at = NOW() + ($3 || ' seconds')::interval,
              version = version + 1
        WHERE id = $1
          AND (status = 'AVAILABLE'
               OR (status = 'RESERVED' AND held_by_booking = $2)
               OR (status = 'RESERVED' AND hold_expires_at < NOW()))
      RETURNING id, status, hold_expires_at, version`,
      [connectorId, bookingId, String(holdSeconds)]);
    return rows[0] || null;
  }

  async confirmConnector(connectorId, bookingId) {
    const { rows } = await this.pool.query(
      `UPDATE connectors SET status = 'OCCUPIED', hold_expires_at = NULL, version = version + 1
        WHERE id = $1 AND held_by_booking = $2 AND status IN ('RESERVED','OCCUPIED')
      RETURNING id, status`, [connectorId, bookingId]);
    return rows[0] || null;
  }

  async releaseConnector(connectorId, bookingId) {
    const { rows } = await this.pool.query(
      `UPDATE connectors SET status = 'AVAILABLE', held_by_booking = NULL,
              hold_expires_at = NULL, version = version + 1
        WHERE id = $1 AND (held_by_booking = $2 OR held_by_booking IS NULL)
      RETURNING id, status`, [connectorId, bookingId]);
    return rows[0] || null;
  }

  /** Dọn hold quá hạn - chạy định kỳ, tránh trụ bị "kẹt" khi saga chết giữa chừng. */
  async expireStaleHolds() {
    const { rows } = await this.pool.query(
      `UPDATE connectors SET status = 'AVAILABLE', held_by_booking = NULL, hold_expires_at = NULL
        WHERE status = 'RESERVED' AND hold_expires_at < NOW()
      RETURNING id, held_by_booking`);
    return rows;
  }

  #toStation(r, lat, lng) {
    return {
      id: r.id, name: r.name, address: r.address, city: r.city,
      location: { latitude: r.latitude, longitude: r.longitude },
      pricePerKwh: r.price_per_kwh, currency: 'VND', operatorId: r.operator_id, status: r.status,
      availableConnectors: r.available_connectors, totalConnectors: r.total_connectors,
      distanceKm: lat != null && lng != null ? round(haversine(lat, lng, r.latitude, r.longitude), 2) : undefined
    };
  }
  #toConnector(c) {
    return { id: c.id, code: c.code, connectorType: c.connector_type, powerKw: c.power_kw, status: c.status };
  }
}

const round = (n, d) => Math.round(n * 10 ** d) / 10 ** d;
function haversine(lat1, lon1, lat2, lon2) {
  const R = 6371, toRad = (x) => (x * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1), dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
