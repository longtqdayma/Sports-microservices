#!/usr/bin/env bash
# =============================================================================
# Build 5 image và push lên Amazon ECR.
# Dùng: AWS_REGION=ap-southeast-1 IMAGE_TAG=v1.0.0 ./scripts/build-and-push-ecr.sh
# =============================================================================
set -euo pipefail

AWS_REGION="${AWS_REGION:-ap-southeast-1}"
IMAGE_TAG="${IMAGE_TAG:-$(git rev-parse --short HEAD 2>/dev/null || date +%Y%m%d%H%M)}"
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
REGISTRY="${ACCOUNT_ID}.dkr.ecr.${AWS_REGION}.amazonaws.com"
SERVICES=(station-service booking-service payment-service notification-service momo-mock-service)
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

echo ">> Đăng nhập ECR ${REGISTRY}"
aws ecr get-login-password --region "$AWS_REGION" | docker login --username AWS --password-stdin "$REGISTRY"

for svc in "${SERVICES[@]}"; do
  repo="voltgo/${svc}"
  aws ecr describe-repositories --repository-names "$repo" --region "$AWS_REGION" >/dev/null 2>&1 \
    || aws ecr create-repository --repository-name "$repo" --region "$AWS_REGION" \
         --image-scanning-configuration scanOnPush=true \
         --encryption-configuration encryptionType=AES256 >/dev/null

  echo ">> Build ${svc}:${IMAGE_TAG}"
  docker build \
    --platform linux/amd64 \
    --build-arg SERVICE="$svc" \
    -f "${ROOT}/infra/Dockerfile" \
    -t "${REGISTRY}/${repo}:${IMAGE_TAG}" \
    -t "${REGISTRY}/${repo}:latest" \
    "$ROOT"
  docker push "${REGISTRY}/${repo}:${IMAGE_TAG}"
  docker push "${REGISTRY}/${repo}:latest"
done

echo ""
echo "Hoàn tất. Xuất biến để deploy:"
echo "  export ECR_REGISTRY=${REGISTRY}"
echo "  export IMAGE_TAG=${IMAGE_TAG}"
