import { randomUUID } from 'node:crypto';
import { httpJson, CircuitBreaker, AppError, env, envInt, partnerCallDuration } from '@voltgo/common';
import { sign, verifySignature } from './signature.js';

/**
 * ============================================================================
 * ANTI-CORRUPTION LAYER
 * ----------------------------------------------------------------------------
 * Toàn bộ "ngôn ngữ" của MoMo (partnerCode, resultCode, transId, signature...)
 * bị chặn ở lớp này và dịch sang mô hình miền của VoltGo (PaymentIntent,
 * PaymentResult). Domain layer không hề biết MoMo tồn tại => thay partner
 * (VNPay / ZaloPay) chỉ cần viết một adapter mới implement cùng interface.
 * ============================================================================
 */
export class MoMoGateway {
  constructor({ logger, txLogRepo }) {
    this.logger = logger;
    this.txLogRepo = txLogRepo;
    this.endpoint = env('MOMO_ENDPOINT', 'http://momo-mock:3004').replace(/\/$/, '');
    this.partnerCode = env('MOMO_PARTNER_CODE');
    this.accessKey = env('MOMO_ACCESS_KEY');
    this.secretKey = env('MOMO_SECRET_KEY');
    this.requestType = env('MOMO_REQUEST_TYPE', 'captureWallet');
    this.ipnUrl = env('MOMO_IPN_URL');
    this.redirectUrl = env('MOMO_REDIRECT_URL');
    this.timeoutMs = envInt('MOMO_TIMEOUT_MS', 8000);
    // Circuit breaker riêng cho partner: MoMo sập không được kéo sập VoltGo.
    this.breaker = new CircuitBreaker({ name: 'momo', failureThreshold: 5, cooldownMs: 20000 });
  }

  get providerName() { return 'MOMO'; }
  get circuitState() { return this.breaker.state; }

  /**
   * Khởi tạo giao dịch. LƯU Ý: KHÔNG retry mù ở tầng HTTP cho lệnh tạo tiền —
   * chỉ retry khi partner trả lỗi transient, và orderId giữ nguyên để MoMo tự
   * xử lý idempotency (trả về trạng thái mới nhất thay vì tạo giao dịch mới).
   */
  async createPayment({ paymentId, orderId, amount, orderInfo, extra = {} }) {
    const requestId = `${orderId}-${Date.now()}`;
    const extraData = Object.keys(extra).length ? Buffer.from(JSON.stringify(extra)).toString('base64') : '';
    const payload = {
      partnerCode: this.partnerCode, partnerName: 'VoltGo', storeId: 'VoltGoCharging',
      requestId, amount: String(amount), orderId, orderInfo,
      redirectUrl: this.redirectUrl, ipnUrl: this.ipnUrl, lang: 'vi',
      requestType: this.requestType, extraData, autoCapture: true
    };
    payload.signature = sign('create', {
      accessKey: this.accessKey, amount: payload.amount, extraData, ipnUrl: this.ipnUrl,
      orderId, orderInfo, partnerCode: this.partnerCode, redirectUrl: this.redirectUrl,
      requestId, requestType: this.requestType
    }, this.secretKey);

    const res = await this.#call('create', '/v2/gateway/api/create', payload, paymentId, { retries: 1 });
    if (res.data?.resultCode !== 0) {
      throw AppError.upstream('MoMo từ chối khởi tạo giao dịch', {
        providerResultCode: res.data?.resultCode, providerMessage: res.data?.message
      });
    }
    return {
      requestId,
      payUrl: res.data.payUrl,
      deeplink: res.data.deeplink,
      qrCodeUrl: res.data.qrCodeUrl,
      providerMessage: res.data.message
    };
  }

  /** Reconciliation: nguồn sự thật khi IPN thất lạc. */
  async queryPayment({ paymentId, orderId }) {
    const requestId = `qry-${randomUUID()}`;
    const payload = {
      partnerCode: this.partnerCode, requestId, orderId, lang: 'vi',
      signature: sign('query', { accessKey: this.accessKey, orderId, partnerCode: this.partnerCode, requestId }, this.secretKey)
    };
    const res = await this.#call('query', '/v2/gateway/api/query', payload, paymentId, { retries: 2 });
    return this.#toPaymentResult(res.data);
  }

  async refundPayment({ paymentId, orderId, amount, transId, description = 'VoltGo refund' }) {
    const requestId = `rfd-${randomUUID()}`;
    const payload = {
      partnerCode: this.partnerCode, orderId, requestId, amount: String(amount),
      transId: String(transId), lang: 'vi', description,
      signature: sign('refund', {
        accessKey: this.accessKey, amount: String(amount), description, orderId,
        partnerCode: this.partnerCode, requestId, transId: String(transId)
      }, this.secretKey)
    };
    const res = await this.#call('refund', '/v2/gateway/api/refund', payload, paymentId, { retries: 1 });
    if (res.data?.resultCode !== 0) {
      throw AppError.upstream('MoMo từ chối hoàn tiền', {
        providerResultCode: res.data?.resultCode, providerMessage: res.data?.message
      });
    }
    return { refundTransId: res.data.transId, amount: res.data.amount };
  }

  /**
   * Xác thực IPN. Ba lớp kiểm tra bắt buộc:
   *   1. Chữ ký HMAC hợp lệ (chống giả mạo)
   *   2. partnerCode khớp (chống nhầm merchant)
   *   3. amount khớp bản ghi nội bộ (chống tampering số tiền) — kiểm ở service layer
   */
  verifyIpn(body) {
    if (body?.partnerCode !== this.partnerCode) {
      throw AppError.forbidden('partnerCode không khớp');
    }
    const ok = verifySignature('ipn', {
      accessKey: this.accessKey, amount: body.amount, extraData: body.extraData ?? '',
      message: body.message, orderId: body.orderId, orderInfo: body.orderInfo,
      orderType: body.orderType, partnerCode: body.partnerCode, payType: body.payType,
      requestId: body.requestId, responseTime: body.responseTime,
      resultCode: body.resultCode, transId: body.transId
    }, this.secretKey, body.signature);
    if (!ok) throw AppError.forbidden('Chữ ký IPN không hợp lệ');
    return this.#toPaymentResult(body);
  }

  /** Dịch resultCode của MoMo -> trạng thái miền của VoltGo. */
  #toPaymentResult(d) {
    const rc = Number(d?.resultCode);
    let status;
    if (rc === 0) status = 'SUCCEEDED';
    else if ([1000, 1001, 7000, 7002, 9000].includes(rc)) status = 'PENDING';   // đang xử lý / chờ user
    else if ([1005, 1004, 1080].includes(rc)) status = 'EXPIRED';               // hết hạn / quá hạn mức
    else status = 'FAILED';
    return {
      status,
      orderId: d?.orderId,
      amount: Number(d?.amount),
      partnerTransId: d?.transId != null ? String(d.transId) : null,
      resultCode: rc,
      message: d?.message,
      payType: d?.payType,
      raw: d
    };
  }

  async #call(operation, path, payload, paymentId, { retries }) {
    const started = Date.now();
    const endTimer = partnerCallDuration.startTimer({ partner: 'momo', operation });
    let response = null, httpStatus = null, outcome = 'error';
    try {
      const r = await httpJson(`${this.endpoint}${path}`, {
        method: 'POST', body: payload, timeoutMs: this.timeoutMs,
        retries, breaker: this.breaker
      });
      response = r.data; httpStatus = r.status; outcome = 'success';
      return r;
    } catch (e) {
      response = e.details || { error: e.message };
      httpStatus = e.details?.status || 0;
      this.logger.error({ operation, err: e.message, circuit: this.breaker.state }, 'momo_call_failed');
      throw e;
    } finally {
      endTimer({ outcome });
      // Ghi nhật ký partner (đã loại bỏ secret) phục vụ đối soát/điều tra.
      this.txLogRepo?.log({
        paymentId, direction: 'OUTBOUND', operation,
        requestBody: { ...payload, signature: '[REDACTED]' },
        responseBody: response, httpStatus, durationMs: Date.now() - started
      }).catch(() => {});
    }
  }
}
