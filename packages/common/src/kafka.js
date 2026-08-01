import { Kafka, logLevel } from 'kafkajs';
import { env, envBool } from './config.js';
import { createInMemoryProducer, startInMemoryConsumer } from './in-memory-bus.js';

/** Bật/tắt Kafka thật. Mặc định BẬT; tắt chỉ dùng cho test/dev không có broker. */
export const kafkaEnabled = () => envBool('KAFKA_ENABLED', true);

export const TOPICS = {
  BOOKING: 'voltgo.booking.v1',
  PAYMENT: 'voltgo.payment.v1',
  CHARGING: 'voltgo.charging.v1',
  DLQ: 'voltgo.dlq.v1'
};

export function createKafka(clientId) {
  if (!kafkaEnabled()) return null;
  return new Kafka({
    clientId,
    brokers: env('KAFKA_BROKERS', 'kafka:9092').split(','),
    logLevel: logLevel.WARN,
    retry: { initialRetryTime: 300, retries: 10 }
  });
}

export async function createProducer(kafka, logger) {
  if (!kafka) return createInMemoryProducer(logger);
  const producer = kafka.producer({ idempotent: true, maxInFlightRequests: 1, allowAutoTopicCreation: true });
  await producer.connect();
  logger.info('kafka_producer_connected');
  return producer;
}

/**
 * Consumer với at-least-once + DLQ. Handler phải idempotent (dedupe bằng eventId
 * ở phía consumer - xem bảng processed_events).
 */
export async function startConsumer(kafka, { groupId, topics, handler, logger, producer }) {
  if (!kafka) return startInMemoryConsumer({ groupId, topics, handler, logger });
  const consumer = kafka.consumer({ groupId, sessionTimeout: 30000, allowAutoTopicCreation: true });
  await consumer.connect();
  for (const t of topics) await consumer.subscribe({ topic: t, fromBeginning: true });
  await consumer.run({
    eachMessage: async ({ topic, partition, message }) => {
      const raw = message.value?.toString() || '{}';
      let evt;
      try { evt = JSON.parse(raw); } catch { logger.error({ topic, raw }, 'invalid_event_payload'); return; }
      try {
        await handler(evt, { topic, partition, key: message.key?.toString() });
      } catch (e) {
        logger.error({ err: e.message, eventId: evt.eventId, type: evt.type }, 'event_handler_failed');
        await producer?.send({
          topic: TOPICS.DLQ,
          messages: [{ key: evt.eventId || null, value: JSON.stringify({ originalTopic: topic, error: e.message, event: evt, failedAt: new Date().toISOString() }) }]
        }).catch(() => {});
      }
    }
  });
  logger.info({ groupId, topics }, 'kafka_consumer_started');
  return consumer;
}
