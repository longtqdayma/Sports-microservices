const vnd = (n) => new Intl.NumberFormat('vi-VN').format(n) + 'đ';
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const shell = (title, body) => `<!doctype html>
<html lang="vi"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>
  :root { --momo:#a50064; --ink:#1a1a1a; --muted:#6b6b73; --line:#e8e8ee; }
  * { box-sizing:border-box }
  body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;
         background:#f4f4f7; color:var(--ink); display:flex; min-height:100vh; align-items:center; justify-content:center; padding:24px }
  .card { background:#fff; border-radius:20px; width:100%; max-width:400px; overflow:hidden;
          box-shadow:0 12px 40px rgba(20,20,40,.10) }
  .head { background:var(--momo); color:#fff; padding:22px 24px }
  .head h1 { margin:0; font-size:19px; letter-spacing:-.2px }
  .head p  { margin:4px 0 0; opacity:.85; font-size:12.5px }
  .body { padding:24px }
  .amt { font-size:34px; font-weight:700; letter-spacing:-1px; text-align:center; margin:4px 0 20px }
  .row { display:flex; justify-content:space-between; gap:16px; padding:9px 0; border-bottom:1px dashed var(--line); font-size:13.5px }
  .row:last-of-type { border-bottom:0 }
  .row span:first-child { color:var(--muted) }
  .row span:last-child { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; text-align:right; word-break:break-all }
  button { width:100%; padding:14px; border:0; border-radius:12px; font-size:15px; font-weight:600; cursor:pointer; margin-top:10px }
  .ok  { background:var(--momo); color:#fff }
  .no  { background:#fff; color:#c0392b; border:1px solid #f0d5d0 }
  .note { margin-top:18px; font-size:11.5px; color:var(--muted); text-align:center; line-height:1.6 }
  .badge { display:inline-block; padding:3px 9px; border-radius:99px; font-size:11px; font-weight:600 }
  .b-ok { background:#e6f7ec; color:#137a3d } .b-no { background:#fdecea; color:#c0392b }
</style></head><body><div class="card">${body}</div></body></html>`;

export function renderPayPage(tx) {
  return shell('MoMo — Xác nhận thanh toán', `
  <div class="head"><h1>Ví MoMo (Sandbox Mock)</h1><p>Xác nhận thanh toán cho VoltGo</p></div>
  <div class="body">
    <div class="amt">${vnd(tx.amount)}</div>
    <div class="row"><span>Nội dung</span><span>${esc(tx.orderInfo)}</span></div>
    <div class="row"><span>Mã đơn hàng</span><span>${esc(tx.orderId)}</span></div>
    <div class="row"><span>Request ID</span><span>${esc(tx.requestId)}</span></div>
    <div class="row"><span>Phương thức</span><span>${esc(tx.requestType)}</span></div>
    <form method="POST" action="/v2/gateway/pay/submit">
      <input type="hidden" name="orderId" value="${esc(tx.orderId)}">
      <button class="ok" type="submit" name="resultCode" value="0">Thanh toán ${vnd(tx.amount)}</button>
      <button class="no" type="submit" name="resultCode" value="1006">Huỷ giao dịch</button>
    </form>
    <p class="note">Đây là mock mô phỏng MoMo AIO v2.<br>
      Sau khi bấm, IPN có chữ ký HMAC-SHA256 sẽ được gửi tới<br><code>${esc(tx.ipnUrl)}</code></p>
  </div>`);
}

export function renderResultPage(tx, resultCode) {
  const ok = resultCode === 0;
  return shell(ok ? 'Thanh toán thành công' : 'Giao dịch bị huỷ', `
  <div class="head"><h1>${ok ? 'Thanh toán thành công' : 'Giao dịch không hoàn tất'}</h1>
    <p>MoMo đã gửi IPN về hệ thống VoltGo</p></div>
  <div class="body">
    <div class="amt">${vnd(tx.amount)}</div>
    <div class="row"><span>Trạng thái</span><span><span class="badge ${ok ? 'b-ok' : 'b-no'}">${ok ? 'SUCCESS' : 'FAILED'}</span></span></div>
    <div class="row"><span>resultCode</span><span>${resultCode}</span></div>
    <div class="row"><span>transId</span><span>${tx.transId}</span></div>
    <div class="row"><span>Mã đơn hàng</span><span>${esc(tx.orderId)}</span></div>
    <p class="note">Quay lại ứng dụng VoltGo để xem trạng thái booking.<br>
      <a href="${esc(tx.redirectUrl)}">Tiếp tục &rarr;</a></p>
  </div>`);
}
