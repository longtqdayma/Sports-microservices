/**
 * ============================================================================
 * MoMo Partner Mock  —  mô phỏng cổng thanh toán MoMo AIO v2
 * ----------------------------------------------------------------------------
 * Dùng CHÍNH XÁC contract của MoMo thật (endpoint, field, thuật toán chữ ký,
 * resultCode) nên có thể đổi MOMO_ENDPOINT sang https://test-payment.momo.vn
 * mà không sửa một dòng code nào ở payment-service.
 *
 * Mock bổ sung các endpoint /mock/* để mô phỏng lỗi mạng, IPN trễ, IPN trùng —
 * phục vụ kiểm thử resilience (retry, circuit breaker, reconciliation).
 * ============================================================================
 */
import express from 'express';
import crypto from 'node:crypto';
import pino from 'pino';
import client from 'prom-client';
import { sign, verify } from './signature.js';
import { renderPayPage, renderResultPage } from './pay-page.js';

const PORT = parseInt(process.env.PORT || '3004', 10);
const PARTNER_CODE = process.env.MOMO_PARTNER_CODE || 'MOMOBKUN20180529';
const ACCESS_KEY = process.env.MOMO_ACCESS_KEY || 'klm05TvNBzhg7h7j';
const SECRET_KEY = process.env.MOMO_SECRET_KEY || 'at67qH6mk8w5Y1nAyMoYKMWACiEi2bsa';
const PUBLIC_URL = process.env.MOCK_PUBLIC_URL || `http://localhost:${PORT}`;

const logger = pino({ level: process.env.LOG_LEVEL || 'info', base: { service: 'momo-mock' } });
const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry, prefix: 'momo_mock_' });
const txCounter = new client.Counter({
  name: 'momo_mock_transactions_total', help: 'Mock transactions', labelNames: ['operation', 'result'], registers: [registry]
});

/** In-memory store: mock không cần bền vững. */
const transactions = new Map();   // orderId -> transaction
const chaos = { failCreateRate: 0, latencyMs: 0, ipnDelayMs: 0, duplicateIpn: false, dropIpn: false };

const app = express();
app.use(express.json({ limit: '256kb' }));
app.use((req, _res, next) => { if (!req.path.startsWith('/metrics')) logger.info({ m: req.method, p: req.path }, 'req'); next(); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Date.now();
const fail = (res, code, message) => res.status(200).json({ partnerCode: PARTNER_CODE, resultCode: code, message });

/* ------------------------- POST /v2/gateway/api/create -------------------- */
app.post('/v2/gateway/api/create', async (req, res) => {
  if (chaos.latencyMs) await sleep(chaos.latencyMs);
  if (Math.random() < chaos.failCreateRate) {
    txCounter.inc({ operation: 'create', result: 'chaos_500' });
    return res.status(500).json({ message: 'Simulated partner outage' });
  }

  const b = req.body || {};
  const required = ['partnerCode', 'requestId', 'orderId', 'amount', 'orderInfo', 'redirectUrl', 'ipnUrl', 'requestType', 'signature'];
  const missing = required.filter((k) => b[k] === undefined || b[k] === null || b[k] === '');
  if (missing.length) { txCounter.inc({ operation: 'create', result: 'bad_format' }); return fail(res, 22, `Missing fields: ${missing.join(',')}`); }
  if (b.partnerCode !== PARTNER_CODE) return fail(res, 21, 'Invalid partnerCode');

  const ok = verify('create', {
    accessKey: ACCESS_KEY, amount: b.amount, extraData: b.extraData ?? '', ipnUrl: b.ipnUrl,
    orderId: b.orderId, orderInfo: b.orderInfo, partnerCode: b.partnerCode,
    redirectUrl: b.redirectUrl, requestId: b.requestId, requestType: b.requestType
  }, SECRET_KEY, b.signature);
  if (!ok) { txCounter.inc({ operation: 'create', result: 'bad_signature' }); return fail(res, 20, 'Signature does not match'); }

  // Idempotency: MoMo trả về trạng thái mới nhất nếu orderId đã tồn tại.
  const existing = transactions.get(b.orderId);
  if (existing) {
    txCounter.inc({ operation: 'create', result: 'idempotent_replay' });
    return res.status(200).json(existing.createResponse);
  }

  const token = Buffer.from(`${b.partnerCode}|${b.orderId}`).toString('base64url');
  const tx = {
    orderId: b.orderId, requestId: b.requestId, amount: Number(b.amount), orderInfo: b.orderInfo,
    ipnUrl: b.ipnUrl, redirectUrl: b.redirectUrl, extraData: b.extraData ?? '',
    requestType: b.requestType, resultCode: 1000, message: 'Giao dich dang duoc xu ly',
    transId: Math.floor(Math.random() * 9e12) + 1e12, createdAt: now(), token, refunds: []
  };
  tx.createResponse = {
    partnerCode: b.partnerCode, orderId: b.orderId, requestId: b.requestId, amount: Number(b.amount),
    responseTime: now(), message: 'Successful.', resultCode: 0,
    payUrl: `${PUBLIC_URL}/v2/gateway/pay?t=${token}`,
    deeplink: `momo://app?action=payWithApp&t=${token}`,
    qrCodeUrl: `${PUBLIC_URL}/v2/gateway/qr?t=${token}`
  };
  transactions.set(b.orderId, tx);
  txCounter.inc({ operation: 'create', result: 'success' });
  logger.info({ orderId: tx.orderId, amount: tx.amount }, 'transaction_created');
  res.status(200).json(tx.createResponse);
});

/* -------------------------- POST /v2/gateway/api/query -------------------- */
app.post('/v2/gateway/api/query', async (req, res) => {
  if (chaos.latencyMs) await sleep(chaos.latencyMs);
  const b = req.body || {};
  const ok = verify('query', { accessKey: ACCESS_KEY, orderId: b.orderId, partnerCode: b.partnerCode, requestId: b.requestId }, SECRET_KEY, b.signature);
  if (!ok) return fail(res, 20, 'Signature does not match');

  const tx = transactions.get(b.orderId);
  if (!tx) { txCounter.inc({ operation: 'query', result: 'not_found' }); return fail(res, 1005, 'Order not found or expired'); }

  const payload = {
    partnerCode: PARTNER_CODE, orderId: tx.orderId, requestId: b.requestId, extraData: tx.extraData,
    amount: tx.amount, transId: tx.transId, payType: 'qr', responseTime: now(),
    resultCode: tx.resultCode, message: tx.message
  };
  payload.signature = sign('queryResponse', { accessKey: ACCESS_KEY, ...payload }, SECRET_KEY);
  txCounter.inc({ operation: 'query', result: String(tx.resultCode) });
  res.status(200).json(payload);
});

/* ------------------------- POST /v2/gateway/api/refund -------------------- */
app.post('/v2/gateway/api/refund', async (req, res) => {
  const b = req.body || {};
  const ok = verify('refund', {
    accessKey: ACCESS_KEY, amount: b.amount, description: b.description ?? '',
    orderId: b.orderId, partnerCode: b.partnerCode, requestId: b.requestId, transId: b.transId
  }, SECRET_KEY, b.signature);
  if (!ok) return fail(res, 20, 'Signature does not match');

  const original = [...transactions.values()].find((t) => t.transId === Number(b.transId));
  if (!original) return fail(res, 1005, 'Original transaction not found');
  if (original.resultCode !== 0) return fail(res, 1006, 'Transaction is not refundable');
  const refunded = original.refunds.reduce((s, r) => s + r.amount, 0);
  if (refunded + Number(b.amount) > original.amount) return fail(res, 1007, 'Refund amount exceeds original amount');

  const refund = { transId: Math.floor(Math.random() * 9e12) + 1e12, amount: Number(b.amount), at: now() };
  original.refunds.push(refund);
  txCounter.inc({ operation: 'refund', result: 'success' });
  res.status(200).json({
    partnerCode: PARTNER_CODE, orderId: b.orderId, requestId: b.requestId,
    amount: refund.amount, transId: refund.transId, resultCode: 0,
    message: 'Successful.', responseTime: now()
  });
});

/* ---------------- Trang thanh toán giả lập (thay cho app MoMo) ------------- */
app.get('/v2/gateway/pay', (req, res) => {
  const tx = [...transactions.values()].find((t) => t.token === req.query.t);
  if (!tx) return res.status(404).send('Transaction not found or expired');
  res.type('html').send(renderPayPage(tx));
});

app.post('/v2/gateway/pay/submit', express.urlencoded({ extended: false }), async (req, res) => {
  const tx = transactions.get(req.body.orderId);
  if (!tx) return res.status(404).send('Transaction not found');
  const resultCode = parseInt(req.body.resultCode, 10);
  await settle(tx, resultCode);
  res.type('html').send(renderResultPage(tx, resultCode));
});

/* --------------------------- Mock control plane --------------------------- */
// Cho phép script demo/CI điều khiển kết quả thanh toán mà không cần mở browser.
app.post('/mock/settle', async (req, res) => {
  const { orderId, resultCode = 0 } = req.body || {};
  const tx = transactions.get(orderId);
  if (!tx) return res.status(404).json({ error: 'ORDER_NOT_FOUND', orderId });
  await settle(tx, Number(resultCode));
  res.json({ orderId, resultCode: tx.resultCode, message: tx.message, transId: tx.transId, ipnDelivered: !chaos.dropIpn });
});

app.get('/mock/transactions', (_req, res) => res.json({
  count: transactions.size,
  items: [...transactions.values()].map(({ createResponse, ...t }) => t)
}));

app.post('/mock/chaos', (req, res) => { Object.assign(chaos, req.body || {}); res.json(chaos); });
app.get('/mock/chaos', (_req, res) => res.json(chaos));
app.get('/mock/thankyou', (req, res) => res.type('html').send(
  `<div style="font-family:system-ui;padding:48px;text-align:center">
     <h2>Đã quay lại VoltGo</h2><pre>${JSON.stringify(req.query, null, 2)}</pre></div>`));

app.get('/healthz', (_req, res) => res.json({ status: 'UP', service: 'momo-mock' }));
app.get('/readyz', (_req, res) => res.json({ status: 'READY' }));
app.get('/metrics', async (_req, res) => { res.set('Content-Type', registry.contentType); res.end(await registry.metrics()); });

/* ------------------------------ IPN dispatcher ---------------------------- */
/**
 * MoMo gửi IPN theo cơ chế at-least-once và kỳ vọng merchant trả HTTP 204
 * trong 15 giây. Mock tái hiện đúng hành vi này, kể cả retry khi merchant lỗi.
 */
async function settle(tx, resultCode) {
  tx.resultCode = resultCode;
  tx.message = resultCode === 0 ? 'Successful.' : resultCode === 1006 ? 'Transaction denied by user.' : 'Transaction failed.';
  tx.settledAt = now();
  txCounter.inc({ operation: 'settle', result: String(resultCode) });

  if (chaos.dropIpn) { logger.warn({ orderId: tx.orderId }, 'ipn_dropped_by_chaos'); return; }
  const send = async () => {
    if (chaos.ipnDelayMs) await sleep(chaos.ipnDelayMs);
    await deliverIpn(tx);
    if (chaos.duplicateIpn) { await sleep(500); await deliverIpn(tx); }
  };
  send().catch((e) => logger.error({ err: e.message, orderId: tx.orderId }, 'ipn_dispatch_failed'));
}

async function deliverIpn(tx, attempt = 0) {
  // Payload được tính MỘT LẦN và tái sử dụng cho mọi lần gửi lại: MoMo thật cũng
  // retry đúng nguyên body, nên merchant có thể dedupe theo nội dung/chữ ký.
  if (!tx.ipnPayload) {
    const payload = {
      partnerCode: PARTNER_CODE, orderId: tx.orderId, requestId: tx.requestId, amount: tx.amount,
      orderInfo: tx.orderInfo, orderType: 'momo_wallet', transId: tx.transId,
      resultCode: tx.resultCode, message: tx.message, payType: 'qr',
      responseTime: now(), extraData: tx.extraData
    };
    payload.signature = sign('ipn', { accessKey: ACCESS_KEY, ...payload }, SECRET_KEY);
    tx.ipnPayload = payload;
  }
  const payload = tx.ipnPayload;
  try {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 15000);
    const r = await fetch(tx.ipnUrl, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload), signal: ac.signal
    });
    clearTimeout(t);
    logger.info({ orderId: tx.orderId, status: r.status, attempt }, 'ipn_delivered');
    if (r.status >= 500 && attempt < 3) throw new Error(`merchant ${r.status}`);
  } catch (e) {
    if (attempt < 3) {
      const delay = 1000 * 2 ** attempt;
      logger.warn({ orderId: tx.orderId, attempt, delay, err: e.message }, 'ipn_retry');
      setTimeout(() => deliverIpn(tx, attempt + 1), delay);
    } else {
      logger.error({ orderId: tx.orderId, err: e.message }, 'ipn_gave_up');
    }
  }
}

const server = app.listen(PORT, () => logger.info({ port: PORT, partnerCode: PARTNER_CODE }, 'momo_mock_started'));
process.on('SIGTERM', () => server.close(() => process.exit(0)));
