import {
  createApp, gracefulShutdown, createPool, waitForDb, requireAuth, requireInternalKey,
  AppError, asyncHandler, env, envInt, businessCounter,
  createKafka, createProducer, startOutboxRelay, enqueueEvent, withTransaction, TOPICS
} from '@voltgo/common';
import { StationRepository } from './repository.js';

const SERVICE = 'station-service';
const pool = createPool('voltgo_station');
const repo = new StationRepository(pool);

const { app, logger, finalize } = createApp({ service: SERVICE, readyCheck: () => pool.query('SELECT 1') });

/* ------------------------------- Public API ------------------------------- */

app.get('/api/v1/stations', requireAuth(), asyncHandler(async (req, res) => {
  const { city, connectorType, lat, lng, radiusKm, limit, offset } = req.query;
  if (connectorType && !['CCS2', 'CHADEMO', 'TYPE2', 'GBT'].includes(connectorType)) {
    throw AppError.badRequest('connectorType không hợp lệ', { connectorType });
  }
  const items = await repo.findStations({
    city,
    connectorType,
    lat: lat ? Number(lat) : null,
    lng: lng ? Number(lng) : null,
    radiusKm: radiusKm ? Number(radiusKm) : 10,
    limit: Math.min(Number(limit) || 20, 100),
    offset: Number(offset) || 0
  });
  res.json({ items, count: items.length });
}));

app.get('/api/v1/stations/:id', requireAuth(), asyncHandler(async (req, res) => {
  const station = await repo.findStationById(req.params.id);
  if (!station) throw AppError.notFound(`Station ${req.params.id} không tồn tại`);
  res.json(station);
}));

app.get('/api/v1/connectors/:id', requireAuth(), asyncHandler(async (req, res) => {
  const c = await repo.findConnector(req.params.id);
  if (!c) throw AppError.notFound(`Connector ${req.params.id} không tồn tại`);
  res.json({
    id: c.id, stationId: c.station_id, stationName: c.station_name, code: c.code,
    connectorType: c.connector_type, powerKw: c.power_kw, status: c.status, pricePerKwh: c.price_per_kwh
  });
}));

/* ------------------- Internal API (chỉ booking-service gọi) ---------------- */
/* Không expose qua Kong. Bảo vệ bằng shared key + NetworkPolicy trên K8s.     */

app.post('/internal/v1/connectors/:id/reserve', requireInternalKey(), asyncHandler(async (req, res) => {
  const { bookingId, holdSeconds = envInt('DEFAULT_HOLD_SECONDS', 900) } = req.body || {};
  if (!bookingId) throw AppError.badRequest('bookingId là bắt buộc');

  const connector = await repo.findConnector(req.params.id);
  if (!connector) throw AppError.notFound(`Connector ${req.params.id} không tồn tại`);
  if (connector.status === 'OUT_OF_SERVICE') throw AppError.unprocessable('Trụ sạc đang bảo trì');

  const reserved = await repo.reserveConnector(req.params.id, bookingId, holdSeconds);
  if (!reserved) {
    businessCounter.inc({ service: SERVICE, event: 'connector_reserve', outcome: 'conflict' });
    throw AppError.conflict('Trụ sạc đã được giữ bởi booking khác', { connectorId: req.params.id });
  }
  businessCounter.inc({ service: SERVICE, event: 'connector_reserve', outcome: 'success' });
  res.status(200).json({
    connectorId: reserved.id, status: reserved.status,
    holdExpiresAt: reserved.hold_expires_at, pricePerKwh: connector.price_per_kwh,
    stationId: connector.station_id, powerKw: connector.power_kw
  });
}));

app.post('/internal/v1/connectors/:id/confirm', requireInternalKey(), asyncHandler(async (req, res) => {
  const { bookingId } = req.body || {};
  const r = await repo.confirmConnector(req.params.id, bookingId);
  if (!r) throw AppError.conflict('Không thể confirm: hold không còn hiệu lực');
  res.json({ connectorId: r.id, status: r.status });
}));

// Compensating action của Saga - phải idempotent tuyệt đối.
app.post('/internal/v1/connectors/:id/release', requireInternalKey(), asyncHandler(async (req, res) => {
  const { bookingId, reason } = req.body || {};
  await repo.releaseConnector(req.params.id, bookingId);
  logger.info({ connectorId: req.params.id, bookingId, reason }, 'connector_released');
  businessCounter.inc({ service: SERVICE, event: 'connector_release', outcome: 'success' });
  res.json({ connectorId: req.params.id, status: 'AVAILABLE' });
}));

finalize();

/* --------------------------------- Bootstrap ------------------------------- */
const kafka = createKafka(`${SERVICE}`);
let producer, stopRelay, sweeper;

const server = app.listen(envInt('PORT', 3001), async () => {
  logger.info({ port: envInt('PORT', 3001) }, 'service_started');
  await waitForDb(pool, logger);
  producer = await createProducer(kafka, logger);
  stopRelay = startOutboxRelay({ pool, producer, logger, service: SERVICE });

  // Background sweeper: giải phóng hold hết hạn (self-healing cho saga dở dang).
  sweeper = setInterval(async () => {
    try {
      const freed = await repo.expireStaleHolds();
      if (freed.length) {
        await withTransaction(pool, async (c) => {
          for (const f of freed) {
            await enqueueEvent(c, {
              topic: TOPICS.CHARGING, type: 'connector.hold_expired',
              key: f.id, payload: { connectorId: f.id, bookingId: f.held_by_booking }
            });
          }
        });
        logger.warn({ count: freed.length }, 'stale_holds_released');
      }
    } catch (e) { logger.error({ err: e.message }, 'sweeper_failed'); }
  }, envInt('SWEEP_INTERVAL_MS', 30000));
});

gracefulShutdown({
  server, logger,
  closables: [async () => clearInterval(sweeper), async () => stopRelay?.(), async () => producer?.disconnect(), async () => pool.end()]
});
