# 6. Khả năng quan sát (Observability)

Ba trụ cột được cài đặt: **metrics** (Prometheus + Grafana), **logs** (EFK), và
**truy vết** qua correlation ID xuyên suốt.

## 6.1 Metrics

### Chỉ số kỹ thuật (mọi service)

| Chỉ số | Loại | Nhãn |
|---|---|---|
| `voltgo_http_request_duration_seconds` | Histogram | `service`, `method`, `route`, `status` |
| `process_*`, `nodejs_*` | Gauge | mặc định của prom-client |

### Chỉ số nghiệp vụ — phần quan trọng hơn

Chỉ số hạ tầng cho biết *hệ thống có sống không*. Chỉ số nghiệp vụ cho biết *hệ thống
có làm đúng việc không* — và đây mới là thứ đánh thức người trực lúc 3 giờ sáng:

| Chỉ số | Loại | Nhãn | Trả lời câu hỏi |
|---|---|---|---|
| `voltgo_business_events_total` | Counter | `service`, `event` | Bao nhiêu booking được xác nhận / huỷ / hoàn tiền? |
| `voltgo_partner_call_duration_seconds` | Histogram | `partner`, `operation`, `outcome` | MoMo đang chậm hay đang lỗi? |
| `voltgo_outbox_pending_messages` | Gauge | `service` | Event có bị tắc không? |

Ví dụ truy vấn PromQL dùng trong dashboard:

```promql
# Tỉ lệ thanh toán thất bại trong 5 phút
sum(rate(voltgo_business_events_total{event="payment.failed"}[5m]))
  / sum(rate(voltgo_business_events_total{event=~"payment.(succeeded|failed)"}[5m]))

# Độ trễ p95 khi gọi MoMo
histogram_quantile(0.95,
  sum by (le, operation) (rate(voltgo_partner_call_duration_seconds_bucket{partner="momo"}[5m])))

# Tồn đọng outbox — chỉ báo sớm nhất khi Kafka có vấn đề
max by (service) (voltgo_outbox_pending_messages)
```

### Cảnh báo (`infra/observability/alert-rules.yml`)

| Cảnh báo | Ngưỡng | Ý nghĩa vận hành |
|---|---|---|
| `ServiceDown` | up == 0 trong 1 phút | Mất service |
| `HighApiErrorRate` | 5xx > 5% trong 5 phút | Lỗi hệ thống |
| `HighApiLatencyP95` | p95 > 2s trong 10 phút | Suy giảm hiệu năng |
| `MoMoPartnerSlow` | p95 gọi MoMo > 5s | Đối tác chậm — sắp bung timeout |
| `MoMoPartnerErrorSpike` | lỗi > 20% trong 5 phút | Đối tác có sự cố |
| `PaymentFailureRateHigh` | thất bại > 30% trong 10 phút | **Có thể mất doanh thu** |
| `OutboxBacklogGrowing` | tồn > 100 bản ghi trong 5 phút | Kafka hoặc relay có vấn đề |

`OutboxBacklogGrowing` là cảnh báo tinh tế nhất: nó phát hiện sự cố **trước khi** người
dùng cảm nhận được. Booking vẫn tạo được, tiền vẫn thu được, nhưng thông báo và bước
xác nhận đang ứ đọng — nếu chờ tới khi người dùng phàn nàn thì đã quá muộn.

### Dashboard Grafana

`infra/observability/grafana/dashboards/voltgo-overview.json` — 12 panel, tự động nạp
qua provisioning, chia ba khu vực: sức khoẻ hệ thống · phễu nghiệp vụ · tình trạng đối tác.

Truy cập local: http://localhost:3000 (`admin` / `admin`).

## 6.2 Logs

### Đường đi

```
Ứng dụng (pino JSON → stdout)
   → Docker/containerd ghi ra file
   → Fluent Bit (DaemonSet, parser cri)
   → Elasticsearch (index voltgo-YYYY.MM.DD)
   → Kibana
```

### Vì sao log dạng JSON

Log dạng văn bản tự do không truy vấn được. Mọi bản ghi của VoltGo đều có cấu trúc:

```json
{
  "level": 30,
  "time": "2026-08-01T02:33:37.486Z",
  "service": "booking-service",
  "correlationId": "9f49587a-4d71-4bc9-8371-cc40d41067ac",
  "bookingId": "bkg_4cfeeeb06431409baaf8",
  "event": "saga.payment_confirmed",
  "msg": "booking chuyển sang CONFIRMED"
}
```

Nhờ vậy truy vấn được trong Kibana: `correlationId: "9f49..."` trả về **toàn bộ chuỗi
sự kiện xuyên năm service** cho một request duy nhất — từ lúc Kong nhận request, qua
saga, sang MoMo, tới IPN quay về và thông báo được gửi.

### Cách correlation ID lan truyền

1. Kong sinh `X-Correlation-ID` nếu client chưa gửi
2. Middleware `correlation` đưa vào `AsyncLocalStorage`
3. `logger` tự đọc từ đó — **lập trình viên không phải truyền tham số thủ công**
4. `httpJson()` tự gắn lại vào header khi gọi service khác
5. Khi phát event, ID được nhúng vào metadata; consumer khôi phục lại

Điểm 3 quan trọng về mặt kỹ thuật: nếu phải truyền `correlationId` qua từng lời gọi
hàm, sẽ có chỗ quên, và chuỗi truy vết bị đứt đúng lúc cần nhất.

### Che thông tin nhạy cảm

```js
redact: ['req.headers.authorization', 'req.headers["x-internal-key"]',
         '*.signature', '*.secretKey', '*.accessKey']
```

Nếu không có, chữ ký HMAC và secret của đối tác sẽ nằm vĩnh viễn trong Elasticsearch —
nơi có quyền truy cập rộng hơn nhiều so với biến môi trường.

## 6.3 Health check

| Endpoint | Kiểm tra gì | K8s dùng làm gì |
|---|---|---|
| `/healthz` | Tiến trình còn sống | `livenessProbe` — sai thì K8s khởi động lại pod |
| `/readyz` | **Kết nối DB và Kafka thật sự** | `readinessProbe` — sai thì rút khỏi load balancer |
| `/metrics` | Prometheus scrape | annotation `prometheus.io/scrape` |

Phân biệt liveness và readiness là điều dễ làm sai: nếu `/healthz` cũng kiểm tra DB thì
khi DB tạm chậm, K8s sẽ **khởi động lại toàn bộ pod** — làm sự cố nặng thêm thay vì
chỉ tạm rút khỏi luồng traffic.

## 6.4 Truy cập

**Local**

| Giao diện | Địa chỉ |
|---|---|
| Grafana | http://localhost:3000 — `admin`/`admin` |
| Prometheus | http://localhost:9090 |
| Kibana | http://localhost:5601 — index pattern `voltgo-*` |
| Kafka UI | http://localhost:8090 |
| Kong Admin | http://localhost:8001 |

**Trên EKS**

```bash
kubectl -n voltgo-observability port-forward svc/grafana 3000:3000
kubectl -n voltgo-observability port-forward svc/kibana 5601:5601
kubectl -n voltgo logs -f -l app=booking-service --max-log-requests 10
```

## 6.5 Ví dụ điều tra sự cố

**Tình huống:** người dùng báo "tôi đã trả tiền nhưng booking chưa được xác nhận".

```
1. Grafana → panel "Payment funnel" → thấy payment.succeeded bình thường,
   nhưng booking.confirmed tụt xuống
   → khoanh vùng: vấn đề nằm sau bước thanh toán

2. Grafana → panel "Outbox pending" → payment-service tồn 400 bản ghi
   → khoanh vùng: event không rời khỏi payment-service

3. Kibana → service: "payment-service" AND level >= 50
   → thấy lỗi kết nối Kafka

4. kubectl -n voltgo get pods -l app=kafka
   → Kafka pod đang CrashLoopBackOff

Kết luận: Kafka sập. Tiền đã thu an toàn, event nằm nguyên trong outbox,
sẽ tự động được đẩy đi khi Kafka phục hồi — không mất dữ liệu, chỉ chậm.
```

Điểm cần nhấn mạnh: chính thiết kế Outbox biến một sự cố *mất dữ liệu* thành một sự cố
*chậm trễ*. Khả năng quan sát cho phép khẳng định điều đó chỉ trong bốn bước.
