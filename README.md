# VoltGo — Nền tảng đặt chỗ & thanh toán trạm sạc xe điện

Hệ thống microservices hiện thực luồng nghiệp vụ **"Book & Pay"**: tài xế giữ chỗ một
trụ sạc cụ thể và thanh toán trước qua **ví MoMo** (đối tác bên thứ ba).

> Ràng buộc "giữ chỗ chỉ có hiệu lực khi đã trả tiền" tạo ra bài toán phân tán thật:
> một giao dịch nghiệp vụ trải trên **tồn kho vật lý** (trụ sạc) + **đơn hàng** + **ví
> điện tử bên ngoài** — ba thứ không thể gói trong một transaction cơ sở dữ liệu.

**Trạng thái kiểm thử: 33/33 test đạt** trên PostgreSQL thật và mock đối tác thật.

---

## 1. Đối chiếu với yêu cầu đề bài

| # | Yêu cầu | Hiện thực | Kiểm chứng ở đâu |
|---|---|---|---|
| 1 | Chọn business domain | Đặt chỗ & thanh toán trạm sạc xe điện | [`docs/01-domain-and-workflow.md`](docs/01-domain-and-workflow.md) |
| 2 | Business workflow tích hợp Partner<br>+ integration pattern + flow<br>+ **API documentation** | Saga "Book & Pay" ↔ MoMo AIO v2<br>ACL + Webhook + Reconciliation<br>OpenAPI 3.0, 13 endpoint | [`docs/02-partner-integration.md`](docs/02-partner-integration.md)<br>[`docs/03-api-design.md`](docs/03-api-design.md)<br>[`docs/openapi/`](docs/openapi/) |
| 3 | Technical stack + **≥1 partner mock service** | Node 20 · Postgres · Kafka · Kong · Keycloak<br>`momo-mock-service` hiện thực đúng contract MoMo | [`docs/04-tech-stack.md`](docs/04-tech-stack.md)<br>[`services/momo-mock-service/`](services/momo-mock-service/) |
| 4 | API Gateway (Kong) + Identity Provider (Keycloak) | Kong DB-less khai báo, JWT RS256<br>Keycloak realm `voltgo`, 3 vai trò, 4 người dùng | [`infra/kong/kong.yml`](infra/kong/kong.yml)<br>[`infra/keycloak/realm-voltgo.json`](infra/keycloak/realm-voltgo.json) |
| 5 | Deploy lên K8s cluster | Manifest đầy đủ + eksctl + script triển khai AWS | [`k8s/`](k8s/) · [`docs/05-deployment-aws.md`](docs/05-deployment-aws.md) |
| 6 | Message broker | Kafka (KRaft) + Transactional Outbox + DLQ | [`packages/common/src/outbox.js`](packages/common/src/outbox.js) · [ADR-002](docs/adr/002-transactional-outbox.md) |
| 7 | Observability: EFK + Prometheus/Grafana | 12 panel · 7 cảnh báo · correlation ID xuyên service | [`docs/06-observability.md`](docs/06-observability.md) |

---

## 2. Chạy trong 3 phút

```bash
git clone <repo> && cd voltgo
cp .env.example .env
make up          # khởi động 14 container (lần đầu ~3-5 phút để build)
make demo        # chạy kịch bản end-to-end đầy đủ
```

`make demo` sẽ tự động chạy 8 bước và in kết quả từng bước:

```
[1/8] Kiểm tra hạ tầng ......................... OK
[2/8] Đăng nhập Keycloak (driver01) ............ OK
[3/8] Gọi API không token → phải nhận 401 ...... OK  (chứng minh Kong đang bảo vệ)
[4/8] Tìm trạm sạc quanh Hà Đông ............... 3 trạm, gần nhất 0.21 km
[5/8] Tạo booking + khởi tạo thanh toán MoMo ... bkg_xxx, 83.250đ, có payUrl
[6/8] Giả lập người dùng thanh toán trên MoMo .. IPN đã gửi
[7/8] Chờ saga xác nhận ........................ CONFIRMED, trụ OCCUPIED
[8/8] Kịch bản lỗi:
      A. Người dùng huỷ → bù trừ ............... CANCELLED, trụ AVAILABLE
      B. IPN bị mất → job đối soát cứu ......... CONFIRMED sau 2 chu kỳ
```

### Giao diện truy cập

| Thành phần | Địa chỉ | Đăng nhập |
|---|---|---|
| API (qua Kong) | http://localhost:8000 | Bearer JWT |
| Keycloak | http://localhost:8080 | `admin` / `admin` |
| Grafana | http://localhost:3000 | `admin` / `admin` |
| Prometheus | http://localhost:9090 | — |
| Kibana | http://localhost:5601 | index `voltgo-*` |
| Kafka UI | http://localhost:8090 | — |
| MoMo mock | http://localhost:3004 | — |
| Swagger UI | `make openapi` → http://localhost:8081 | — |

**Người dùng demo** (mật khẩu chung `Passw0rd!`): `driver01`, `driver02` (vai trò
`driver`), `operator01` (vai trò `operator`), `admin01`.

### Gọi thử bằng tay

```bash
TOKEN=$(make -s token)

curl -s "http://localhost:8000/api/v1/stations?lat=20.97&lng=105.75&radiusKm=10" \
  -H "Authorization: Bearer $TOKEN" | jq '.items[] | {name, distanceKm}'

curl -s -X POST http://localhost:8000/api/v1/bookings \
  -H "Authorization: Bearer $TOKEN" -H "Idempotency-Key: $(uuidgen)" \
  -H 'Content-Type: application/json' \
  -d '{"stationId":"st_hn_lotte","connectorId":"cn_lotte_01","estimatedKwh":18.5}' | jq
```

---

## 3. Kiến trúc

```
                                Internet
                                   │
                    ┌──────────────▼───────────────┐
                    │  Kong API Gateway            │
                    │  · JWT RS256 (khoá từ        │
                    │    Keycloak JWKS)            │
                    │  · rate limit · CORS         │
                    │  · sinh X-Correlation-ID     │
                    └───┬──────────────────────┬───┘
                        │                      │ (route IPN: KHÔNG JWT)
      ┌─────────────────┼──────────────┐       │
      │                 │              │       │
┌─────▼──────┐  ┌───────▼──────┐  ┌────▼───────▼───┐   ┌──────────────┐
│  station   │◄─┤   booking    ├─►│    payment     ├──►│  momo-mock   │
│  :3001     │  │   :3002      │  │    :3003       │◄──┤  :3004       │
│            │  │              │  │                │IPN│ (partner)    │
│ trạm/trụ   │  │ SAGA         │  │ ACL MoMo       │   │ AIO v2       │
│ giữ chỗ    │  │ ORCHESTRATOR │  │ đối soát       │   │ + chaos API  │
│ sweeper    │  │              │  │ hoàn tiền      │   └──────────────┘
└─────┬──────┘  └───┬──────┬───┘  └────┬───────────┘
      │             │      │           │
      │ outbox      │      │ consumer  │ outbox
      └─────────────┴──────┴───────────┘
                    │
          ┌─────────▼──────────┐        ┌────────────────────┐
          │  Kafka (KRaft)     ├───────►│  notification      │
          │  booking · payment │        │  :3005 (consumer)  │
          │  charging · dlq    │        └────────────────────┘
          └────────────────────┘

  Mỗi service có PostgreSQL database RIÊNG (database-per-service)
  Observability: Prometheus/Grafana (metrics) · Fluent Bit→Elasticsearch→Kibana (logs)
```

### Saga "Book & Pay"

| Bước | Giao dịch | Bù trừ |
|---|---|---|
| T1 | Giữ trụ sạc (đồng bộ) | C1 Trả trụ về `AVAILABLE` |
| T2 | Ghi booking `PENDING_PAYMENT` | C2 Chuyển `CANCELLED` |
| T3 | Khởi tạo giao dịch MoMo (đồng bộ) | C3 Đánh dấu `FAILED` |
| T4 | Nhận `payment.succeeded` (bất đồng bộ qua Kafka) | C4 Hoàn tiền qua MoMo |
| T5 | Xác nhận trụ `OCCUPIED` | — |

**Bất biến cốt lõi:** *không bao giờ tồn tại trạng thái đã trừ tiền nhưng trụ sạc không
được giữ.* Bảo đảm bằng ba lớp phòng vệ độc lập: IPN (đường nhanh) → job đối soát
(quét 30s) → TTL trên hold + sweeper (chống rò rỉ tài nguyên).

---

## 4. Kết quả kiểm thử

```bash
npm test        # cần PostgreSQL local; xem mục 4.3
```

### 4.1 Đã chạy thật, không phải mô phỏng

| Bộ test | Kết quả | Nội dung |
|---|---|---|
| `tests/signature.test.mjs` | **6/6** | Chữ ký HMAC đúng đặc tả MoMo; hai codebase độc lập sinh cùng chữ ký; IPN sửa số tiền bị từ chối |
| `tests/momo-flow.test.mjs` | **10/10** | Contract create/query/refund/IPN; idempotent theo `orderId`; hoàn tiền một phần; chaos duplicate IPN |
| `tests/e2e.test.mjs` | **17/17** | Toàn bộ saga trên Postgres thật + mock thật |

Các kịch bản trong bộ e2e:

```
✓ tìm trạm theo toạ độ: 3 trạm, gần nhất 0.21 km
✓ saga T1-T3: booking bkg_xxx, amount 83250đ, payUrl từ MoMo
✓ trụ chuyển sang RESERVED (T1 reserve thành công)
✓ gửi lại cùng Idempotency-Key → trả booking cũ, không tạo trùng
✓ IPN → payment SUCCEEDED → event → saga T4 → booking CONFIRMED
✓ saga T5: trụ chuyển RESERVED → OCCUPIED
✓ notification-service nhận 4 event qua message bus
✓ IPN gửi lại lần 2 bị dedupe: trạng thái & updatedAt không đổi
✓ user huỷ trên MoMo → booking CANCELLED + trụ được release (bù trừ C1)
✓ IPN bị mất → payment vẫn PENDING (đúng như sự cố thật)
✓ reconciliation job tự query MoMo, phát hiện đã thu tiền → booking CONFIRMED
✓ IPN chữ ký giả → 403 FORBIDDEN
✓ operator hoàn tiền → gọi MoMo refund → event → booking REFUNDED
✓ 5 request đồng thời giành 1 trụ → 1 thành công, 4 nhận 409 CONFLICT
✓ /metrics expose đủ metric nghiệp vụ + partner cho Prometheus
```

### 4.2 Hai lỗi thiết kế do test bắt được (đã sửa)

**Lỗi 1 — khử trùng lặp IPN theo chữ ký là sai.** `responseTime` nằm trong chuỗi được
ký, nên mỗi lần MoMo gửi lại thì chữ ký khác nhau → dedupe thất bại hoàn toàn.
→ Đổi sang khoá xác định `sha256(orderId|transId|resultCode)`, và cache payload IPN ở
phía mock đúng như MoMo thật. Chi tiết: [ADR-004](docs/adr/004-idempotency-strategy.md).

**Lỗi 2 — lỗi nghiệp vụ 409 của downstream bị bọc thành 502.** Bốn request thua cuộc
khi tranh trụ nhận `502 Lỗi hệ thống` thay vì `409 Trụ đã được giữ`; tệ hơn, chuỗi 409
hợp lệ trong giờ cao điểm sẽ **làm mở circuit breaker** và gây mất dịch vụ toàn cục.
→ Sửa `httpJson()` lan truyền nguyên mã 4xx và không tính 4xx vào circuit breaker.
Chi tiết: [`docs/03-api-design.md` §3.5](docs/03-api-design.md).

### 4.3 Chạy test không cần Docker

```bash
# Cần PostgreSQL 16 chạy local (socket /tmp, cổng 5433, user voltgo)
psql -h /tmp -p 5433 -U voltgo -d postgres -f infra/db/01-init.sql
npm test
```

Bộ e2e chạy với `KAFKA_ENABLED=false` (thay Kafka bằng bus trong bộ nhớ) và
`AUTH_MODE=none` — nhưng **PostgreSQL và MoMo mock là thật**, mọi lệnh gọi giữa các
service vẫn đi qua HTTP thật.

---

## 5. Cấu trúc thư mục

```
voltgo/
├── docs/
│   ├── 01-domain-and-workflow.md      Miền nghiệp vụ, bounded context, saga, nhánh lỗi
│   ├── 02-partner-integration.md      Mẫu tích hợp MoMo, chữ ký, 5 lớp bảo vệ IPN
│   ├── 03-api-design.md               Nguyên tắc thiết kế, idempotency, bảng mã lỗi
│   ├── 04-tech-stack.md               Lựa chọn công nghệ và lý do, SOLID, bảo mật
│   ├── 05-deployment-aws.md           Triển khai EKS, chi phí, xử lý sự cố
│   ├── 06-observability.md            Metrics, logs, cảnh báo, ví dụ điều tra sự cố
│   ├── adr/                           4 Architecture Decision Records
│   └── openapi/                       voltgo-api.yaml · momo-partner-api.yaml
├── packages/common/                   Thư viện dùng chung @voltgo/common
├── services/
│   ├── station-service/               Trạm & trụ sạc, giữ chỗ, sweeper
│   ├── booking-service/               SAGA ORCHESTRATOR
│   ├── payment-service/               ACL MoMo, IPN, đối soát, hoàn tiền
│   ├── momo-mock-service/             PARTNER MOCK — contract MoMo AIO v2
│   └── notification-service/          Consumer thuần
├── infra/
│   ├── docker-compose.yml             14 service cho môi trường local
│   ├── db/01-init.sql                 4 database + dữ liệu mẫu (4 trạm, 9 trụ)
│   ├── kong/kong.yml                  Cấu hình khai báo DB-less
│   ├── keycloak/realm-voltgo.json     Realm, vai trò, người dùng, client
│   └── observability/                 Prometheus, alert, Fluent Bit, dashboard Grafana
├── k8s/
│   ├── 00..40-*.yaml                  Namespace, config, platform, service, Kong, observability
│   └── aws/eksctl-cluster.yaml        Định nghĩa cụm EKS
├── scripts/                           build-and-push-ecr · deploy-eks · demo-e2e · get-token
└── tests/                             33 test
```

---

## 6. Triển khai lên AWS

```bash
eksctl create cluster -f k8s/aws/eksctl-cluster.yaml     # ~15 phút
export AWS_REGION=ap-southeast-1
export AWS_ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
bash scripts/build-and-push-ecr.sh
bash scripts/deploy-eks.sh                                # in ra hostname ALB
```

Chi tiết, ước tính chi phí (~5–7 USD/ngày) và bảng xử lý sự cố:
[`docs/05-deployment-aws.md`](docs/05-deployment-aws.md).

> **Dọn dẹp sau khi chấm xong** — xoá namespace **trước** để ALB được thu hồi:
> ```bash
> kubectl delete namespace voltgo voltgo-observability
> eksctl delete cluster -f k8s/aws/eksctl-cluster.yaml --wait
> ```

---

## 7. Chuyển sang MoMo sandbox thật

Mock hiện thực **đúng** contract MoMo AIO v2, nên chỉ cần đổi một biến môi trường:

```diff
  # .env
- MOMO_ENDPOINT=http://momo-mock:3004
+ MOMO_ENDPOINT=https://test-payment.momo.vn
```

Credential sandbox công khai của MoMo đã có sẵn trong `.env.example`. Khi chạy local,
`MOMO_IPN_URL` phải là địa chỉ MoMo gọi được từ Internet:

```bash
ngrok http 8000
# MOMO_IPN_URL=https://<subdomain>.ngrok.io/api/v1/payments/momo/ipn
```

Không có dòng mã nào phải sửa — đó chính là mục đích của lớp Anti-Corruption Layer.

---

## 8. Các mẫu kiến trúc đã áp dụng

| Mẫu | Vấn đề giải quyết | Vị trí |
|---|---|---|
| Database per Service | Ghép nối qua dữ liệu chung | 4 database tách biệt |
| Saga Orchestration | Giao dịch phân tán không dùng 2PC | `booking-saga.js` · [ADR-001](docs/adr/001-saga-orchestration.md) |
| Transactional Outbox | Bài toán ghi kép (dual-write) | `outbox.js` · [ADR-002](docs/adr/002-transactional-outbox.md) |
| Anti-Corruption Layer | Đối tác rò rỉ vào miền nghiệp vụ | `momo-gateway.js` |
| Idempotent Consumer | Giao hàng at-least-once | `processed_events` · [ADR-004](docs/adr/004-idempotency-strategy.md) |
| Circuit Breaker + Bulkhead | Lỗi lan truyền từ đối tác | `http.js` |
| Retry + Backoff & Jitter | Bão retry đồng loạt | `http.js` |
| Reconciliation | Webhook thất lạc | `payment-service.js` |
| Optimistic Locking (CAS) | Tranh chấp cùng một trụ sạc | `station-service/repository.js` |
| Self-healing Sweeper | Rò rỉ tài nguyên khi tiến trình chết | `station-service/index.js` |
| API Gateway | Xác thực và điều tiết tập trung | Kong |
| Sidecar / DaemonSet logging | Thu thập log không xâm lấn ứng dụng | Fluent Bit |
