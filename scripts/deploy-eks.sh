#!/usr/bin/env bash
# =============================================================================
# Triển khai VoltGo lên EKS. Yêu cầu: ECR_REGISTRY, IMAGE_TAG đã export.
# =============================================================================
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
: "${ECR_REGISTRY:?Cần export ECR_REGISTRY (chạy build-and-push-ecr.sh trước)}"
: "${IMAGE_TAG:?Cần export IMAGE_TAG}"

echo ">> [1/6] Namespace, NetworkPolicy, Config, Secret"
kubectl apply -f "${ROOT}/k8s/00-namespace.yaml"
kubectl apply -f "${ROOT}/k8s/aws/gp3-storageclass.yaml"
kubectl apply -f "${ROOT}/k8s/01-config.yaml"

echo ">> [2/6] Nạp cấu hình từ file thật vào ConfigMap"
kubectl create configmap postgres-init \
  --from-file=01-init.sql="${ROOT}/infra/db/01-init.sql" \
  -n voltgo --dry-run=client -o yaml | kubectl apply -f -
kubectl create configmap keycloak-realm \
  --from-file=realm-voltgo.json="${ROOT}/infra/keycloak/realm-voltgo.json" \
  -n voltgo --dry-run=client -o yaml | kubectl apply -f -
kubectl create configmap kong-declarative \
  --from-file=kong.yml="${ROOT}/infra/kong/kong.yml" \
  -n voltgo --dry-run=client -o yaml | kubectl apply -f -
kubectl create configmap grafana-dashboards \
  --from-file="${ROOT}/infra/observability/grafana/dashboards/" \
  -n voltgo-observability --dry-run=client -o yaml | kubectl apply -f -

echo ">> [3/6] Platform: Postgres, Kafka, Keycloak"
kubectl apply -f "${ROOT}/k8s/10-platform.yaml"
kubectl -n voltgo rollout status statefulset/postgres --timeout=300s
kubectl -n voltgo rollout status statefulset/kafka    --timeout=300s

echo ">> [4/6] Application services (thay biến image)"
envsubst < "${ROOT}/k8s/20-services.yaml" | kubectl apply -f -
for d in station-service booking-service payment-service notification-service momo-mock; do
  kubectl -n voltgo rollout status deployment/$d --timeout=300s
done

echo ">> [5/6] Kong + ALB Ingress"
kubectl apply -f "${ROOT}/k8s/30-kong-ingress.yaml"

echo ">> [6/6] Observability"
kubectl apply -f "${ROOT}/k8s/40-observability.yaml"

echo ""
echo "Xong. Địa chỉ ALB:"
kubectl -n voltgo get ingress voltgo-ingress -o jsonpath='{.status.loadBalancer.ingress[0].hostname}{"\n"}'
