import {
  createApp, gracefulShutdown, createPool, waitForDb, requireAuth, asyncHandler, AppError,
  envInt, createKafka, createProducer, startConsumer, startOutboxRelay, TOPICS
} from '@voltgo/common';
import { BookingRepository } from './repository.js';
import { StationClient, PaymentClient } from './clients.js';
import { BookingSaga } from './booking-saga.js';

const SERVICE = 'booking-service';
const CONSUMER_GROUP = 'booking-payment-consumer';

const pool = createPool('voltgo_booking');
const repo = new BookingRepository(pool);
const { app, logger, finalize } = createApp({ service: SERVICE, readyCheck: () => pool.query('SELECT 1') });

const saga = new BookingSaga({
  pool, repo, logger,
  stationClient: new StationClient(),
  paymentClient: new PaymentClient()
});

/* -------------------------------- Public API ------------------------------- */

app.post('/api/v1/bookings', requireAuth('driver'), asyncHandler(async (req, res) => {
  const { stationId, connectorId, startAt, estimatedKwh } = req.body || {};
  const result = await saga.createBooking({
    user: req.user, stationId, connectorId, startAt, estimatedKwh,
    idempotencyKey: req.headers['idempotency-key']
  });
  if (result.replayed) return res.status(200).json(result);
  res.status(201).json(result);
}));

app.get('/api/v1/bookings', requireAuth('driver', 'operator'), asyncHandler(async (req, res) => {
  const items = await repo.listByUser(req.user.sub, {
    status: req.query.status,
    limit: Math.min(Number(req.query.limit) || 20, 100),
    offset: Number(req.query.offset) || 0
  });
  res.json({ items: items.map((b) => repo.toDto(b)), count: items.length });
}));

app.get('/api/v1/bookings/:id', requireAuth('driver', 'operator'), asyncHandler(async (req, res) => {
  const b = await repo.findById(req.params.id);
  if (!b) throw AppError.notFound(`Booking ${req.params.id} không tồn tại`);
  if (b.user_id !== req.user.sub && !req.user.roles.includes('operator')) {
    throw AppError.forbidden('Không có quyền xem booking này');
  }
  res.json(repo.toDto(b));
}));

app.post('/api/v1/bookings/:id/cancel', requireAuth('driver', 'operator'), asyncHandler(async (req, res) => {
  res.json(await saga.cancelBooking(req.params.id, req.user, req.body?.reason));
}));

finalize();

/* --------------------------------- Bootstrap ------------------------------- */
const kafka = createKafka(SERVICE);
let producer, consumer, stopRelay;

const PORT = envInt('PORT', 3002);
const server = app.listen(PORT, async () => {
  logger.info({ port: PORT }, 'service_started');
  await waitForDb(pool, logger);
  producer = await createProducer(kafka, logger);
  stopRelay = startOutboxRelay({ pool, producer, logger, service: SERVICE });

  consumer = await startConsumer(kafka, {
    groupId: CONSUMER_GROUP,
    topics: [TOPICS.PAYMENT],
    producer, logger,
    handler: (event) => saga.onPaymentEvent(event, CONSUMER_GROUP)
  });
});

gracefulShutdown({
  server, logger,
  closables: [async () => consumer?.disconnect(), async () => stopRelay?.(),
    async () => producer?.disconnect(), async () => pool.end()]
});
