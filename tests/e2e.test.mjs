/**
 * INTEGRATION TEST — toàn bộ saga trên Postgres thật + MoMo mock thật.
 * Kafka thay bằng in-memory bus (KAFKA_ENABLED=false), Keycloak thay bằng
 * AUTH_MODE=none. Mọi logic nghiệp vụ, SQL, chữ ký, IPN đều là thật.
 */
import assert from 'node:assert/strict';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
const ok = (m) => { passed++; console.log(`  ✓ ${m}`); };

Object.assign(process.env, {
  NODE_ENV: 'test', LOG_LEVEL: 'error',
  POSTGRES_HOST: '/tmp', POSTGRES_PORT: '5433',
  POSTGRES_USER: 'voltgo', POSTGRES_PASSWORD: ' ',
  // Kafka thay bằng in-memory bus -> vì vậy test chạy CẢ 5 service trong CÙNG
  // một tiến trình (bus là EventEmitter in-process). Mỗi service vẫn nghe cổng
  // riêng và gọi nhau qua HTTP thật, nên toàn bộ contract HTTP vẫn được kiểm chứng.
  KAFKA_ENABLED: 'false', AUTH_MODE: 'none',
  INTERNAL_API_KEY: 'test-key',
  OIDC_ISSUER: 'http://x', OIDC_JWKS_URI: 'http://x/certs',
  STATION_SERVICE_URL: 'http://127.0.0.1:3001',
  PAYMENT_SERVICE_URL: 'http://127.0.0.1:3003',
  MOCK_PUBLIC_URL: 'http://127.0.0.1:3004',
  MOMO_ENDPOINT: 'http://127.0.0.1:3004',
  MOMO_PARTNER_CODE: 'MOMOBKUN20180529',
  MOMO_ACCESS_KEY: 'klm05TvNBzhg7h7j',
  MOMO_SECRET_KEY: 'at67qH6mk8w5Y1nAyMoYKMWACiEi2bsa',
  MOMO_REQUEST_TYPE: 'captureWallet',
  MOMO_IPN_URL: 'http://127.0.0.1:3003/api/v1/payments/momo/ipn',
  MOMO_REDIRECT_URL: 'http://127.0.0.1/return',
  RECONCILE_INTERVAL_MS: '3000', RECONCILE_AFTER_SECONDS: '4',
  SWEEP_INTERVAL_MS: '5000'
});

const MOMO = 'http://127.0.0.1:3004';
const STATION = 'http://127.0.0.1:3001';
const BOOKING = 'http://127.0.0.1:3002';
const PAYMENT = 'http://127.0.0.1:3003';
const NOTIF = 'http://127.0.0.1:3005';

await import('../services/momo-mock-service/src/index.js');
await import('../services/station-service/src/index.js');
await import('../services/payment-service/src/index.js');
await import('../services/booking-service/src/index.js');
await import('../services/notification-service/src/index.js');

const j = async (url, opts = {}) => {
  const r = await fetch(url, {
    ...opts,
    headers: { 'content-type': 'application/json', 'x-debug-user': 'user-demo-1', ...(opts.headers || {}) }
  });
  const t = await r.text();
  return { status: r.status, data: t ? JSON.parse(t) : null };
};

try {
  process.stdout.write('  chờ services khởi động');
  for (let i = 0; i < 40; i++) {
    await sleep(500); process.stdout.write('.');
    try {
      const all = await Promise.all([3001, 3002, 3003, 3004, 3005].map((p) => fetch(`http://127.0.0.1:${p}/healthz`)));
      if (all.every((r) => r.ok)) break;
    } catch { /* retry */ }
  }
  console.log('\n\nVoltGo end-to-end (Postgres thật + MoMo mock thật)');

  /* ------------------------------ 1. Discovery --------------------------- */
  const st = await j(`${STATION}/api/v1/stations?lat=20.97&lng=105.75&radiusKm=25`);
  assert.equal(st.status, 200);
  assert.ok(st.data.items.length >= 1);
  assert.ok(st.data.items[0].distanceKm >= 0);
  ok(`tìm trạm theo toạ độ: ${st.data.items.length} trạm, gần nhất ${st.data.items[0].distanceKm} km`);

  const detail = await j(`${STATION}/api/v1/stations/st_hn_lotte`);
  const connectorId = detail.data.connectors.find((c) => c.status === 'AVAILABLE').id;
  ok(`chi tiết trạm trả về ${detail.data.connectors.length} trụ, chọn ${connectorId}`);

  /* --------------------- 2. Happy path: đặt & thanh toán ------------------ */
  const bk = await j(`${BOOKING}/api/v1/bookings`, {
    method: 'POST',
    headers: { 'idempotency-key': 'idem-happy-1' },
    body: JSON.stringify({ stationId: 'st_hn_lotte', connectorId, estimatedKwh: 18.5 })
  });
  assert.equal(bk.status, 201);
  assert.equal(bk.data.booking.status, 'PENDING_PAYMENT');
  assert.equal(bk.data.booking.amount, Math.round(18.5 * 4500));
  assert.ok(bk.data.checkout.payUrl.includes('/v2/gateway/pay'));
  const { id: bookingId } = bk.data.booking;
  const paymentId = bk.data.payment.id;
  ok(`saga T1-T3: booking ${bookingId}, amount ${bk.data.booking.amount}đ, payUrl từ MoMo`);

  const conn = await j(`${STATION}/api/v1/connectors/${connectorId}`);
  assert.equal(conn.data.status, 'RESERVED');
  ok('trụ chuyển sang RESERVED (T1 reserve thành công)');

  const replay = await j(`${BOOKING}/api/v1/bookings`, {
    method: 'POST', headers: { 'idempotency-key': 'idem-happy-1' },
    body: JSON.stringify({ stationId: 'st_hn_lotte', connectorId, estimatedKwh: 18.5 })
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.data.booking.id, bookingId);
  ok('gửi lại cùng Idempotency-Key -> trả booking cũ, không tạo trùng');

  /* ------------------------- 3. Thanh toán + IPN -------------------------- */
  const pay = await j(`${PAYMENT}/api/v1/payments/${paymentId}`);
  const orderId = pay.data.orderId;
  await j(`${MOMO}/mock/settle`, { method: 'POST', body: JSON.stringify({ orderId, resultCode: 0 }) });

  let bStatus;
  for (let i = 0; i < 30; i++) {
    await sleep(300);
    bStatus = (await j(`${BOOKING}/api/v1/bookings/${bookingId}`)).data.status;
    if (bStatus === 'CONFIRMED') break;
  }
  assert.equal(bStatus, 'CONFIRMED');
  ok('IPN -> payment SUCCEEDED -> event -> saga T4 -> booking CONFIRMED');

  const paid = await j(`${PAYMENT}/api/v1/payments/${paymentId}`);
  assert.equal(paid.data.status, 'SUCCEEDED');
  assert.ok(paid.data.partnerTransId);
  ok(`payment SUCCEEDED, lưu transId của MoMo = ${paid.data.partnerTransId}`);

  await sleep(500);
  const connAfter = await j(`${STATION}/api/v1/connectors/${connectorId}`);
  assert.equal(connAfter.data.status, 'OCCUPIED');
  ok('saga T5: trụ chuyển RESERVED -> OCCUPIED');

  let notis, types = [];
  for (let i = 0; i < 20; i++) {              // outbox relay poll mỗi 1s
    await sleep(400);
    notis = await j(`${NOTIF}/api/v1/notifications`);
    types = notis.data.items.map((n) => n.template);
    if (types.includes('booking.confirmed')) break;
  }
  assert.ok(types.includes('booking.confirmed'), `templates: ${types}`);
  assert.ok(types.includes('payment.succeeded'));
  ok(`notification-service nhận ${notis.data.count} event qua message bus: ${[...new Set(types)].join(', ')}`);

  /* ---------------------- 4. IPN lặp lại (at-least-once) ------------------ */
  const before = (await j(`${PAYMENT}/api/v1/payments/${paymentId}`)).data;
  await j(`${MOMO}/mock/settle`, { method: 'POST', body: JSON.stringify({ orderId, resultCode: 0 }) });
  await sleep(800);
  const after = (await j(`${PAYMENT}/api/v1/payments/${paymentId}`)).data;
  assert.equal(after.status, 'SUCCEEDED');
  assert.equal(after.updatedAt, before.updatedAt);
  ok('IPN gửi lại lần 2 bị dedupe: trạng thái & updatedAt không đổi');

  /* --------------------- 5. Compensation: user huỷ ------------------------ */
  const c2 = detail.data.connectors.filter((c) => c.status === 'AVAILABLE' && c.id !== connectorId)[0].id;
  const bk2 = await j(`${BOOKING}/api/v1/bookings`, {
    method: 'POST', body: JSON.stringify({ stationId: 'st_hn_lotte', connectorId: c2, estimatedKwh: 8 })
  });
  const p2 = await j(`${PAYMENT}/api/v1/payments/${bk2.data.payment.id}`);
  await j(`${MOMO}/mock/settle`, { method: 'POST', body: JSON.stringify({ orderId: p2.data.orderId, resultCode: 1006 }) });
  let s2;
  for (let i = 0; i < 30; i++) {
    await sleep(300);
    s2 = (await j(`${BOOKING}/api/v1/bookings/${bk2.data.booking.id}`)).data.status;
    if (s2 === 'CANCELLED') break;
  }
  assert.equal(s2, 'CANCELLED');
  await sleep(600);
  assert.equal((await j(`${STATION}/api/v1/connectors/${c2}`)).data.status, 'AVAILABLE');
  ok('user huỷ trên MoMo -> booking CANCELLED + trụ được release (compensation C1)');

  /* ------------- 6. Reconciliation khi IPN thất lạc hoàn toàn ------------- */
  await j(`${MOMO}/mock/chaos`, { method: 'POST', body: JSON.stringify({ dropIpn: true }) });
  const c3 = (await j(`${STATION}/api/v1/stations/st_hn_vinhomes`)).data.connectors
    .find((c) => c.status === 'AVAILABLE').id;
  const bk3 = await j(`${BOOKING}/api/v1/bookings`, {
    method: 'POST', body: JSON.stringify({ stationId: 'st_hn_vinhomes', connectorId: c3, estimatedKwh: 12 })
  });
  const p3 = await j(`${PAYMENT}/api/v1/payments/${bk3.data.payment.id}`);
  await j(`${MOMO}/mock/settle`, { method: 'POST', body: JSON.stringify({ orderId: p3.data.orderId, resultCode: 0 }) });
  await sleep(1500);
  assert.equal((await j(`${PAYMENT}/api/v1/payments/${bk3.data.payment.id}`)).data.status, 'PENDING');
  ok('IPN bị mất -> payment vẫn PENDING (đúng như sự cố thật)');

  let s3;
  for (let i = 0; i < 40; i++) {
    await sleep(500);
    s3 = (await j(`${BOOKING}/api/v1/bookings/${bk3.data.booking.id}`)).data.status;
    if (s3 === 'CONFIRMED') break;
  }
  assert.equal(s3, 'CONFIRMED');
  ok('reconciliation job tự query MoMo, phát hiện đã thu tiền -> booking CONFIRMED');
  await j(`${MOMO}/mock/chaos`, { method: 'POST', body: JSON.stringify({ dropIpn: false }) });

  /* ------------------------ 7. Bảo mật: IPN giả mạo ---------------------- */
  const forged = await j(`${PAYMENT}/api/v1/payments/momo/ipn`, {
    method: 'POST',
    body: JSON.stringify({
      partnerCode: 'MOMOBKUN20180529', orderId, requestId: 'x', amount: 1,
      orderInfo: 'hack', orderType: 'momo_wallet', transId: 1, resultCode: 0,
      message: 'Successful.', payType: 'qr', responseTime: Date.now(),
      extraData: '', signature: 'f'.repeat(64)
    })
  });
  assert.equal(forged.status, 403);
  ok('IPN chữ ký giả -> 403 FORBIDDEN');

  /* ---------------------------- 8. Refund -------------------------------- */
  const refund = await j(`${PAYMENT}/api/v1/payments/${paymentId}/refund`, {
    method: 'POST', body: JSON.stringify({ amount: 40000, reason: 'Trụ hỏng' })
  });
  assert.equal(refund.status, 200);
  assert.equal(refund.data.status, 'REFUNDED');
  assert.equal(refund.data.refundedAmount, 40000);
  await sleep(800);
  assert.equal((await j(`${BOOKING}/api/v1/bookings/${bookingId}`)).data.status, 'REFUNDED');
  ok('operator hoàn tiền -> gọi MoMo refund -> event -> booking REFUNDED');

  /* -------------------- 9. Chống tranh chấp cùng 1 trụ ------------------- */
  const c4 = (await j(`${STATION}/api/v1/stations/st_hn_aeon`)).data.connectors
    .find((c) => c.status === 'AVAILABLE').id;
  const race = await Promise.all([1, 2, 3, 4, 5].map(() =>
    j(`${BOOKING}/api/v1/bookings`, {
      method: 'POST', body: JSON.stringify({ stationId: 'st_hn_aeon', connectorId: c4, estimatedKwh: 5 })
    })));
  const created = race.filter((r) => r.status === 201).length;
  const conflicts = race.filter((r) => r.status === 409).length;
  assert.equal(created, 1, `chỉ 1 request được thắng, thực tế ${created}`);
  ok(`5 request đồng thời giành 1 trụ -> 1 thành công, ${conflicts} nhận 409 CONFLICT`);

  /* ------------------------- 10. Observability --------------------------- */
  const metrics = await (await fetch(`${PAYMENT}/metrics`)).text();
  assert.ok(metrics.includes('voltgo_partner_call_duration_seconds'));
  assert.ok(metrics.includes('voltgo_business_events_total'));
  assert.ok(metrics.includes('voltgo_outbox_pending_messages'));
  ok('/metrics expose đủ metric nghiệp vụ + partner cho Prometheus');

  console.log(`\n${passed}/${passed} test đạt\n`);
} catch (e) {
  console.error('\n✗ THẤT BẠI:', e.message, '\n', e.stack?.split('\n')[1] || '');
  process.exitCode = 1;
} finally {
  await sleep(200);
  process.exit(process.exitCode || 0);
}
