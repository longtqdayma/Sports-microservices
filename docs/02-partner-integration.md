# 2. Tích hợp đối tác — MoMo AIO v2

## 2.1 Mẫu tích hợp (Integration Pattern)

Bài toán thanh toán qua ví điện tử có ba đặc tính khiến không thể xử lý như một lệnh
gọi hàm thông thường:

1. **Kết quả không trả về ngay** — người dùng còn phải mở app, xác thực sinh trắc học,
   bấm xác nhận. Có thể mất 5 giây, cũng có thể 5 phút, hoặc không bao giờ.
2. **Không rollback được** — MoMo đã trừ tiền thì không có lệnh "undo", chỉ có "refund"
   là một giao dịch mới với chi phí và thời gian riêng.
3. **Kênh thông báo không đáng tin** — IPN đi qua Internet công cộng, có thể mất, đến
   trễ, đến lặp, hoặc bị giả mạo.

Vì vậy hệ thống dùng **bốn mẫu chồng lên nhau**:

| Mẫu | Giải quyết vấn đề | Nơi hiện thực |
|---|---|---|
| **Anti-Corruption Layer** | Khái niệm của MoMo không rò rỉ vào miền nghiệp vụ | `payment-service/src/momo/momo-gateway.js` |
| **Async Request-Reply qua Webhook** | Kết quả đến sau, qua kênh khác | `POST /api/v1/payments/momo/ipn` |
| **Idempotent Receiver** | IPN đến lặp (at-least-once) | Bảng `ipn_receipts`, khoá `dedupe_key` |
| **Reconciliation / Polling fallback** | IPN mất hẳn | `PaymentService.reconcilePending()` |

### Anti-Corruption Layer — vì sao quan trọng

Miền nghiệp vụ của VoltGo chỉ biết bốn trạng thái: `PENDING`, `SUCCEEDED`, `FAILED`,
`EXPIRED`. Nó **không biết** MoMo tồn tại, không biết `resultCode` là gì, không biết
`transId` khác `orderId` ra sao.

`MoMoGateway` là lớp duy nhất nói được cả hai ngôn ngữ. Toàn bộ việc dịch nằm ở một
hàm riêng tư:

```js
#toPaymentResult(raw) {                    // MoMo → domain
  const code = Number(raw.resultCode);
  if (code === 0)                             return { status: 'SUCCEEDED', ... };
  if ([1000, 1001, 7000, 7002, 9000].includes(code)) return { status: 'PENDING', ... };
  if ([1005, 1004, 1080].includes(code))      return { status: 'EXPIRED', ... };
  return { status: 'FAILED', ... };
}
```

**Hệ quả kiểm chứng được:** thêm VNPay hay ZaloPay chỉ cần viết một adapter mới hiện
thực cùng interface (`createPayment` / `queryPayment` / `refundPayment` / `verifyIpn`).
`PaymentService`, `BookingSaga`, `station-service` và toàn bộ tầng nghiệp vụ **không
đổi một dòng**. Đây là ứng dụng trực tiếp của Dependency Inversion Principle: tầng
cao phụ thuộc vào trừu tượng, không phụ thuộc vào MoMo.

## 2.2 Contract với đối tác

Mock service hiện thực **đúng đặc tả MoMo AIO v2**, không phải một API "na ná":

| Endpoint | Mục đích | VoltGo dùng khi nào |
|---|---|---|
| `POST /v2/gateway/api/create` | Khởi tạo giao dịch | Bước T3 của saga |
| `POST /v2/gateway/api/query` | Truy vấn trạng thái | Job đối soát, lệnh sync thủ công |
| `POST /v2/gateway/api/refund` | Hoàn tiền | Bù trừ C4 |
| `POST {ipnUrl}` | MoMo gọi ngược về | Bước T4 của saga |
| `GET /v2/gateway/pay` | Trang thanh toán | Người dùng được chuyển hướng tới |

Nhờ trùng khớp contract, việc chuyển sang sandbox thật của MoMo chỉ là **đổi một biến
môi trường**:

```diff
- MOMO_ENDPOINT=http://momo-mock:3004
+ MOMO_ENDPOINT=https://test-payment.momo.vn
```

Bộ credential sandbox công khai của MoMo đã được cấu hình sẵn trong `.env.example`:

```
MOMO_PARTNER_CODE=MOMOBKUN20180529
MOMO_ACCESS_KEY=klm05TvNBzhg7h7j
MOMO_SECRET_KEY=at67qH6mk8w5Y1nAyMoYKMWACiEi2bsa
MOMO_REQUEST_TYPE=captureWallet
```

*Lưu ý khi chạy sandbox thật:* `MOMO_IPN_URL` phải là địa chỉ công khai MoMo gọi được
(dùng `ngrok http 8000` khi chạy local, hoặc hostname ALB khi đã deploy lên EKS).

## 2.3 Cơ chế chữ ký

Chữ ký là `HMAC-SHA256(rawString, secretKey)` ở dạng hex thường. Điểm dễ sai nhất khi
tích hợp MoMo: **thứ tự trường trong rawString là cố định theo tài liệu, không phải sắp
xếp alphabet**. Hệ thống khai báo tường minh thứ tự này thay vì để lập trình viên nhớ:

```js
// payment-service/src/momo/signature.js
export const RAW_ORDER = {
  create: ['accessKey','amount','extraData','ipnUrl','orderId','orderInfo',
           'partnerCode','redirectUrl','requestId','requestType'],
  query:  ['accessKey','orderId','partnerCode','requestId'],
  refund: ['accessKey','amount','description','orderId','partnerCode','requestId','transId'],
  ipn:    ['accessKey','amount','extraData','message','orderId','orderInfo','orderType',
           'partnerCode','payType','requestId','responseTime','resultCode','transId'],
};
```

So sánh chữ ký dùng `crypto.timingSafeEqual` chứ không dùng `===`, để không rò rỉ
thông tin qua kênh phụ thời gian (timing side-channel) cho phép dò dần từng byte.

Bộ `tests/signature.test.mjs` chứng minh payment-service và momo-mock — hai codebase
độc lập — sinh **cùng một chữ ký** cho cùng payload, tức là contract được kiểm chứng
hai chiều chứ không phải tự ký tự kiểm.

## 2.4 Bảo mật webhook IPN — năm lớp

Endpoint IPN là bề mặt tấn công nguy hiểm nhất của toàn hệ thống: nó **công khai,
không có JWT** (đối tác không sở hữu token của ta) và **thay đổi trạng thái tiền**.

| Lớp | Chống lại | Hiện thực |
|---|---|---|
| 1. Xác thực HMAC | Giả mạo IPN | `verifySignature()` timing-safe |
| 2. Đối chiếu `partnerCode` | IPN từ merchant khác | So với cấu hình |
| 3. **Đối chiếu `amount` với bản ghi nội bộ** | Sửa số tiền | So với `payments.amount` trong DB |
| 4. Khử trùng lặp | Xử lý lặp gây cộng dồn | `sha256(orderId\|transId\|resultCode)` |
| 5. Rate limit + giới hạn body | Làm ngập / DoS | Kong plugin |

Lớp 3 tồn tại vì lớp 1 **chưa đủ**: kẻ tấn công có chữ ký hợp lệ của một giao dịch
50.000đ có thể phát lại nó cho một booking 5.000.000đ nếu ta chỉ tin chữ ký. Test
`IPN sửa amount bị từ chối` kiểm chứng chính lỗ hổng này.

### Vì sao khoá khử trùng lặp không phải là chữ ký

Đây là **lỗi thiết kế thật đã bị bộ test bắt được** trong quá trình xây dựng, đáng ghi
lại vì rất dễ mắc:

> Thiết kế ban đầu dùng cột `signature` làm khoá dedupe. Nhưng `responseTime` nằm
> **trong** rawString được ký. Mỗi lần MoMo gửi lại IPN, `responseTime` đổi → chữ ký
> đổi → hai bản ghi khác nhau lọt vào DB → booking bị xử lý hai lần.

Khoá đúng phải **xác định theo nội dung nghiệp vụ**, độc lập với thời điểm gửi:

```js
const dedupeKey = sha256(`${orderId}|${partnerTransId}|${resultCode}`);
// INSERT ... ON CONFLICT (dedupe_key) DO NOTHING
```

Đồng thời `momo-mock-service` được sửa để **cache payload IPN**, tính một lần và tái
sử dụng cho mọi lần retry — đúng hành vi của MoMo thật.

## 2.5 Chống chịu lỗi khi gọi ra ngoài

| Cơ chế | Tham số | Lý do chọn |
|---|---|---|
| Timeout cứng | 8s | MoMo cam kết < 5s; 8s cho biên an toàn mà không giữ kết nối quá lâu |
| Retry | Chỉ với 502/503/504/429 và lỗi mạng | **Không retry 4xx** — sai chữ ký thì gọi lại vẫn sai |
| Backoff | Luỹ thừa + full jitter | Tránh cả đàn client cùng retry một nhịp gây bão |
| Circuit breaker | Mở sau 5 lỗi, thử lại sau 30s | Fail nhanh khi MoMo sập, không để hàng đợi ứ đọng |
| Bulkhead | Breaker riêng cho từng đối tác | MoMo sập không kéo theo service khác |

Điểm tinh tế: `booking-service` đặt timeout gọi `payment-service` là **12 giây**, lớn
hơn timeout MoMo (8s). Nếu đặt ngược lại, booking sẽ bỏ cuộc trong khi payment vẫn
đang chờ MoMo — dẫn tới trạng thái mồ côi: giao dịch được tạo ở MoMo nhưng booking đã
bù trừ. **Timeout phải giảm dần khi đi vào sâu trong chuỗi gọi.**

## 2.6 Kiểm thử tích hợp đối tác

`momo-mock-service` có một **control plane** cho phép tiêm lỗi, biến các tình huống
hiếm gặp trong sản xuất thành test tự động chạy được:

```bash
curl -X POST localhost:3004/mock/chaos -H 'Content-Type: application/json' \
  -d '{"dropIpn": true}'          # chứng minh reconciliation hoạt động
  -d '{"duplicateIpn": true}'     # chứng minh khử trùng lặp hoạt động
  -d '{"latencyMs": 9000}'        # chứng minh timeout + circuit breaker hoạt động
  -d '{"failCreateRate": 0.5}'    # chứng minh retry + bù trừ hoạt động
```

Kết quả: 10/10 test contract MoMo và 17/17 test end-to-end đều đạt, bao gồm các kịch
bản IPN mất, IPN lặp, IPN giả mạo và hoàn tiền.
