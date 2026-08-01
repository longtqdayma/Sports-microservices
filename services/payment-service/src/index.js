import {
  createApp, gracefulShutdown, createPool, waitForDb, requireAuth, requireInternalKey,
  asyncHandler, AppError, envInt, env, createKafka, createProducer, startOutboxRelay
} from '@voltgo/common';
import { PaymentRepository, PartnerTxLogRepository } from './repository.js';
import { MoMoGateway } from './momo/momo-gateway.js';
import { PaymentService } from './payment-service.js';

const SERVICE = 'payment-service';
const pool = createPool('voltgo_payment');
const repo = new PaymentRepository(pool);
const txLogRepo = new PartnerTxLogRepository(pool);

const { app, logger, finalize } = createApp({ service: SERVICE, readyCheck: () => pool.query('SELECT 1') });
const gateway = new MoMoGateway({ logger, txLogRepo });
const service = new PaymentService({ pool, repo, gateway, logger });

/* --------------------------- Internal: khởi tạo TT ------------------------- */
// Chỉ booking-service được tạo payment (tiền = tài nguyên nhạy cảm nhất).
app.post('/internal/v1/payments', requireInternalKey(), asyncHandler(async (req, res) => {
  const { bookingId, userId, amount, description, extra } = req.body || {};
  const dto = await service.initiatePayment({ bookingId, userId, amount: Number(amount), description, extra });
  res.status(201).json(dto);
}));

/* ------------------------------ Public API -------------------------------- */
app.get('/api/v1/payments/:id', requireAuth('driver', 'operator'), asyncHandler(async (req, res) => {
  res.json(await service.getById(req.params.id, req.user));
}));

app.post('/api/v1/payments/:id/sync', requireAuth('operator'), asyncHandler(async (req, res) => {
  res.json(await service.syncWithPartner(req.params.id));
}));

app.post('/api/v1/payments/:id/refund', requireAuth('operator'), asyncHandler(async (req, res) => {
  const { amount, reason } = req.body || {};
  res.json(await service.refund({
    paymentId: req.params.id,
    amount: amount != null ? Number(amount) : undefined,
    reason, actor: req.user.sub
  }));
}));

app.get('/api/v1/payments/:id/partner-logs', requireAuth('operator'), asyncHandler(async (req, res) => {
  res.json({ items: await txLogRepo.listByPayment(req.params.id) });
}));

/* ------------------------------- MoMo IPN ---------------------------------- */
/**
 * Webhook công khai (không JWT — partner không có token của ta). Bảo vệ bằng:
 *  - Chữ ký HMAC-SHA256 + timing-safe compare
 *  - Rate limit + IP allowlist ở Kong (xem infra/kong/kong.yml)
 *  - Dedupe theo signature (bảng ipn_receipts)
 * MoMo yêu cầu phản hồi HTTP 204 trong 15 giây.
 */
app.post('/api/v1/payments/momo/ipn', asyncHandler(async (req, res) => {
  const started = Date.now();
  txLogRepo.log({
    direction: 'INBOUND', operation: 'ipn',
    requestBody: { ...req.body, signature: '[REDACTED]' }, httpStatus: 204,
    durationMs: 0, correlationId: req.correlationId
  }).catch(() => {});

  const out = await service.handleIpn(req.body || {});
  logger.info({ orderId: req.body?.orderId, ...out, ms: Date.now() - started }, 'ipn_processed');
  res.status(204).end();     // MoMo yêu cầu 204 No Content
}));

/* Trang redirect sau thanh toán (deep-link về mobile app trong thực tế). */
app.get('/api/v1/payments/momo/return', asyncHandler(async (req, res) => {
  const payment = req.query.orderId ? await repo.findByOrderId(req.query.orderId) : null;
  res.json({
    message: 'Đã nhận kết quả từ MoMo. Trạng thái cuối cùng được xác nhận qua IPN.',
    orderId: req.query.orderId,
    providerResultCode: req.query.resultCode,
    booking: payment ? { bookingId: payment.booking_id, paymentStatus: payment.status } : null
  });
}));

app.get('/internal/v1/partner-health', requireInternalKey(), (_req, res) =>
  res.json({ partner: gateway.providerName, circuit: gateway.circuitState, endpoint: env('MOMO_ENDPOINT') }));

finalize();

/* -------------------------------- Bootstrap -------------------------------- */
const kafka = createKafka(SERVICE);
let producer, stopRelay, reconcileTimer;

const PORT = envInt('PORT', 3003);
const server = app.listen(PORT, async () => {
  logger.info({ port: PORT, partner: gateway.providerName, endpoint: env('MOMO_ENDPOINT') }, 'service_started');
  await waitForDb(pool, logger);
  producer = await createProducer(kafka, logger);
  stopRelay = startOutboxRelay({ pool, producer, logger, service: SERVICE });

  // Reconciliation loop — fallback bắt buộc khi IPN thất lạc.
  const runReconcile = async () => {
    try { await service.reconcilePending(); }
    catch (e) { logger.error({ err: e.message }, 'reconcile_failed'); }
  };
  reconcileTimer = setInterval(runReconcile, envInt('RECONCILE_INTERVAL_MS', 30000));
});

gracefulShutdown({
  server, logger,
  closables: [async () => clearInterval(reconcileTimer), async () => stopRelay?.(),
    async () => producer?.disconnect(), async () => pool.end()]
});
