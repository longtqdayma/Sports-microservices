/**
 * Kiểm thử tương thích chữ ký với tài liệu MoMo AIO v2.
 * Chạy: node tests/signature.test.mjs
 */
import assert from 'node:assert/strict';
import { sign, buildRaw, verifySignature } from '../services/payment-service/src/momo/signature.js';
import { sign as mockSign } from '../services/momo-mock-service/src/signature.js';

const SECRET = 'at67qH6mk8w5Y1nAyMoYKMWACiEi2bsa';
const ACCESS = 'klm05TvNBzhg7h7j';
let passed = 0;
const t = (name, fn) => { fn(); passed++; console.log(`  ✓ ${name}`); };

console.log('MoMo signature contract');

t('raw string của create đúng thứ tự trường theo tài liệu', () => {
  const raw = buildRaw('create', {
    accessKey: ACCESS, amount: '10000', extraData: '', ipnUrl: 'https://x/ipn',
    orderId: 'ORD1', orderInfo: 'test', partnerCode: 'MOMOBKUN20180529',
    redirectUrl: 'https://x/r', requestId: 'REQ1', requestType: 'captureWallet'
  });
  assert.equal(raw,
    'accessKey=klm05TvNBzhg7h7j&amount=10000&extraData=&ipnUrl=https://x/ipn&orderId=ORD1' +
    '&orderInfo=test&partnerCode=MOMOBKUN20180529&redirectUrl=https://x/r&requestId=REQ1&requestType=captureWallet');
});

t('payment-service và momo-mock sinh cùng một chữ ký (interop)', () => {
  const d = { accessKey: ACCESS, amount: '25000', extraData: '', ipnUrl: 'http://kong:8000/ipn',
    orderId: 'VG123', orderInfo: 'sac xe', partnerCode: 'MOMOBKUN20180529',
    redirectUrl: 'http://r', requestId: 'VG123-1', requestType: 'captureWallet' };
  assert.equal(sign('create', d, SECRET), mockSign('create', d, SECRET));
});

t('chữ ký IPN hợp lệ được chấp nhận', () => {
  const ipn = { accessKey: ACCESS, amount: 25000, extraData: '', message: 'Successful.',
    orderId: 'VG123', orderInfo: 'sac xe', orderType: 'momo_wallet', partnerCode: 'MOMOBKUN20180529',
    payType: 'qr', requestId: 'VG123-1', responseTime: 1735689600000, resultCode: 0, transId: 4025138232 };
  const s = mockSign('ipn', ipn, SECRET);
  assert.ok(verifySignature('ipn', ipn, SECRET, s));
});

t('IPN bị sửa số tiền -> chữ ký sai -> từ chối', () => {
  const ipn = { accessKey: ACCESS, amount: 25000, extraData: '', message: 'Successful.',
    orderId: 'VG123', orderInfo: 'sac xe', orderType: 'momo_wallet', partnerCode: 'MOMOBKUN20180529',
    payType: 'qr', requestId: 'VG123-1', responseTime: 1735689600000, resultCode: 0, transId: 4025138232 };
  const s = mockSign('ipn', ipn, SECRET);
  assert.equal(verifySignature('ipn', { ...ipn, amount: 1000 }, SECRET, s), false);
});

t('sai secret key -> từ chối', () => {
  const d = { accessKey: ACCESS, orderId: 'A', partnerCode: 'P', requestId: 'R' };
  assert.equal(verifySignature('query', d, SECRET, sign('query', d, 'wrong-secret')), false);
});

t('chữ ký rỗng/undefined không làm crash (timing-safe)', () => {
  const d = { accessKey: ACCESS, orderId: 'A', partnerCode: 'P', requestId: 'R' };
  assert.equal(verifySignature('query', d, SECRET, undefined), false);
  assert.equal(verifySignature('query', d, SECRET, ''), false);
});

console.log(`\n${passed}/6 test đạt\n`);
