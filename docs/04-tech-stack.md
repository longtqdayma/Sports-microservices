# 4. Ngăn xếp công nghệ

## 4.1 Bảng lựa chọn và lý do

| Thành phần | Công nghệ | Lý do chọn | Phương án đã cân nhắc |
|---|---|---|---|
| Ngôn ngữ | Node.js 20 LTS (ESM) | Workload chủ yếu là I/O (gọi DB, gọi đối tác); mô hình non-blocking hiệu quả với ít tài nguyên. Cùng ngôn ngữ với React Native ở client | Go (nhanh hơn nhưng chậm phát triển hơn), Java Spring (nặng cho demo) |
| Web framework | Express 4 | Middleware chain minh bạch, hệ sinh thái lớn, dễ chấm điểm vì ai cũng đọc được | Fastify (nhanh hơn ~15%, nhưng lợi thế không đáng kể khi nút thắt là DB và MoMo) |
| CSDL | PostgreSQL 16 | Cần **giao dịch ACID** cho outbox pattern; `FOR UPDATE SKIP LOCKED` cho relay đa replica; `ON CONFLICT` cho idempotency; JSONB cho payload event | MongoDB (không có transaction xuyên bảng đủ mạnh cho outbox) |
| Message broker | Kafka (KRaft, không ZooKeeper) | Lưu trữ log bền vững cho phép **phát lại** khi consumer có bug; nhiều consumer group độc lập; phân vùng theo `bookingId` giữ thứ tự sự kiện của cùng một booking | RabbitMQ (đơn giản hơn nhưng không phát lại được; xem ADR-003) |
| API Gateway | Kong 3.7 (DB-less) | Cấu hình khai báo trong Git → hạ tầng như mã nguồn; plugin JWT/rate-limit/CORS/Prometheus có sẵn | Nginx (phải tự viết plugin), AWS API Gateway (khoá vào nhà cung cấp) |
| Identity Provider | Keycloak 25 | OIDC chuẩn, có JWKS, quản lý vai trò, PKCE cho ứng dụng di động công khai | Auth0/Cognito (dịch vụ trả phí, khó tái lập cho người chấm) |
| Metrics | Prometheus + Grafana 11 | Mô hình pull hợp với K8s (service discovery qua annotation); PromQL mạnh | CloudWatch (khoá nhà cung cấp, đắt khi nhiều chỉ số tuỳ biến) |
| Logs | Elasticsearch + Fluent Bit + Kibana | Fluent Bit tốn ~10MB RAM mỗi node (Logstash tốn hơn 500MB); truy vấn theo `correlationId` xuyên service | Loki (nhẹ hơn nhưng đề bài yêu cầu EFK) |
| Đóng gói | Docker multi-stage, chạy non-root | Ảnh nhỏ, không có công cụ build trong ảnh chạy, uid 10001 | — |
| Điều phối | Kubernetes 1.30 / Amazon EKS | HPA, PDB, rolling update, NetworkPolicy, probe | ECS (đơn giản hơn nhưng đề bài yêu cầu K8s) |

## 4.2 Danh sách service

| Service | Cổng | Trách nhiệm | CSDL riêng | Vai trò với Kafka |
|---|---|---|---|---|
| `station-service` | 3001 | Danh mục trạm/trụ, giữ & giải phóng trụ, sweeper hold hết hạn | `voltgo_station` | Producer |
| `booking-service` | 3002 | **Saga orchestrator**, vòng đời booking | `voltgo_booking` | Producer + Consumer |
| `payment-service` | 3003 | ACL với MoMo, webhook IPN, hoàn tiền, đối soát | `voltgo_payment` | Producer |
| `momo-mock-service` | 3004 | **Mock đối tác** — hiện thực contract MoMo AIO v2 | Trong bộ nhớ | — |
| `notification-service` | 3005 | Thông báo cho người dùng | `voltgo_notification` | Consumer |

## 4.3 Thư viện dùng chung `@voltgo/common`

Được tổ chức theo npm workspaces. Mỗi module có một trách nhiệm duy nhất
(Single Responsibility):

| Module | Nội dung |
|---|---|
| `config.js` | Đọc biến môi trường, **fail-fast** khi thiếu biến bắt buộc — sập lúc khởi động tốt hơn sập lúc 3 giờ sáng |
| `logger.js` | Pino JSON ra stdout; `AsyncLocalStorage` mang `correlationId` xuyên suốt call stack mà không phải truyền tham số; **redact** `authorization`, `signature`, `secretKey` |
| `errors.js` | Lớp `AppError` + middleware xử lý lỗi RFC 7807 |
| `http.js` | `httpJson()` với timeout cứng, retry chọn lọc, backoff + full jitter, và `CircuitBreaker` ba trạng thái |
| `db.js` | Pool kết nối, helper `withTransaction`, `waitForDb` khi khởi động |
| `metrics.js` | Registry Prometheus + các chỉ số nghiệp vụ dùng chung |
| `auth.js` | Verify JWT qua JWKS (phòng vệ theo chiều sâu, sau Kong), `requireInternalKey` |
| `kafka.js` | Producer idempotent, consumer at-least-once, định tuyến DLQ |
| `outbox.js` | `enqueueEvent`, `startOutboxRelay` với `SKIP LOCKED` |
| `app.js` | Factory `createApp()` — mọi service khởi tạo giống hệt nhau |

**Vì sao tách thư viện chung:** không phải để tiết kiệm dòng code, mà để **hành vi ngang
(cross-cutting) đồng nhất**. Nếu mỗi service tự viết logic retry, sẽ có năm chính sách
retry khác nhau, ba trong số đó sai. Chuẩn hoá một chỗ là chuẩn hoá cho toàn hệ thống.

## 4.4 Nguyên tắc thiết kế mã nguồn

**SOLID áp dụng cụ thể:**

- **S** — `MoMoGateway` chỉ nói chuyện với MoMo. `PaymentService` chỉ chứa quy tắc
  nghiệp vụ. `PaymentRepository` chỉ truy cập dữ liệu. Ba lớp, ba lý do thay đổi.
- **O** — Thêm đối tác thanh toán mới = thêm một gateway class, không sửa lớp cũ.
- **L** — Mọi gateway tuân thủ cùng contract, thay thế được cho nhau.
- **I** — `StationClient` chỉ phơi ra `reserve/confirm/release`, không phơi ra toàn bộ
  API của station-service.
- **D** — `BookingSaga` nhận repository và client qua constructor, không tự khởi tạo →
  test được bằng cách tiêm bản giả.

**Kiến trúc phân tầng trong mỗi service:**

```
index.js          (tầng HTTP: route, validate, ánh xạ lỗi — không có nghiệp vụ)
   ↓
*-service.js      (tầng nghiệp vụ: quy tắc, saga, quyết định — không biết HTTP, không biết SQL)
   ↓
repository.js     (tầng dữ liệu: SQL — không có quy tắc nghiệp vụ)
   ↓
clients.js        (tầng ra ngoài: gọi service khác / đối tác)
```

Kiểm chứng được: `booking-saga.js` không import `express`, `repository.js` không chứa
câu lệnh `if` về nghiệp vụ.

## 4.5 Bảo mật đã hiện thực

| Hạng mục | Cách làm |
|---|---|
| Xác thực | OIDC + JWT RS256, verify chữ ký bằng JWKS (không dùng khoá đối xứng dùng chung) |
| Phân quyền | Vai trò `driver` / `operator` / `admin`; kiểm tra quyền sở hữu tài nguyên ở tầng nghiệp vụ |
| Phòng vệ theo chiều sâu | Kong verify JWT, service verify lại — thủng gateway chưa đủ để thủng hệ thống |
| SQL Injection | Truy vấn tham số hoá 100%, không nối chuỗi SQL |
| Kiểm định đầu vào | Kiểm tra kiểu, biên, enum ở biên HTTP; `express.json({ limit })` |
| Bí mật | Không hard-code; K8s Secret (production dùng AWS Secrets Manager + External Secrets Operator) |
| Rò rỉ qua log | Pino redact `authorization`, `signature`, `secretKey`, `accessKey` |
| Bề mặt container | Non-root uid 10001, `readOnlyRootFilesystem`, drop toàn bộ capability |
| Mạng | NetworkPolicy mặc định chặn; chỉ mở luồng cần thiết |
| Toàn vẹn webhook | HMAC timing-safe + đối chiếu số tiền + khử trùng lặp |
| Vận chuyển | TLS kết thúc ở ALB (chứng chỉ ACM), chuyển hướng HTTP→HTTPS |

## 4.6 Yêu cầu môi trường

**Chạy local:** Docker 24+, Docker Compose v2, `make`, `jq`, `curl`. RAM tối thiểu 8GB
(Elasticsearch chiếm phần lớn).

**Chạy test không cần Docker:** Node.js 20+ và PostgreSQL 16 chạy local.

**Deploy AWS:** AWS CLI v2 đã cấu hình, `eksctl`, `kubectl` 1.30+, quyền tạo
EKS/VPC/ECR/ALB.
