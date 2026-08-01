/**
 * Test tích hợp: khởi động momo-mock thật + một merchant giả lập nhận IPN,
 * chạy trọn vòng đời create -> pay -> IPN -> query -> refund.
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import assert from 'node:assert/strict';
import { sign, verifySignature } from '../services/payment-service/src/momo/signature.js';

const SECRET = 'at67qH6mk8w5Y1nAyMoYKMWACiEi2bsa';
const ACCESS = 'klm05TvNBzhg7h7j';
const PARTNER = 'MOMOBKUN20180529';
const MOCK = 'http://127.0.0.1:3104';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
const ok = (m) => { passed++; console.log(`  ✓ ${m}`); };

// --- merchant giả lập: endpoint IPN ---
const received = [];
const merchant = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => { received.push(JSON.parse(body)); res.writeHead(204).end(); });
});
await new Promise((r) => merchant.listen(3105, r));

const mock = spawn('node', ['services/momo-mock-service/src/index.js'], {
  env: { ...process.env, PORT: '3104', LOG_LEVEL: 'error', MOCK_PUBLIC_URL: MOCK },
  stdio: ['ignore', 'ignore', 'inherit']
});
await sleep(1200);

const post = async (path, body) => {
  const r = await fetch(`${MOCK}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, data: await r.json() };
};

try {
  console.log('MoMo end-to-end flow');
  const orderId = `VG${Date.now()}`;
  const requestId = `${orderId}-1`;
  const base = {
    partnerCode: PARTNER, requestId, orderId, amount: '83250',
    orderInfo: 'VoltGo - sac xe 18.5 kWh', redirectUrl: 'http://merchant/return',
    ipnUrl: 'http://127.0.0.1:3105/ipn', requestType: 'captureWallet', extraData: ''
  };
  base.signature = sign('create', {
    accessKey: ACCESS, amount: base.amount, extraData: '', ipnUrl: base.ipnUrl,
    orderId, orderInfo: base.orderInfo, partnerCode: PARTNER,
    redirectUrl: base.redirectUrl, requestId, requestType: 'captureWallet'
  }, SECRET);

  // 1. create
  const created = await post('/v2/gateway/api/create', base);
  assert.equal(created.data.resultCode, 0);
  assert.ok(created.data.payUrl.includes('/v2/gateway/pay?t='));
  assert.ok(created.data.deeplink.startsWith('momo://'));
  ok('create trả payUrl + deeplink + qrCodeUrl');

  // 2. chữ ký sai bị từ chối
  const bad = await post('/v2/gateway/api/create', { ...base, orderId: `${orderId}X`, signature: 'deadbeef' });
  assert.equal(bad.data.resultCode, 20);
  ok('create với chữ ký sai -> resultCode 20');

  // 3. idempotency: gọi lại cùng orderId
  const again = await post('/v2/gateway/api/create', base);
  assert.equal(again.data.payUrl, created.data.payUrl);
  ok('create lặp cùng orderId -> trả cùng kết quả (idempotent)');

  // 4. query khi chưa thanh toán -> PENDING (1000)
  const qSign = (oid, rid) => sign('query', { accessKey: ACCESS, orderId: oid, partnerCode: PARTNER, requestId: rid }, SECRET);
  let q = await post('/v2/gateway/api/query', { partnerCode: PARTNER, orderId, requestId: 'q1', lang: 'vi', signature: qSign(orderId, 'q1') });
  assert.equal(q.data.resultCode, 1000);
  ok('query trước khi trả tiền -> 1000 (đang xử lý)');

  // 5. user thanh toán -> IPN
  await post('/mock/settle', { orderId, resultCode: 0 });
  await sleep(600);
  assert.equal(received.length, 1);
  const ipn = received[0];
  assert.equal(ipn.orderId, orderId);
  assert.equal(Number(ipn.amount), 83250);
  assert.equal(ipn.resultCode, 0);
  ok('IPN được gửi tới merchant với đúng orderId & amount');

  // 6. merchant verify chữ ký IPN
  const valid = verifySignature('ipn', {
    accessKey: ACCESS, amount: ipn.amount, extraData: ipn.extraData, message: ipn.message,
    orderId: ipn.orderId, orderInfo: ipn.orderInfo, orderType: ipn.orderType,
    partnerCode: ipn.partnerCode, payType: ipn.payType, requestId: ipn.requestId,
    responseTime: ipn.responseTime, resultCode: ipn.resultCode, transId: ipn.transId
  }, SECRET, ipn.signature);
  assert.ok(valid);
  ok('merchant verify chữ ký IPN thành công');

  // 7. query sau thanh toán -> 0
  q = await post('/v2/gateway/api/query', { partnerCode: PARTNER, orderId, requestId: 'q2', lang: 'vi', signature: qSign(orderId, 'q2') });
  assert.equal(q.data.resultCode, 0);
  assert.equal(Number(q.data.transId), Number(ipn.transId));
  ok('query sau thanh toán -> 0 + transId khớp (dùng cho reconciliation)');

  // 8. refund một phần
  const rAmount = '30000';
  const refund = await post('/v2/gateway/api/refund', {
    partnerCode: PARTNER, orderId, requestId: 'rf1', amount: rAmount,
    transId: String(ipn.transId), lang: 'vi', description: 'VoltGo refund',
    signature: sign('refund', {
      accessKey: ACCESS, amount: rAmount, description: 'VoltGo refund', orderId,
      partnerCode: PARTNER, requestId: 'rf1', transId: String(ipn.transId)
    }, SECRET)
  });
  assert.equal(refund.data.resultCode, 0);
  ok('refund một phần thành công');

  // 9. refund vượt số tiền gốc -> từ chối
  const over = await post('/v2/gateway/api/refund', {
    partnerCode: PARTNER, orderId, requestId: 'rf2', amount: '900000',
    transId: String(ipn.transId), lang: 'vi', description: 'x',
    signature: sign('refund', {
      accessKey: ACCESS, amount: '900000', description: 'x', orderId,
      partnerCode: PARTNER, requestId: 'rf2', transId: String(ipn.transId)
    }, SECRET)
  });
  assert.equal(over.data.resultCode, 1007);
  ok('refund vượt hạn mức -> bị từ chối (1007)');

  // 10. chaos: IPN trùng lặp (kiểm tra merchant phải dedupe)
  await post('/mock/chaos', { duplicateIpn: true });
  const o2 = `VG${Date.now()}b`;
  const b2 = { ...base, orderId: o2, requestId: `${o2}-1` };
  b2.signature = sign('create', {
    accessKey: ACCESS, amount: b2.amount, extraData: '', ipnUrl: b2.ipnUrl, orderId: o2,
    orderInfo: b2.orderInfo, partnerCode: PARTNER, redirectUrl: b2.redirectUrl,
    requestId: b2.requestId, requestType: 'captureWallet'
  }, SECRET);
  await post('/v2/gateway/api/create', b2);
  const before = received.length;
  await post('/mock/settle', { orderId: o2, resultCode: 0 });
  await sleep(1400);
  const dupes = received.slice(before).filter((r) => r.orderId === o2);
  assert.equal(dupes.length, 2);
  assert.equal(dupes[0].signature, dupes[1].signature);
  ok('chaos duplicateIpn: gửi 2 IPN cùng signature -> merchant phải dedupe');

  console.log(`\n${passed}/10 test đạt\n`);
} catch (e) {
  console.error('\n✗ THẤT BẠI:', e.message);
  process.exitCode = 1;
} finally {
  mock.kill('SIGKILL');
  merchant.close();
}
