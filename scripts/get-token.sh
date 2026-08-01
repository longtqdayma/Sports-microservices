#!/usr/bin/env bash
# Lấy access token từ Keycloak (Resource Owner Password Grant - chỉ dùng cho demo/CI)
set -euo pipefail
KC="${KEYCLOAK_URL:-http://localhost:8080}"
USERNAME="${1:-driver01}"
PASSWORD="${2:-Passw0rd!}"

curl -sS -X POST "${KC}/realms/voltgo/protocol/openid-connect/token" \
  -H 'Content-Type: application/x-www-form-urlencoded' \
  -d "client_id=voltgo-mobile" \
  -d "grant_type=password" \
  -d "username=${USERNAME}" \
  -d "password=${PASSWORD}" | python3 -c 'import sys,json; print(json.load(sys.stdin)["access_token"])'
