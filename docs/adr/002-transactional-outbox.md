# ADR-002: Transactional Outbox thay vì phát event trực tiếp

**Trạng thái:** Đã chấp nhận · **Ngày:** 2026-07 · **Phạm vi:** toàn hệ thống

## Bối cảnh — bài toán ghi kép (dual-write)

Khi một service phải vừa ghi DB vừa phát event, đoạn mã ngây thơ sau **luôn sai**:

```js
await db.query('UPDATE payments SET status = $1 ...', ['SUCCEEDED']);
await kafka.send({ topic: 'voltgo.payment.v1', ... });   // ← nếu chỗ này lỗi?
```

Hai kho lưu trữ khác nhau, không có transaction chung. Hai hướng hỏng, cả hai đều tệ:

- DB ghi xong, Kafka lỗi → **tiền đã thu nhưng booking không bao giờ được xác nhận**
- Kafka gửi xong, DB rollback → consumer xử lý một sự kiện chưa từng xảy ra

Đảo thứ tự không giải quyết được gì; chỉ đổi kiểu hỏng.

## Quyết định

Dùng **Transactional Outbox + Relay** (`packages/common/src/outbox.js`).

Event được ghi vào bảng `outbox_events` **trong cùng transaction** với thay đổi nghiệp vụ:

```js
await withTransaction(pool, async (client) => {
  await client.query('UPDATE payments SET status = $1 ...', ['SUCCEEDED']);
  await enqueueEvent(client, { topic, key, type, payload });   // cùng transaction
});
```

M��t tiến trình nền (relay) đọc bảng này và đẩy sang Kafka:

```sql
SELECT * FROM outbox_events
 WHERE published_at IS NULL
 ORDER BY id
 LIMIT 100
   FOR UPDATE SKIP LOCKED;
```

## Lý do

- **Nguyên tử thật sự.** Hoặc cả hai cùng có, hoặc cả hai cùng không. Không có trạng
  thái lai.
- **`SKIP LOCKED` cho phép chạy nhiều replica.** Mỗi relay lấy một lô khác nhau, không
  chặn nhau, không xử lý trùng.
- **Kafka sập không làm mất dữ liệu.** Event nằm lại trong bảng; relay đẩy đi khi Kafka
  trở lại. Sự cố "mất dữ liệu" biến thành sự cố "chậm trễ".
- **Quan sát được.** `SELECT count(*) FROM outbox_events WHERE published_at IS NULL`
  là một chỉ số Prometheus và một cảnh báo — chỉ báo sớm hơn mọi triệu chứng khác.

## Hệ quả

- Độ trễ tăng thêm ~1 giây (chu kỳ poll). Chấp nhận được cho luồng bất đồng bộ.
- Bảng outbox phải được dọn định kỳ, nếu không sẽ phình vô hạn.
- Đây là mô hình **at-least-once**, không phải exactly-once → **mọi consumer bắt buộc
  phải idempotent**. Hiện thực bằng bảng `processed_events`, khoá theo `event_id`.

## Điều đã cân nhắc và bác bỏ

- **Debezium / CDC**: chuẩn công nghiệp, không cần tiến trình relay riêng, nhưng phải
  vận hành thêm Kafka Connect và cấu hình logical replication — quá nặng cho phạm vi này.
- **Chấp nhận ghi kép**: bác bỏ. Với hệ thống có tiền, đây là lỗi không thể chấp nhận.
