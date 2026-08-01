import crypto from 'node:crypto';

/**
 * MoMo AIO v2 dùng HMAC-SHA256 trên chuỗi raw có THỨ TỰ TRƯỜNG CỐ ĐỊNH
 * (không phải alphabet sort tuỳ ý). Sai thứ tự => sai chữ ký.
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

export function buildRawSignature(kind, data) {
  return RAW_ORDER[kind].map((k) => `${k}=${data[k] ?? ''}`).join('&');
}

export function sign(kind, data, secretKey) {
  return crypto.createHmac('sha256', secretKey).update(buildRawSignature(kind, data)).digest('hex');
}

/** So sánh timing-safe để tránh timing attack khi verify chữ ký. */
export function verify(kind, data, secretKey, provided) {
  const expected = sign(kind, data, secretKey);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(String(provided || ''), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
