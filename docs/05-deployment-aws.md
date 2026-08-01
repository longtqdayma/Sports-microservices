# 5. Triển khai lên AWS EKS

## 5.1 Kiến trúc triển khai

```
                          Internet
                             │
                    ┌────────▼─────────┐
                    │  Route 53 (tuỳ)  │
                    └────────┬─────────┘
                             │
                 ┌───────────▼────────────┐
                 │  AWS WAF v2 (ACL)      │
                 │  ALB (TLS via ACM)     │  ← public subnet, 2 AZ
                 └───────────┬────────────┘
                             │ target-type: ip
        ┌────────────────────▼───────────────────────┐
        │        EKS 1.30 — ap-southeast-1           │
        │                                             │
        │  namespace: voltgo                          │
        │   ┌──────────────────────────────────┐      │
        │   │ Kong (2 replica, DB-less)        │      │
        │   └───────┬──────────────────────────┘      │
        │           │ NetworkPolicy: chỉ Kong → app   │
        │   ┌───────▼──────────────────────────┐      │
        │   │ station · booking · payment ·    │      │
        │   │ notification · momo-mock         │      │
        │   │ (Deployment + HPA + PDB)         │      │
        │   └───────┬──────────────────────────┘      │
        │           │                                  │
        │   ┌───────▼────────┐  ┌─────────────────┐   │
        │   │ Postgres (STS) │  │ Kafka (STS)     │   │
        │   │ Keycloak       │  │ gp3, encrypted  │   │
        │   └────────────────┘  └─────────────────┘   │
        │                                              │
        │  namespace: voltgo-observability             │
        │   Prometheus · Grafana · Elasticsearch       │
        │   Kibana · Fluent Bit (DaemonSet)            │
        └──────────────────────────────────────────────┘
                  nodegroup t3.large × 2–5, private subnet
```

## 5.2 Triển khai bằng ba lệnh

```bash
# 1) Tạo cluster (~15 phút)
eksctl create cluster -f k8s/aws/eksctl-cluster.yaml

# 2) Build & đẩy 5 ảnh lên ECR
export AWS_REGION=ap-southeast-1
export AWS_ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
bash scripts/build-and-push-ecr.sh

# 3) Triển khai toàn bộ manifest
bash scripts/deploy-eks.sh
```

Script bước 3 in ra hostname của ALB khi hoàn tất:

```
✔ VoltGo đã sẵn sàng
  API      : http://k8s-voltgo-xxxx.ap-southeast-1.elb.amazonaws.com
  Keycloak : http://k8s-voltgo-xxxx.../auth
  Grafana  : kubectl -n voltgo-observability port-forward svc/grafana 3000:3000
```

## 5.3 Các bước script `deploy-eks.sh` thực hiện

| Bước | Nội dung |
|---|---|
| 1 | Cài AWS Load Balancer Controller (nếu chưa có), gắn IRSA |
| 2 | Áp `gp3-storageclass.yaml` — gp3 rẻ hơn gp2 ~20%, IOPS cấu hình độc lập, `WaitForFirstConsumer` để volume ở đúng AZ với pod |
| 3 | Tạo namespace, ConfigMap, Secret |
| 4 | `kubectl create configmap` **từ file thật** (`01-init.sql`, `realm-voltgo.json`, `kong.yml`, dashboard Grafana) — cấu hình local và cloud dùng chung một nguồn, không có nguy cơ lệch |
| 5 | Deploy tầng nền (Postgres, Kafka, Keycloak) rồi `kubectl wait` cho tới khi sẵn sàng |
| 6 | `envsubst` thay tag ảnh, deploy 5 service + Kong + Ingress + observability |

## 5.4 Cấu hình sẵn sàng cho sản xuất

| Hạng mục | Đã cấu hình |
|---|---|
| Tính sẵn sàng cao | `topologySpreadConstraints` rải pod đều trên các AZ |
| Nâng cấp không gián đoạn | RollingUpdate `maxUnavailable: 0` + PodDisruptionBudget |
| Tắt êm | `preStop: sleep 5` + `terminationGracePeriodSeconds: 30` — pod rời khỏi Endpoints trước khi ngừng nhận request |
| Kiểm tra sức khoẻ | Ba loại probe: `startupProbe` (chờ khởi động chậm), `livenessProbe` (`/healthz`), `readinessProbe` (`/readyz` — kiểm tra thật kết nối DB và Kafka) |
| Tự co giãn | HPA theo CPU 70% và memory 80%, 2–8 replica |
| Bảo mật container | `runAsNonRoot`, `readOnlyRootFilesystem`, `allowPrivilegeEscalation: false`, drop `ALL` capability |
| Bảo mật mạng | NetworkPolicy mặc định chặn; chỉ mở Kong→app, app→DB, app→Kafka |
| Quyền AWS | IRSA — pod nhận quyền qua ServiceAccount, không dùng khoá tĩnh trong biến môi trường |
| Giới hạn tài nguyên | Mọi container có `requests` và `limits` — không cho một pod ăn hết node |

## 5.5 Cần đổi gì khi chạy sản xuất thật

Bản này đóng gói Postgres và Kafka **trong cluster** để người chấm chạy được ngay bằng
một lệnh. Với hệ thống thật, cần thay:

| Hiện tại (demo) | Sản xuất | Lý do |
|---|---|---|
| Postgres StatefulSet | Amazon RDS Multi-AZ | Tự động failover, sao lưu điểm-thời-gian, không phải tự vận hành |
| Kafka StatefulSet | Amazon MSK | Vá lỗi tự động, giám sát broker |
| K8s Secret (base64) | AWS Secrets Manager + External Secrets Operator | Base64 **không phải mã hoá**; cần xoay vòng bí mật tự động |
| ALB HTTP | HTTPS-only + HSTS + chứng chỉ ACM | Bắt buộc với dữ liệu thanh toán |
| IPN không giới hạn IP | Kong `ip-restriction` với dải IP MoMo | Giảm bề mặt tấn công (đã có comment sẵn trong `kong.yml`) |
| momo-mock-service | Xoá khỏi cụm | Chỉ dùng cho môi trường thấp |
| Keycloak dùng H2 | Keycloak dùng RDS + cụm nhiều node | H2 không bền vững |

## 5.6 Chi phí và dọn dẹp

Ước tính khi chạy demo ở `ap-southeast-1`:

| Hạng mục | Chi phí ngày |
|---|---|
| EKS control plane | ~2,4 USD |
| 2 × t3.large | ~2,0 USD |
| ALB | ~0,6 USD |
| EBS gp3 (~60 GB) | ~0,2 USD |
| **Tổng** | **~5–7 USD/ngày** |

**Xoá sạch sau khi chấm xong:**

```bash
kubectl delete namespace voltgo voltgo-observability   # xoá ALB trước
eksctl delete cluster -f k8s/aws/eksctl-cluster.yaml --wait
```

Xoá namespace trước là bắt buộc: nếu xoá cluster khi Ingress còn tồn tại, ALB sẽ bị bỏ
lại thành tài nguyên mồ côi và vẫn tính tiền.

## 5.7 Xử lý sự cố thường gặp

| Triệu chứng | Nguyên nhân gốc | Cách xử lý |
|---|---|---|
| Ingress không có `ADDRESS` | Chưa cài AWS Load Balancer Controller hoặc thiếu IRSA | `kubectl -n kube-system logs deploy/aws-load-balancer-controller` |
| Pod `Pending`, event `FailedScheduling` | Node hết CPU/RAM | `eksctl scale nodegroup --nodes 4` |
| PVC treo ở `Pending` | Thiếu EBS CSI driver hoặc StorageClass | `kubectl get sc` — `gp3` phải là default |
| `ImagePullBackOff` | ECR chưa được cấp quyền cho node role | Kiểm tra policy `AmazonEC2ContainerRegistryReadOnly` |
| 401 ở mọi route | Public key trong `kong.yml` lệch với Keycloak | Realm dùng KeyProvider RSA tĩnh — kiểm tra ConfigMap đã nạp đúng file |
| MoMo sandbox không gọi được IPN | `MOMO_IPN_URL` trỏ vào địa chỉ nội bộ | Đổi sang hostname ALB công khai |
