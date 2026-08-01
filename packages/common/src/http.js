import { AppError } from './errors.js';
import { als } from './logger.js';

/** Circuit breaker 3 trạng thái, bảo vệ service khỏi partner đang chết. */
export class CircuitBreaker {
  constructor({ name, failureThreshold = 5, cooldownMs = 15000, halfOpenMax = 1 }) {
    Object.assign(this, { name, failureThreshold, cooldownMs, halfOpenMax });
    this.state = 'CLOSED';
    this.failures = 0;
    this.openedAt = 0;
    this.halfOpenInFlight = 0;
  }
  canPass() {
    if (this.state === 'CLOSED') return true;
    if (this.state === 'OPEN') {
      if (Date.now() - this.openedAt >= this.cooldownMs) { this.state = 'HALF_OPEN'; this.halfOpenInFlight = 0; return true; }
      return false;
    }
    return this.halfOpenInFlight < this.halfOpenMax;
  }
  onSuccess() { this.state = 'CLOSED'; this.failures = 0; this.halfOpenInFlight = 0; }
  onFailure() {
    this.failures += 1;
    if (this.state === 'HALF_OPEN' || this.failures >= this.failureThreshold) {
      this.state = 'OPEN'; this.openedAt = Date.now();
    }
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Exponential backoff + full jitter -> tránh thundering herd khi partner hồi phục. */
const backoff = (attempt, base = 200, cap = 4000) => Math.random() * Math.min(cap, base * 2 ** attempt);

/**
 * HTTP client cho outbound call: timeout cứng, retry có chọn lọc (chỉ với lỗi
 * idempotent/transient), circuit breaker, propagate correlation-id.
 */
export async function httpJson(url, {
  method = 'GET', body, headers = {}, timeoutMs = 5000,
  retries = 2, retryOn = [408, 425, 429, 500, 502, 503, 504], breaker, expectJson = true
} = {}) {
  if (breaker && !breaker.canPass()) {
    throw AppError.unavailable(`Circuit OPEN for ${breaker.name}`, { circuit: breaker.state });
  }
  const cid = als.getStore()?.correlationId;
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method,
        headers: {
          'content-type': 'application/json',
          ...(cid ? { 'x-correlation-id': cid } : {}),
          ...headers
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ac.signal
      });
      clearTimeout(timer);
      const text = await res.text();
      const data = expectJson && text ? safeJson(text) : text;
      if (!res.ok) {
        if (retryOn.includes(res.status) && attempt < retries) { await sleep(backoff(attempt)); continue; }
        // 4xx là LỖI NGHIỆP VỤ của downstream, không phải sự cố hạ tầng:
        //  - không tính vào circuit breaker (nếu không 1 loạt 409 hợp lệ sẽ mở mạch)
        //  - lan truyền nguyên mã & thông điệp lên client (409 vẫn là 409, không hoá 502)
        if (res.status >= 400 && res.status < 500) {
          breaker?.onSuccess();
          throw new AppError(
            res.status,
            data?.title || 'DOWNSTREAM_CLIENT_ERROR',
            data?.detail || `Upstream ${method} ${url} rejected with ${res.status}`,
            data?.errors
          );
        }
        breaker?.onFailure();
        throw AppError.upstream(`Upstream ${method} ${url} failed with ${res.status}`, { status: res.status, data });
      }
      breaker?.onSuccess();
      return { status: res.status, data };
    } catch (e) {
      clearTimeout(timer);
      lastErr = e;
      if (e instanceof AppError) throw e;
      if (attempt < retries) { await sleep(backoff(attempt)); continue; }
      breaker?.onFailure();
      throw AppError.unavailable(`Upstream ${method} ${url} unreachable: ${e.message}`);
    }
  }
  throw lastErr;
}

function safeJson(t) { try { return JSON.parse(t); } catch { return t; } }
