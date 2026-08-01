import { httpJson, CircuitBreaker, env, envInt } from '@voltgo/common';

const internalHeaders = () => ({ 'x-internal-key': env('INTERNAL_API_KEY', 'internal-dev-key') });

/** Client sang station-service (đồng bộ, có circuit breaker riêng). */
export class StationClient {
  constructor() {
    this.base = env('STATION_SERVICE_URL', 'http://station-service:3001');
    this.breaker = new CircuitBreaker({ name: 'station-service', failureThreshold: 5, cooldownMs: 10000 });
    this.timeout = envInt('DOWNSTREAM_TIMEOUT_MS', 3000);
  }
  async reserve(connectorId, bookingId, holdSeconds) {
    const r = await httpJson(`${this.base}/internal/v1/connectors/${connectorId}/reserve`, {
      method: 'POST', body: { bookingId, holdSeconds }, headers: internalHeaders(),
      timeoutMs: this.timeout, retries: 1, breaker: this.breaker
    });
    return r.data;
  }
  async confirm(connectorId, bookingId) {
    return (await httpJson(`${this.base}/internal/v1/connectors/${connectorId}/confirm`, {
      method: 'POST', body: { bookingId }, headers: internalHeaders(),
      timeoutMs: this.timeout, retries: 2, breaker: this.breaker
    })).data;
  }
  /** Compensation — retry mạnh tay vì không được phép mất. */
  async release(connectorId, bookingId, reason) {
    return (await httpJson(`${this.base}/internal/v1/connectors/${connectorId}/release`, {
      method: 'POST', body: { bookingId, reason }, headers: internalHeaders(),
      timeoutMs: this.timeout, retries: 4, breaker: this.breaker
    })).data;
  }
}

/** Client sang payment-service. */
export class PaymentClient {
  constructor() {
    this.base = env('PAYMENT_SERVICE_URL', 'http://payment-service:3003');
    this.breaker = new CircuitBreaker({ name: 'payment-service', failureThreshold: 5, cooldownMs: 15000 });
    this.timeout = envInt('PAYMENT_TIMEOUT_MS', 12000);   // > MOMO_TIMEOUT_MS
  }
  async initiate({ bookingId, userId, amount, description, extra }) {
    return (await httpJson(`${this.base}/internal/v1/payments`, {
      method: 'POST', body: { bookingId, userId, amount, description, extra },
      headers: internalHeaders(), timeoutMs: this.timeout, retries: 0, breaker: this.breaker
    })).data;
  }
}
