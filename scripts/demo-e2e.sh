#!/usr/bin/env bash
# =============================================================================
# Kịch bản end-to-end: đăng nhập -> tìm trạm -> đặt chỗ -> thanh toán MoMo
# -> IPN -> saga xác nhận -> thông báo. Kèm 2 kịch bản lỗi (huỷ, IPN thất lạc).
# =============================================================================
set -uo pipefail

GW="${GATEWAY_URL:-http://localhost:8000}"
KC="${KEYCLOAK_URL:-http://localhost:8080}"
MOMO="${MOMO_MOCK_URL:-http://localhost:3004}"
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

B=$'\e[1m'; G=$'\e[32m'; Y=$'\e[33m'; R=$'\e[31m'; N=$'\e[0m'
step() { echo; echo "${B}▸ $*${N}"; }
ok()   { echo "  ${G}✓${N} $*"; }
warn() { echo "  ${Y}!${N} $*"; }
fail() { echo "  ${R}✗${N} $*"; }
jqq()  { python3 -c "import sys,json;d=json.load(sys.stdin);
import functools
p='$1'.split('.')
for k in p:
    d = d[int(k)] if k.isdigit() else d.get(k) if isinstance(d,dict) else None
    if d is None: break
print(d if d is not None else '')"; }

step "0. Kiểm tra hạ tầng"
for u in "$GW" "$KC/realms/voltgo" "$MOMO/healthz"; do
  code=$(curl -s -o /dev/null -w '%{http_code}' "$u" || echo 000)
  [[ "$code" =~ ^(200|404) ]] && ok "$u ($code)" || { fail "$u không phản hồi ($code)"; exit 1; }
done

step "1. Đăng nhập Keycloak (driver01)"
TOKEN=$(bash "$DIR/get-token.sh" driver01 'Passw0rd!')
[[ -n "$TOKEN" ]] && ok "Nhận JWT RS256 (${#TOKEN} ký tự)" || { fail "Không lấy được token"; exit 1; }
AUTH=(-H "Authorization: Bearer $TOKEN")

step "2. Gọi API không token -> Kong phải chặn 401"
code=$(curl -s -o /dev/null -w '%{http_code}' "$GW/api/v1/stations")
[[ "$code" == "401" ]] && ok "Kong trả 401 như mong đợi" || warn "Nhận $code (mong đợi 401)"

step "3. Tìm trạm sạc quanh Hà Đông (station-service qua Kong)"
STATIONS=$(curl -sS "${AUTH[@]}" "$GW/api/v1/stations?lat=20.97&lng=105.75&radiusKm=25")
echo "$STATIONS" | python3 -m json.tool | head -25
CONNECTOR=$(echo "$STATIONS" | jqq 'items.0.id')
CONNECTOR_ID=$(curl -sS "${AUTH[@]}" "$GW/api/v1/stations/$CONNECTOR" | python3 -c "
import sys,json; d=json.load(sys.stdin)
print(next(c['id'] for c in d['connectors'] if c['status']=='AVAILABLE'))")
ok "Chọn trụ: $CONNECTOR_ID tại trạm $CONNECTOR"

step "4. Tạo booking (Saga T1 reserve -> T2 booking -> T3 initiate payment)"
BOOKING=$(curl -sS -X POST "${AUTH[@]}" -H 'Content-Type: application/json' \
  -H "Idempotency-Key: demo-$(date +%s)" \
  -d "{\"stationId\":\"$CONNECTOR\",\"connectorId\":\"$CONNECTOR_ID\",\"estimatedKwh\":18.5}" \
  "$GW/api/v1/bookings")
echo "$BOOKING" | python3 -m json.tool
BOOKING_ID=$(echo "$BOOKING" | jqq 'booking.id')
PAYMENT_ID=$(echo "$BOOKING" | jqq 'payment.id')
PAY_URL=$(echo "$BOOKING" | jqq 'checkout.payUrl')
[[ -n "$BOOKING_ID" ]] && ok "Booking $BOOKING_ID - payment $PAYMENT_ID" || { fail "Tạo booking thất bại"; exit 1; }
ok "payUrl (mở trên trình duyệt để trả tiền thủ công): $PAY_URL"

step "5. Người dùng bấm 'Thanh toán' trên MoMo (mock tự gửi IPN có chữ ký HMAC)"
ORDER_ID=$(curl -sS "${AUTH[@]}" "$GW/api/v1/payments/$PAYMENT_ID" | jqq 'orderId')
curl -sS -X POST "$MOMO/mock/settle" -H 'Content-Type: application/json' \
  -d "{\"orderId\":\"$ORDER_ID\",\"resultCode\":0}" | python3 -m json.tool
ok "MoMo đã settle orderId=$ORDER_ID"

step "6. Chờ IPN -> Kafka -> Saga xác nhận booking"
for i in $(seq 1 20); do
  sleep 1
  ST=$(curl -sS "${AUTH[@]}" "$GW/api/v1/bookings/$BOOKING_ID" | jqq 'status')
  printf "\r  trạng thái booking: %-18s (%ds)" "$ST" "$i"
  [[ "$ST" == "CONFIRMED" ]] && break
done
echo
[[ "$ST" == "CONFIRMED" ]] && ok "Booking CONFIRMED — saga hoàn tất" || fail "Booking vẫn ở $ST"

curl -sS "${AUTH[@]}" "$GW/api/v1/payments/$PAYMENT_ID" | python3 -m json.tool
curl -sS "${AUTH[@]}" "$GW/api/v1/notifications?limit=5" | python3 -m json.tool

step "7. Kịch bản lỗi A — người dùng huỷ trên MoMo (compensation: release trụ)"
B2=$(curl -sS -X POST "${AUTH[@]}" -H 'Content-Type: application/json' \
  -d "{\"connectorId\":\"$CONNECTOR_ID\",\"estimatedKwh\":5}" "$GW/api/v1/bookings")
BID2=$(echo "$B2" | jqq 'booking.id'); PID2=$(echo "$B2" | jqq 'payment.id')
if [[ -n "$BID2" ]]; then
  OID2=$(curl -sS "${AUTH[@]}" "$GW/api/v1/payments/$PID2" | jqq 'orderId')
  curl -sS -X POST "$MOMO/mock/settle" -H 'Content-Type: application/json' \
    -d "{\"orderId\":\"$OID2\",\"resultCode\":1006}" >/dev/null
  sleep 6
  ST2=$(curl -sS "${AUTH[@]}" "$GW/api/v1/bookings/$BID2" | jqq 'status')
  [[ "$ST2" == "CANCELLED" ]] && ok "Booking tự CANCELLED + trụ được trả về AVAILABLE" || warn "Trạng thái: $ST2"
else
  warn "Trụ đang OCCUPIED nên không đặt được (đúng nghiệp vụ) — bỏ qua kịch bản A"
fi

step "8. Kịch bản lỗi B — IPN thất lạc, reconciliation job phải tự phát hiện"
curl -sS -X POST "$MOMO/mock/chaos" -H 'Content-Type: application/json' -d '{"dropIpn":true}' >/dev/null
ok "Đã bật chaos: MoMo KHÔNG gửi IPN nữa"
C3=$(curl -sS "${AUTH[@]}" "$GW/api/v1/stations/st_sg_landmark" | python3 -c "
import sys,json;d=json.load(sys.stdin)
print(next((c['id'] for c in d['connectors'] if c['status']=='AVAILABLE'),''))")
if [[ -n "$C3" ]]; then
  B3=$(curl -sS -X POST "${AUTH[@]}" -H 'Content-Type: application/json' \
    -d "{\"connectorId\":\"$C3\",\"estimatedKwh\":10}" "$GW/api/v1/bookings")
  PID3=$(echo "$B3" | jqq 'payment.id'); BID3=$(echo "$B3" | jqq 'booking.id')
  OID3=$(curl -sS "${AUTH[@]}" "$GW/api/v1/payments/$PID3" | jqq 'orderId')
  curl -sS -X POST "$MOMO/mock/settle" -H 'Content-Type: application/json' \
    -d "{\"orderId\":\"$OID3\",\"resultCode\":0}" >/dev/null
  warn "MoMo đã thu tiền nhưng IPN bị mất — hệ thống phải tự đối soát trong ~2 phút"
  echo "     Theo dõi:  docker compose -f infra/docker-compose.yml logs -f payment-service | grep reconcile"
  echo "     Booking cần theo dõi: $BID3"
fi
curl -sS -X POST "$MOMO/mock/chaos" -H 'Content-Type: application/json' -d '{"dropIpn":false}' >/dev/null

step "Hoàn tất"
cat <<TXT
  Grafana    http://localhost:3000  (admin/admin)  → dashboard "VoltGo — Platform Overview"
  Prometheus http://localhost:9090
  Kibana     http://localhost:5601  → index pattern voltgo-*
  Kafka UI   http://localhost:8090
  Keycloak   http://localhost:8080  (admin/admin)
  MoMo mock  http://localhost:3004/mock/transactions
TXT
