# 3. Thiết kế API

Đặc tả máy đọc được: [`openapi/voltgo-api.yaml`](openapi/voltgo-api.yaml) (13 endpoint,
9 schema) và [`openapi/momo-partner-api.yaml`](openapi/momo-partner-api.yaml).

Xem bằng Swagger UI: `make openapi` → http://localhost:8081

## 3.1 Nguyên tắc thiết kế

| Nguyên tắc | Áp dụng cụ thể |
|---|---|
| Tài nguyên là danh từ, thao tác là động từ HTTP | `/stations`, `/bookings`, `/payments` |
| Phiên bản trên đường dẫn | `/api/v1/...` — hiển nhiên khi đọc log, không phụ thuộc header |
| Hành động không CRUD dùng sub-resource | `POST /bookings/{id}/cancel`, `POST /payments/{id}/refund` |
| Lỗi theo RFC 7807 | `application/problem+json` |
| Idempotency ở tầng ghi | Header `Idempotency-Key` |
| Tiền là số nguyên | VND không có phần lẻ; số thực gây sai lệch khi đối soát |
| Truy vết xuyên hệ thống | Header `X-Correlation-ID` sinh ở Kong, xuất hiện trong mọi log |

## 3.2 Phân tách API công khai và API nội bộ

Đây là quyết định thiết kế then chốt về bảo mật:

```
Internet ──► ALB ──► Kong ──► /api/v1/*        (công khai, có JWT)
                                 │
             KHÔNG định tuyến ──► /internal/v1/*  (chỉ trong cluster, X-Internal-Key)
```

`station-service` có hai nhóm endpoint hoàn toàn khác nhau:

| Nhóm | Ví dụ | Ai gọi | Xác thực |
|---|---|---|---|
| Công khai | `GET /api/v1/stations` | App tài xế | JWT (Kong + service tự verify lại) |
| Nội bộ | `POST /internal/v1/connectors/{id}/reserve` | booking-service | `X-Internal-Key` + NetworkPolicy |

Kong **không có route nào** trỏ tới `/internal/v1/*`. Nếu người dùng cuối gọi được
endpoint reserve, họ có thể giữ chỗ mà không trả tiền — tức là phá vỡ bất biến cốt lõi
của hệ thống. Việc chặn nằm ở ba tầng độc lập: không có route ở gateway, kiểm tra
`X-Internal-Key` ở tầng ứng dụng, và NetworkPolicy mặc định chặn ở tầng mạng K8s.

## 3.3 Quyết định: `POST /bookings` làm ba việc

M��t REST thuần tuý sẽ tách thành ba lời gọi: giữ trụ → tạo booking → tạo payment.
Thiết kế này gộp lại thành một, có chủ ý:

**Lý do.** Ba bước đó là **một giao dịch nghiệp vụ nguyên tử về mặt ý nghĩa**. Nếu để
client điều phối, client sẽ trở thành saga orchestrator — và một app di động có thể bị
mất sóng, bị người dùng tắt, hoặc bị kill giữa chừng. Khi đó trụ sạc bị giữ vĩnh viễn
mà không ai chịu trách nhiệm bù trừ. **Orchestrator phải nằm ở nơi có thể phục hồi
sau sự cố**, tức là ở server.

**Đánh đổi.** Endpoint này chậm hơn (phải chờ MoMo, ~300–800ms) và ghép ba service.
Chấp nhận được vì đây là hành động người dùng chủ động chờ đợi, và độ ghép nối là ghép
theo hướng điều phối chứ không phải ghép dữ liệu.

**Điều không gộp:** trạng thái `CONFIRMED` **không** trả về trong response này. Nó phụ
thuộc vào thao tác của người dùng trên app MoMo — có thể mất vài phút. Giữ kết nối HTTP
chờ đợi là phản mẫu. Client nhận `PENDING_PAYMENT` + `payUrl`, sau đó polling hoặc chờ
push notification.

## 3.4 Idempotency

M��ng di động Việt Nam mất gói thường xuyên. Client retry là chuyện bình thường, và
retry một lệnh tạo booking có thể trừ tiền hai lần.

```
POST /api/v1/bookings
Idempotency-Key: 3f2504e0-4f89-11d3-9a0c-0305e82c3301
```

Hiện thực bằng ràng buộc ở tầng cơ sở dữ liệu chứ không bằng kiểm tra ở tầng ứng dụng:

```sql
CREATE UNIQUE INDEX ux_bookings_idem ON bookings(user_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
```

Kiểm tra kiểu "SELECT rồi INSERT" ở tầng ứng dụng có cửa sổ tranh chấp (race window)
giữa hai lệnh — hai request song song đều thấy "chưa tồn tại" rồi cùng ghi. Ràng buộc
unique ở DB là nơi duy nhất bảo đảm được tính nguyên tử. Khi đụng ràng buộc, service
bắt lỗi `23505` và trả về booking đã tạo trước đó với `replayed: true`, mã 200 thay vì 201.

## 3.5 Thiết kế lỗi

M��i lỗi theo RFC 7807:

```json
{
  "type": "https://docs.voltgo.io/errors/CONFLICT",
  "title": "CONFLICT",
  "status": 409,
  "detail": "Trụ sạc đã được giữ bởi booking khác",
  "instance": "/api/v1/bookings",
  "correlationId": "9f49587a-4d71-4bc9-8371-cc40d41067ac",
  "errors": { "connectorId": "cn_lotte_01" }
}
```

`correlationId` cho phép người dùng đọc mã lỗi qua điện thoại cho bộ phận hỗ trợ, và
đội vận hành tìm ngay toàn bộ chuỗi log xuyên năm service trong Kibana.

### Nguyên tắc: lỗi nghiệp vụ của downstream không được biến thành 502

Đây là **lỗi thiết kế thứ hai bị test bắt được**. Ban đầu, mọi phản hồi không thành công
từ service nội bộ đều bị bọc thành `502 UPSTREAM_ERROR`. Test "5 request đồng thời giành
1 trụ" cho thấy hậu quả: bốn request lẽ ra nhận `409 Trụ đã được giữ` lại nhận `502 Lỗi
hệ thống`. Client không thể phân biệt "bạn cần chọn trụ khác" với "hệ thống đang hỏng".

Cách sửa trong `packages/common/src/http.js`:

```js
if (res.status >= 400 && res.status < 500) {
  breaker?.onSuccess();          // KHÔNG tính vào circuit breaker
  throw new AppError(res.status, data?.title, data?.detail, data?.errors);
}
```

Hai hệ quả, cả hai đều quan trọng:
1. **Ngữ nghĩa** — 409 vẫn là 409 khi tới client.
2. **Vận hành** — một loạt 409 hợp lệ (giờ cao điểm, nhiều người tranh cùng trụ) không
   làm mở circuit breaker và gây mất dịch vụ toàn cục. Circuit breaker chỉ nên phản ứng
   với sự cố hạ tầng, không phản ứng với nghiệp vụ.

## 3.6 Bảng mã lỗi

| HTTP | `title` | Khi nào |
|---|---|---|
| 400 | `BAD_REQUEST` | Sai kiểu dữ liệu, thiếu trường bắt buộc |
| 401 | `UNAUTHORIZED` | Thiếu/hết hạn JWT — Kong chặn tại edge |
| 403 | `FORBIDDEN` | Sai vai trò, không sở hữu tài nguyên, hoặc chữ ký IPN sai |
| 404 | `NOT_FOUND` | Không tồn tại tài nguyên |
| 409 | `CONFLICT` | Trụ đã bị giữ; xung đột trạng thái |
| 422 | `UNPROCESSABLE` | Đúng cú pháp, vi phạm quy tắc nghiệp vụ (huỷ booking đã hoàn thành, hoàn quá số đã thu) |
| 429 | `TOO_MANY_REQUESTS` | Vượt rate limit ở Kong |
| 502 | `UPSTREAM_ERROR` | Đối tác lỗi thật sự |
| 503 | `SERVICE_UNAVAILABLE` | Circuit breaker đang mở |

## 3.7 Ví dụ gọi thực tế

```bash
# 1. Lấy token
TOKEN=$(bash scripts/get-token.sh driver01 'Passw0rd!')

# 2. Tìm trạm quanh Hà Đông trong bán kính 10 km
curl -s "http://localhost:8000/api/v1/stations?lat=20.97&lng=105.75&radiusKm=10" \
  -H "Authorization: Bearer $TOKEN" | jq '.items[] | {name, distanceKm, availableConnectors}'

# 3. Đặt chỗ + khởi tạo thanh toán
curl -s -X POST http://localhost:8000/api/v1/bookings \
  -H "Authorization: Bearer $TOKEN" \
  -H "Idempotency-Key: $(uuidgen)" \
  -H 'Content-Type: application/json' \
  -d '{"stationId":"st_hn_lotte","connectorId":"cn_lotte_01","estimatedKwh":18.5}' | jq

# 4. Mở checkout.payUrl trên trình duyệt và bấm "Thanh toán"
#    (hoặc dùng control plane của mock để tự động hoá)
curl -X POST http://localhost:3004/mock/settle \
  -H 'Content-Type: application/json' -d '{"orderId":"VG...","resultCode":0}'

# 5. Kiểm tra kết quả
curl -s http://localhost:8000/api/v1/bookings/bkg_xxx \
  -H "Authorization: Bearer $TOKEN" | jq '{status, sagaState}'
# → { "status": "CONFIRMED", "sagaState": "PAYMENT_CONFIRMED" }
```
