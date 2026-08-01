import { randomUUID } from 'node:crypto';
import { outboxLag } from './metrics.js';

/**
 * Transactional Outbox: ghi event vào cùng transaction với state change.
 * Giải quyết dual-write problem (DB commit nhưng Kafka publish fail hoặc ngược lại).
 */
export async function enqueueEvent(client, { topic, type, key, payload, correlationId }) {
  const eventId = randomUUID();
  await client.query(
    `INSERT INTO outbox_events (event_id, topic, event_type, message_key, payload, correlation_id)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
    [eventId, topic, type, key, JSON.stringify(payload), correlationId || null]
  );
  return eventId;
}

/** Relay poll outbox -> Kafka. Chạy nền trong chính service (không cần Debezium). */
export function startOutboxRelay({ pool, producer, logger, service, intervalMs = 1000, batchSize = 100 }) {
  let stopped = false;
  const tick = async () => {
    if (stopped) return;
    const client = await pool.connect().catch(() => null);
    if (!client) return schedule();
    try {
      await client.query('BEGIN');
      // SKIP LOCKED cho phép nhiều replica cùng relay mà không xử lý trùng.
      const { rows } = await client.query(
        `SELECT * FROM outbox_events WHERE published_at IS NULL
         ORDER BY created_at ASC LIMIT $1 FOR UPDATE SKIP LOCKED`, [batchSize]
      );
      if (rows.length) {
        const byTopic = new Map();
        for (const r of rows) {
          const msg = {
            key: r.message_key,
            value: JSON.stringify({
              eventId: r.event_id, type: r.event_type, occurredAt: r.created_at,
              correlationId: r.correlation_id, source: service, data: r.payload
            }),
            headers: { 'event-type': r.event_type, 'correlation-id': r.correlation_id || '' }
          };
          if (!byTopic.has(r.topic)) byTopic.set(r.topic, []);
          byTopic.get(r.topic).push(msg);
        }
        for (const [topic, messages] of byTopic) await producer.send({ topic, messages });
        await client.query('UPDATE outbox_events SET published_at = NOW() WHERE event_id = ANY($1::uuid[])',
          [rows.map((r) => r.event_id)]);
        logger.debug({ count: rows.length }, 'outbox_relayed');
      }
      await client.query('COMMIT');
      const { rows: lag } = await client.query('SELECT COUNT(*)::int AS c FROM outbox_events WHERE published_at IS NULL');
      outboxLag.set({ service }, lag[0].c);
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      logger.error({ err: e.message }, 'outbox_relay_failed');
    } finally {
      client.release();
      schedule();
    }
  };
  const schedule = () => { if (!stopped) setTimeout(tick, intervalMs); };
  schedule();
  return () => { stopped = true; };
}

/** Idempotent consumer: trả về false nếu event đã xử lý rồi. */
export async function markProcessed(client, eventId, consumerGroup) {
  const { rowCount } = await client.query(
    `INSERT INTO processed_events (event_id, consumer_group) VALUES ($1, $2)
     ON CONFLICT DO NOTHING`, [eventId, consumerGroup]
  );
  return rowCount > 0;
}
