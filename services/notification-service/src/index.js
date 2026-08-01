import {
  createApp, gracefulShutdown, createPool, waitForDb, requireAuth, asyncHandler,
  envInt, createKafka, createProducer, startConsumer, withTransaction, markProcessed,
  businessCounter, TOPICS
} from '@voltgo/common';

const SERVICE = 'notification-service';
const CONSUMER_GROUP = 'notification-consumer';
const pool = createPool('voltgo_notification');
const { app, logger, finalize } = createApp({ service: SERVICE, readyCheck: () => pool.query('SELECT 1') });

/**
 * Consumer thuần tuý: không có API ghi. Đây là ví dụ điển hình của
 * event-driven decoupling — thêm kênh thông báo mới không đụng booking/payment.
 */
const TEMPLATES = {
  'booking.created': (d) => ({ title: 'Đã giữ chỗ trụ sạc', body: `Vui lòng thanh toán ${fmt(d.amount)} để xác nhận booking ${d.bookingId}.` }),
  'booking.confirmed': (d) => ({ title: 'Đặt chỗ thành công', body: `Trụ ${d.connectorId} đã sẵn sàng lúc ${new Date(d.startAt).toLocaleString('vi-VN')}.` }),
  'booking.cancelled': (d) => ({ title: 'Booking đã huỷ', body: `Booking ${d.bookingId} bị huỷ. Lý do: ${d.reason}.` }),
  'booking.refunded': (d) => ({ title: 'Đã hoàn tiền', body: `Số tiền ${fmt(d.refundAmount)} đang được hoàn về ví MoMo của bạn.` }),
  'payment.initiated': (d) => ({ title: 'Chờ thanh toán', body: `Giao dịch ${fmt(d.amount)} qua ${d.provider} đang chờ xác nhận.` }),
  'payment.succeeded': (d) => ({ title: 'Thanh toán thành công', body: `Đã nhận ${fmt(d.amount)} qua MoMo (mã GD ${d.partnerTransId}).` }),
  'payment.failed': (d) => ({ title: 'Thanh toán thất bại', body: `Giao dịch không thành công: ${d.reason || 'không rõ nguyên nhân'}.` }),
  'payment.refunded': (d) => ({ title: 'Hoàn tiền đã xử lý', body: `Đã hoàn ${fmt(d.refundAmount)} về ví MoMo.` })
};
const fmt = (n) => new Intl.NumberFormat('vi-VN').format(n || 0) + 'đ';

app.get('/api/v1/notifications', requireAuth('driver', 'operator'), asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    'SELECT * FROM notifications WHERE user_id=$1 ORDER BY created_at DESC LIMIT $2',
    [req.user.sub, Math.min(Number(req.query.limit) || 30, 100)]);
  res.json({ items: rows, count: rows.length });
}));

finalize();

async function handleEvent(event) {
  const tpl = TEMPLATES[event.type];
  if (!tpl) return;
  const userId = event.data?.userId;
  if (!userId) return;
  const { title, body } = tpl(event.data);

  await withTransaction(pool, async (client) => {
    if (!(await markProcessed(client, event.eventId, CONSUMER_GROUP))) return;
    await client.query(
      `INSERT INTO notifications (user_id, channel, template, title, body, metadata)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb)`,
      [userId, 'PUSH', event.type, title, body, JSON.stringify({ ...event.data, correlationId: event.correlationId })]);
  });
  businessCounter.inc({ service: SERVICE, event: event.type, outcome: 'delivered' });
  logger.info({ type: event.type, userId, title }, 'notification_sent');
}

const kafka = createKafka(SERVICE);
let consumer, producer;
const PORT = envInt('PORT', 3005);
const server = app.listen(PORT, async () => {
  logger.info({ port: PORT }, 'service_started');
  await waitForDb(pool, logger);
  producer = await createProducer(kafka, logger);
  consumer = await startConsumer(kafka, {
    groupId: CONSUMER_GROUP, topics: [TOPICS.BOOKING, TOPICS.PAYMENT],
    producer, logger, handler: handleEvent
  });
});

gracefulShutdown({ server, logger, closables: [async () => consumer?.disconnect(), async () => producer?.disconnect(), async () => pool.end()] });
