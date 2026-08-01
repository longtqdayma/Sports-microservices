# ADR-003: Chọn Kafka thay vì RabbitMQ

**Trạng thái:** Đã chấp nhận · **Ngày:** 2026-07 · **Phạm vi:** hạ tầng nhắn tin

## Bối cảnh

Đề bài cho phép chọn message broker. Hệ thống cần: phát tán sự kiện thanh toán tới
nhiều consumer độc lập, giữ đúng thứ tự sự kiện của cùng một booking, và cho phép điều
tra sự cố tài chính về sau.

## Quyết định

Dùng **Apache Kafka** ở chế độ **KRaft** (không cần ZooKeeper).

Bốn topic: `voltgo.booking.v1`, `voltgo.payment.v1`, `voltgo.charging.v1`,
`voltgo.dlq.v1`. Khoá phân vùng là `bookingId`.

## Lý do

1. **Log bền vững cho phép phát lại.** Đây là lý do quyết định. Nếu `notification-service`
   có bug và gửi sai 10.000 thông báo, ta có thể sửa bug rồi reset offset để xử lý lại
   từ đầu. Với RabbitMQ, message đã ack là mất vĩnh viễn.

2. **Nhiều consumer group độc lập.** `booking-service` và `notification-service` cùng
   đọc `voltgo.payment.v1` mà không ảnh hưởng lẫn nhau, mỗi bên giữ offset riêng. Thêm
   một service phân tích trong tương lai không cần đụng tới producer.

3. **Bảo đảm thứ tự trong phân vùng.** Khoá là `bookingId` nên mọi sự kiện của cùng một
   booking rơi vào cùng phân vùng và được xử lý đúng thứ tự. Với luồng
   `payment.succeeded` → `payment.refunded`, xử lý sai thứ tự sẽ cho kết quả sai.

4. **Lưu trữ dài hạn phục vụ đối soát.** Giữ log 7 ngày cho phép trả lời câu hỏi kiểm
   toán "chính xác điều gì đã xảy ra với giao dịch này" — yêu cầu thường trực với hệ
   thống thanh toán.

## Hệ quả tiêu cực đã chấp nhận

- Vận hành phức tạp hơn RabbitMQ đáng kể. **Giảm nhẹ:** chế độ KRaft bỏ được ZooKeeper;
  trên AWS nên dùng Amazon MSK.
- Tốn tài nguyên hơn (JVM). Chấp nhận với phạm vi demo.
- Không có hàng đợi ưu tiên hay TTL trên từng message như RabbitMQ. Hệ thống không cần.
- Phải tự cài đặt DLQ. Đã hiện thực trong `packages/common/src/kafka.js`.

## Ghi chú về khả năng thay thế

Do lớp trừu tượng trong `packages/common/src/kafka.js`, việc đổi broker chỉ ảnh hưởng
một module. Bằng chứng: bộ test end-to-end chạy với `KAFKA_ENABLED=false`, thay Kafka
bằng bus trong bộ nhớ (`in-memory-bus.js`) mà **không service nào phải sửa** — cùng
contract `producer.send` / `consumer.run`.
