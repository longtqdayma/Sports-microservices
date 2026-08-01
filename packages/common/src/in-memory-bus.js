import { EventEmitter } from 'node:events';

/**
 * Test seam: broker in-process thay thế Kafka khi KAFKA_ENABLED=false.
 * Cho phép chạy integration test / dev local mà không cần dựng broker,
 * đồng thời giữ nguyên contract producer.send / consumer.run của kafkajs.
 * KHÔNG dùng ở production (không bền vững, không phân tán).
 */
const emitter = new EventEmitter();
emitter.setMaxListeners(50);

export function createInMemoryProducer(logger) {
  return {
    async send({ topic, messages }) {
      for (const m of messages) {
        setImmediate(() => emitter.emit(topic, {
          key: m.key, value: Buffer.from(m.value), headers: m.headers || {}
        }));
      }
      logger?.debug({ topic, count: messages.length }, 'inmemory_bus_publish');
    },
    async disconnect() {}
  };
}

export function startInMemoryConsumer({ topics, handler, logger, groupId }) {
  const listeners = topics.map((topic) => {
    const fn = async (message) => {
      try {
        await handler(JSON.parse(message.value.toString()), { topic, partition: 0, key: message.key });
      } catch (e) {
        logger?.error({ err: e.message, topic, groupId }, 'inmemory_handler_failed');
      }
    };
    emitter.on(topic, fn);
    return { topic, fn };
  });
  logger?.info({ groupId, topics }, 'inmemory_bus_consumer_started');
  return { async disconnect() { listeners.forEach(({ topic, fn }) => emitter.off(topic, fn)); } };
}
