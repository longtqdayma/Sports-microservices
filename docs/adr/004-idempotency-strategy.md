# ADR-004: Chiến lược idempotency ba tầng

**Trạng thái:** Đã chấp nhận · **Ngày:** 2026-07 · **Phạm vi:** toàn hệ thống

## Bối cảnh

Hệ thống có ba nguồn trùng lặp độc lập, mỗi nguồn cần một cơ chế khác nhau:

1. Client retry khi mạng di động mất gói
2. MoMo gửi IPN nhiều lần (đặc tính at-least-once của webhook)
3. Kafka giao message nhiều lần (đặc tính at-least-once của outbox + consumer)

Không có một cơ chế nào giải quyết được cả ba, vì khoá định danh ở mỗi tầng khác nhau.

## Quyết định

| Tầng | Khoá | Hiện thực |
|---|---|---|
| Client → API | Header `Idempotency-Key` | Unique index từng phần trên `(user_id, idempotency_key)` |
| Đối tác → API | `sha256(orderId\|transId\|resultCode)` | `INSERT ... ON CONFLICT (dedupe_key) DO NOTHING` |
| Kafka → Consumer | `event_id` | Bảng `processed_events`, ghi trong cùng transaction với side effect |

Bổ sung một tầng bảo vệ thứ tư, độc lập với ba tầng trên: **guard trạng thái ở mọi lệnh
chuyển trạng thái**.

```sql
UPDATE bookings SET status = 'CONFIRMED'
 WHERE id = $1 AND status = ANY(ARRAY['PENDING_PAYMENT']);
```

Nếu `rowCount = 0`, thao tác đã được thực hiện trước đó → bỏ qua im lặng. Tầng này bắt
được cả những trường hợp lọt qua ba tầng kia.

## Lý do khoá dedupe IPN không phải là chữ ký

Ghi lại vì đây là **lỗi thiết kế thật đã bị bộ test bắt được**, và là lỗi rất dễ mắc.

Thiết kế ban đầu dùng cột `signature` làm khoá. Nhưng `responseTime` nằm **trong**
rawString được ký. Mỗi lần MoMo gửi lại IPN, `responseTime` thay đổi → chữ ký khác →
hai bản ghi lọt vào DB → khử trùng lặp thất bại hoàn toàn.

Bài học tổng quát: **khoá khử trùng lặp phải xác định theo nội dung nghiệp vụ, không
được chứa yếu tố thời gian hay yếu tố ngẫu nhiên.**

```js
const dedupeKey = sha256(`${orderId}|${partnerTransId}|${resultCode}`);
```

Đồng thời sửa `momo-mock-service` để cache payload IPN — tính một lần, tái sử dụng cho
mọi lần retry, đúng như hành vi của MoMo thật.

## Vì sao đặt ràng buộc ở cơ sở dữ liệu, không ở tầng ứng dụng

Kiểu kiểm tra "SELECT xem đã tồn tại chưa, nếu chưa thì INSERT" có cửa sổ tranh chấp
giữa hai lệnh. Hai request song song đều đọc thấy "chưa tồn tại", rồi cả hai cùng ghi.

Ràng buộc unique ở tầng DB là nơi **duy nhất** bảo đảm tính nguyên tử. Test "5 request
đồng thời giành 1 trụ" kiểm chứng chính điều này: đúng 1 request thành công, 4 request
nhận `409`.

## Hệ quả

- Cần dọn định kỳ các bảng `processed_events` và `ipn_receipts`.
- Client bắt buộc sinh `Idempotency-Key` (khuyến nghị UUID v4) — đã ghi rõ trong OpenAPI.
- Mọi lệnh chuyển trạng thái phải viết kèm guard. Được chuẩn hoá trong hàm
  `transition()` của repository để không ai quên.
