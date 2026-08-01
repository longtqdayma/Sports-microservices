import express from 'express';
import { createLogger, httpLogger, correlationMiddleware } from './logger.js';
import { errorHandler } from './errors.js';
import { metricsMiddleware, metricsHandler } from './metrics.js';

/** Factory dựng Express app chuẩn hoá: log, metric, health, error handler. */
export function createApp({ service, readyCheck = async () => true, jsonLimit = '256kb' }) {
  const logger = createLogger(service);
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true);
  app.use(express.json({ limit: jsonLimit, verify: (req, _res, buf) => { req.rawBody = buf.toString('utf8'); } }));
  app.use(correlationMiddleware);
  app.use(httpLogger(logger));
  app.use(metricsMiddleware(service));

  app.get('/healthz', (_req, res) => res.json({ status: 'UP', service }));
  app.get('/readyz', async (_req, res) => {
    try { await readyCheck(); res.json({ status: 'READY', service }); }
    catch (e) { res.status(503).json({ status: 'NOT_READY', service, reason: e.message }); }
  });
  app.get('/metrics', metricsHandler);

  return { app, logger, finalize: () => { app.use((_req, res) => res.status(404).json({ title: 'NOT_FOUND', status: 404 })); app.use(errorHandler(logger)); } };
}

/** Graceful shutdown: ngừng nhận request mới, drain connection, đóng tài nguyên. */
export function gracefulShutdown({ server, logger, closables = [], timeoutMs = 15000 }) {
  let shuttingDown = false;
  const handler = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'shutdown_started');
    const force = setTimeout(() => { logger.error('shutdown_forced'); process.exit(1); }, timeoutMs);
    server.close(async () => {
      for (const c of closables) { try { await c(); } catch (e) { logger.warn({ err: e.message }, 'closable_failed'); } }
      clearTimeout(force);
      logger.info('shutdown_complete');
      process.exit(0);
    });
  };
  process.on('SIGTERM', handler);
  process.on('SIGINT', handler);
}
