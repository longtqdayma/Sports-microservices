import pino from 'pino';
import pinoHttp from 'pino-http';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';

export const als = new AsyncLocalStorage();

/**
 * Log JSON ra stdout -> Fluent Bit thu thập -> Elasticsearch -> Kibana (EFK).
 * Không ghi file, không xoay vòng log: container là ephemeral (12-factor).
 */
export function createLogger(service) {
  return pino({
    level: process.env.LOG_LEVEL || 'info',
    base: { service, env: process.env.NODE_ENV || 'development' },
    timestamp: pino.stdTimeFunctions.isoTime,
    mixin() {
      const store = als.getStore();
      return store?.correlationId ? { correlationId: store.correlationId } : {};
    },
    redact: {
      paths: ['req.headers.authorization', 'req.headers.cookie', '*.signature', '*.secretKey', '*.accessKey'],
      censor: '[REDACTED]'
    }
  });
}

/** Gắn correlation-id xuyên suốt request và propagate sang service kế tiếp. */
export function correlationMiddleware(req, res, next) {
  const cid = req.headers['x-correlation-id'] || randomUUID();
  res.setHeader('x-correlation-id', cid);
  req.correlationId = cid;
  als.run({ correlationId: cid }, () => next());
}

export function httpLogger(logger) {
  return pinoHttp({
    logger,
    autoLogging: { ignore: (req) => ['/healthz', '/readyz', '/metrics'].includes(req.url) },
    customLogLevel: (_req, res, err) => (err || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info'),
    serializers: {
      req: (req) => ({ method: req.method, url: req.url }),
      res: (res) => ({ statusCode: res.statusCode })
    }
  });
}
