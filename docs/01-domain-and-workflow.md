# 1. Miền nghiệp vụ & Luồng nghiệp vụ chính

## 1.1 Chủ đề: VoltGo — Nền tảng đặt chỗ & thanh toán trạm sạc xe điện

**Bối cảnh.** Số lượng xe điện tại Việt Nam tăng nhanh trong khi hạ tầng sạc công cộng
còn thiếu. Vấn đề lớn nhất của tài xế không phải là "có trạm hay không" mà là *"đến nơi
thì trụ có trống không"*. Việc lái 8 km tới trạm rồi phải xếp hàng 40 phút là trải nghiệm
tệ và không thể chấp nhận với xe điện — nơi thời gian nạp năng lượng vốn đã dài.

**VoltGo giải quyết:** cho phép tài xế **giữ chỗ trước một trụ sạc cụ thể** và **thanh
toán trước qua ví MoMo**. Thanh toán trước là điều kiện bắt buộc để việc giữ chỗ có
giá trị — nếu giữ chỗ miễn phí, tỉ lệ không đến (no-show) sẽ phá huỷ hiệu suất sử dụng
trụ và làm mô hình vô nghĩa.

Chính ràng buộc "giữ chỗ chỉ có hiệu lực khi đã thanh toán" tạo ra bài toán kỹ thuật thú
vị nhất của hệ thống: **một giao dịch nghiệp vụ trải trên ba ranh giới không thể nằm chung
một transaction cơ sở dữ liệu** — tồn kho trụ sạc (nội bộ), đơn hàng (nội bộ), và ví
điện tử (bên thứ ba, bất đồng bộ, không thể rollback).

### Vì sao chủ đề này phù hợp bài tập

| Yêu cầu đề bài | Cách chủ đề đáp ứng |
|---|---|
| Miền nghiệp vụ rõ ràng | Tồn kho vật lý có trạng thái + tiền thật + ràng buộc thời gian |
| Tích hợp đối tác | Thanh toán MoMo: đồng bộ (khởi tạo) + bất đồng bộ (IPN) + đối soát |
| Nhiều service | Bounded context tách bạch tự nhiên: trạm sạc / đặt chỗ / thanh toán / thông báo |
| Message broker | Kết quả thanh toán phải lan toả tới nhiều consumer độc lập |
| Vấn đề phân tán thật | Saga, bù trừ, idempotency, đối soát — không phải bài toán "cho có" |

## 1.2 Bounded Context

```
┌──────────────────────┐   ┌──────────────────────┐   ┌──────────────────────┐
│   Charging Network   │   │      Booking         │   │      Payment         │
│   (station-service)  │   │  (booking-service)   │   │  (payment-service)   │
├──────────────────────┤   ├──────────────────────┤   ├──────────────────────┤
│ Station              │   │ Booking (Aggregate   │   │ Payment (Aggregate   │
│ Connector            │   │   Root)              │   │   Root)              │
│                      │   │ SagaState (VO)       │   │ PartnerTxLog         │
│ Bất biến:            │   │                      │   │ IpnReceipt           │
│ · 1 trụ ≤ 1 hold     │   │ Bất biến:            │   │                      │
│ · hold có TTL        │   │ · amount = kWh×giá   │   │ Bất biến:            │
│ · chuyển trạng thái  │   │ · CONFIRMED ⇒ đã     │   │ · 1 booking ≤ 1 giao │
│   qua CAS            │   │   thanh toán         │   │   dịch đang hiệu lực │
│                      │   │ · huỷ ⇒ luôn bù trừ  │   │ · hoàn ≤ số đã thu   │
└──────────────────────┘   └──────────────────────┘   └──────────────────────┘
            │                        │                          │
            └────────────────────────┴──────────────────────────┘
                                     │
                    ┌────────────────▼────────────────┐
                    │         Notification            │
                    │    (notification-service)       │
                    │  Consumer thuần — không có API  │
                    │  ghi, không ai phụ thuộc ngược  │
                    └─────────────────────────────────┘
```

**Nguyên tắc áp dụng:** mỗi context sở hữu cơ sở dữ liệu riêng (database-per-service).
Không có truy vấn JOIN xuyên ranh giới; dữ liệu cần dùng chung được **sao chép qua
event** (ví dụ `notification-service` giữ bản sao thông tin cần cho thông báo) hoặc
**hỏi qua API nội bộ** (booking hỏi station về giá và tình trạng trụ).

## 1.3 Luồng nghiệp vụ chính: Saga "Book & Pay"

### Sơ đồ tuần tự (happy path)

```
Tài xế      Kong      booking-svc    station-svc   payment-svc     MoMo      Kafka  notif-svc
  │           │             │             │             │            │         │        │
  ├─POST /bookings──────────►             │             │            │         │        │
  │       (JWT verify)      │             │             │            │         │        │
  │           │             ├─T1 reserve──►             │            │         │        │
  │           │             │  ◄──RESERVED, giá, TTL 15'│            │         │        │
  │           │             ├─T2 INSERT booking (PENDING_PAYMENT)    │         │        │
  │           │             │      + outbox[booking.created]         │         │        │
  │           │             ├─T3 POST /internal/payments─►           │         │        │
  │           │             │             │             ├─create────►│         │        │
  │           │             │             │             │  ký HMAC   │         │        │
  │           │             │             │             ◄─payUrl─────┤         │        │
  │           │             ◄──payUrl, deeplink, qrCode──┤           │         │        │
  ◄──201 { booking, checkout.payUrl }─────┤             │            │         │        │
  │           │             │             │             │            │         │        │
  ├─ mở app MoMo, xác nhận thanh toán ───────────────────────────────►         │        │
  │           │             │             │             ◄──IPN (HMAC)┤         │        │
  │           │             │             │             │ verify chữ ký        │        │
  │           │             │             │             │ + đối chiếu amount   │        │
  │           │             │             │             │ + khử trùng lặp      │        │
  │           │             │             │             ├─204 No Content──────►│        │
  │           │             │             │             │  outbox[payment.succeeded]    │
  │           │             │             │             │            │         │        │
  │           │             ◄──── payment.succeeded ───────────────────────────┤        │
  │           │             ├─T4 booking → CONFIRMED    │            │         │        │
  │           │             │      + outbox[booking.confirmed]       ├────────►│        │
  │           │             ├─T5 confirm──►             │            │         ├───────►│
  │           │             │  ◄─OCCUPIED │             │            │         │  push  │
  ├─GET /bookings/{id} → CONFIRMED ───────┤             │            │         │        │
```

### Bảng giao dịch & hành động bù trừ

| # | Giao dịch | Service | Hành động bù trừ | Ghi chú |
|---|---|---|---|---|
| T1 | Giữ trụ sạc | station | **C1** Trả trụ về `AVAILABLE` | Có TTL nên tự bù trừ được nếu C1 thất bại |
| T2 | Ghi booking `PENDING_PAYMENT` | booking | **C2** Chuyển `CANCELLED` | Cục bộ, luôn thành công |
| T3 | Khởi tạo giao dịch MoMo | payment | **C3** Đánh dấu `FAILED` | Chưa trừ tiền nên không cần hoàn |
| T4 | Ghi nhận thanh toán thành công | payment | **C4** Hoàn tiền qua MoMo | Bước duy nhất cần bù trừ tốn tiền thật |
| T5 | Xác nhận trụ `OCCUPIED` | station | — | Nếu lỗi, hold hết hạn tự nhiên |

### Các nhánh không thành công

| Tình huống | Cách hệ thống xử lý | Trạng thái cuối |
|---|---|---|
| Trụ đã bị người khác giữ | station trả 409 → lan truyền nguyên mã lên client | Không có booking nào được tạo |
| MoMo không phản hồi khi khởi tạo | Circuit breaker mở → C2 + C1 chạy | `CANCELLED`, trụ `AVAILABLE` |
| Người dùng bấm huỷ trên MoMo | IPN `resultCode=1006` → C2 + C1 | `CANCELLED`, trụ `AVAILABLE` |
| Người dùng bỏ ngang, không thao tác | Hết hạn 10 phút → job đối soát → C2 + C1 | `EXPIRED` → `CANCELLED` |
| **IPN thất lạc dù đã trừ tiền** | Job đối soát query MoMo mỗi 30s → phát hiện `resultCode=0` → tiếp tục T4 | `CONFIRMED` (chậm ≤ 2 phút) |
| IPN gửi lặp (at-least-once) | Khử trùng lặp theo `sha256(orderId\|transId\|resultCode)` + guard trạng thái | Không đổi |
| IPN bị giả mạo | Xác thực HMAC thất bại → 403, ghi log cảnh báo | Không đổi |
| booking-service chết giữa saga | Hold trụ hết TTL 15 phút → sweeper trả trụ về `AVAILABLE` | Tự phục hồi |
| Kafka gián đoạn | Event nằm lại trong bảng outbox, relay đẩy đi khi Kafka trở lại | Chậm, không mất |

### Bất biến quan trọng nhất

> **Không bao giờ tồn tại trạng thái: đã trừ tiền người dùng nhưng trụ sạc không được giữ.**

Hệ thống bảo đảm điều này bằng **ba lớp phòng vệ độc lập**, không lớp nào là điểm lỗi đơn:

1. **IPN** — đường nhanh, xử lý trong ~1 giây (đường chính)
2. **Job đối soát** — quét mỗi 30 giây, tự truy vấn MoMo cho giao dịch treo quá 90 giây
3. **TTL trên hold + sweeper** — chống rò rỉ tài nguyên khi tiến trình chết bất ngờ

Bất kỳ lớp nào cũng đủ để đưa hệ thống về trạng thái nhất quán; ba lớp cùng hỏng mới
gây mất mát dữ liệu.

## 1.4 Ngôn ngữ chung (Ubiquitous Language)

| Thuật ngữ | Định nghĩa |
|---|---|
| **Station** | Địa điểm vật lý chứa nhiều trụ sạc |
| **Connector** | Một đầu sạc cụ thể (CCS2 / CHAdeMO / Type 2 / GB/T) — đơn vị nhỏ nhất có thể giữ chỗ |
| **Hold** | Giữ chỗ tạm thời có thời hạn (15 phút), chưa phải cam kết |
| **Booking** | Cam kết của tài xế với một trụ tại một thời điểm |
| **Payment** | Nỗ lực thu tiền qua đối tác; một booking có thể có nhiều Payment thất bại nhưng chỉ một Payment thành công |
| **IPN** | *Instant Payment Notification* — webhook MoMo gửi kết quả, nguồn sự thật về thanh toán |
| **Reconciliation** | Tiến trình định kỳ đối chiếu trạng thái nội bộ với MoMo |
| **Saga state** | Vị trí hiện tại của booking trong luồng phân tán, phục vụ vận hành và điều tra |
