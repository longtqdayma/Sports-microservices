# ADR-001: Chọn Saga Orchestration thay vì Choreography

**Trạng thái:** Đã chấp nhận · **Ngày:** 2026-07 · **Phạm vi:** booking-service

## Bối cảnh

Luồng "Book & Pay" đi qua ba bounded context (station, booking, payment) và một đối tác
bên ngoài. Không thể dùng transaction hai pha (2PC): MoMo không tham gia được, và 2PC
khoá tài nguyên xuyên service — không chấp nhận được ở quy mô này.

Còn lại hai lựa chọn hiện thực Saga:

**Choreography** — mỗi service lắng nghe event và tự quyết định hành động tiếp theo.
**Orchestration** — một service điều phối tường minh từng bước và từng hành động bù trừ.

## Quyết định

Dùng **Orchestration**, đặt orchestrator trong `booking-service`
(`BookingSaga` — `services/booking-service/src/booking-saga.js`).

## Lý do

1. **Luồng có tiền thật cần trạng thái tường minh.** Với choreography, câu hỏi "booking
   này đang ở bước nào" chỉ trả lời được bằng cách ghép log của nhiều service. Với
   orchestration, `bookings.saga_state` là câu trả lời trực tiếp — thiết yếu khi đối
   soát tài chính hoặc xử lý khiếu nại.

2. **Thứ tự bù trừ quan trọng.** Bù trừ phải chạy ngược lại thứ tự thực hiện: huỷ
   booking rồi mới trả trụ. Choreography không bảo đảm thứ tự này; orchestration thì
   thứ tự nằm ngay trong mã nguồn, đọc được từ trên xuống.

3. **Tránh ghép nối ngầm.** Trong choreography, thay đổi ở một service có thể phá vỡ
   luồng mà không service nào "sở hữu" lỗi đó. Với orchestration, contract nằm ở một chỗ.

4. **Kiểm thử được.** Toàn bộ saga nằm trong một class nhận dependency qua constructor
   → viết test cho từng nhánh lỗi mà không cần dựng cả hệ thống.

## Hệ quả tiêu cực đã chấp nhận

- `booking-service` biết về station và payment → ghép nối cao hơn. **Giảm nhẹ** bằng
  cách cho nó chỉ biết *interface* (`StationClient`, `PaymentClient`), không biết chi tiết.
- Orchestrator là điểm nghẽn tiềm năng. **Giảm nhẹ** bằng stateless + HPA + trạng thái
  saga nằm trong DB, nên bất kỳ replica nào cũng tiếp tục được.
- Nhiều mã hơn choreography. Chấp nhận: sự tường minh đáng giá hơn số dòng code.

## Điều đã cân nhắc và bác bỏ

- **Framework saga chuyên dụng** (Temporal, Camunda): mạnh hơn nhiều, nhưng thêm một
  thành phần hạ tầng nặng cho phạm vi bài tập.
- **Choreography thuần**: đã bác bỏ vì lý do 1 và 2 ở trên.
