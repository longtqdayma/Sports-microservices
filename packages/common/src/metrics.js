import client from 'prom-client';

export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry, prefix: 'voltgo_' });

export const httpDuration = new client.Histogram({
  name: 'voltgo_http_request_duration_seconds',
  help: 'HTTP request duration in seconds',
  labelNames: ['service', 'method', 'route', 'status'],
  buckets: [0.01, 0.05, 0.1, 0.3, 0.5, 1, 2, 5],
  registers: [registry]
});

export const businessCounter = new client.Counter({
  name: 'voltgo_business_events_total',
  help: 'Business domain events counter',
  labelNames: ['service', 'event', 'outcome'],
  registers: [registry]
});

export const partnerCallDuration = new client.Histogram({
  name: 'voltgo_partner_call_duration_seconds',
  help: 'Duration of outbound calls to partner APIs',
  labelNames: ['partner', 'operation', 'outcome'],
  buckets: [0.05, 0.1, 0.3, 0.5, 1, 3, 8, 15],
  registers: [registry]
});

export const outboxLag = new client.Gauge({
  name: 'voltgo_outbox_pending_messages',
  help: 'Number of unpublished outbox messages',
  labelNames: ['service'],
  registers: [registry]
});

export function metricsMiddleware(service) {
  return (req, res, next) => {
    if (req.path === '/metrics') return next();
    const end = httpDuration.startTimer({ service, method: req.method });
    res.on('finish', () => {
      end({ route: req.route?.path || req.path.replace(/[0-9a-f-]{8,}/gi, ':id'), status: res.statusCode });
    });
    next();
  };
}

export async function metricsHandler(_req, res) {
  res.set('Content-Type', registry.contentType);
  res.end(await registry.metrics());
}
