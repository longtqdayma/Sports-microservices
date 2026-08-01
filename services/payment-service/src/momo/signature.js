import crypto from 'node:crypto';

/**
 * MoMo AIO v2: HMAC-SHA256 trên raw string với THỨ TỰ TRƯỜNG CỐ ĐỊNH theo tài liệu.
 * Đây là "hợp đồng" quan trọng nhất với partner — sai 1 field là sai chữ ký.
 */
export const RAW_ORDER = {
  create: ['accessKey', 'amount', 'extraData', 'ipnUrl', 'orderId', 'orderInfo',
    'partnerCode', 'redirectUrl', 'requestId', 'requestType'],
  query: ['accessKey', 'orderId', 'partnerCode', 'requestId'],
  refund: ['accessKey', 'amount', 'description', 'orderId', 'partnerCode', 'requestId', 'transId'],
  ipn: ['accessKey', 'amount', 'extraData', 'message', 'orderId', 'orderInfo', 'orderType',
    'partnerCode', 'payType', 'requestId', 'responseTime', 'resultCode', 'transId'],
  queryResponse: ['accessKey', 'amount', 'extraData', 'message', 'orderId', 'partnerCode',
    'payType', 'requestId', 'responseTime', 'resultCode', 'transId']
};

export const buildRaw = (kind, d) => RAW_ORDER[kind].map((k) => `${k}=${d[k] ?? ''}`).join('&');
export const sign = (kind, d, secret) => crypto.createHmac('sha256', secret).update(buildRaw(kind, d)).digest('hex');

/** timingSafeEqual để không rò rỉ thông tin qua thời gian so sánh. */
export function verifySignature(kind, d, secret, provided) {
  const expected = Buffer.from(sign(kind, d, secret), 'utf8');
  const got = Buffer.from(String(provided || ''), 'utf8');
  return expected.length === got.length && crypto.timingSafeEqual(expected, got);
}
