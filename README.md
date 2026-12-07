# Pomodoro Len Len

Trang web Pomodoro, kèm tài khoản (tên đăng nhập + mật khẩu, không cần email) để đồng bộ thống kê giữa các thiết bị.
Chạy trên Cloudflare Workers, dữ liệu lưu trong Cloudflare D1. Gói miễn phí của Cloudflare là đủ dùng.

## Cấu trúc

- `public/`: trang web (index.html, phông chữ, âm thanh)
- `src/worker.js`: API đăng ký, đăng nhập, đăng xuất, đổi mật khẩu, xoá tài khoản, đồng bộ
- `wrangler.jsonc`: cấu hình Worker và cơ sở dữ liệu D1

## Đưa lên mạng qua GitHub (Workers Builds)

1. Cloudflare Dashboard → **Workers & Pages** → **Create** → **Import a repository**.
2. Chọn repo này, giữ nguyên các thiết lập mặc định (deploy command `npx wrangler deploy`) → **Deploy**.
3. Lần triển khai đầu, Cloudflare tự tạo cơ sở dữ liệu D1 tên `pomodoro-len-len`; Worker tự tạo bảng khi có người dùng đầu tiên.
   Không cần chạy lệnh nào.
4. Mở địa chỉ `https://pomodoro-len-len.<tên-của-bạn>.workers.dev`. Nút **Đăng nhập** ở góc trên bên phải.

Từ đó, mỗi lần có commit mới lên nhánh chính, Cloudflare tự triển khai lại.
Tên miền riêng: Workers & Pages → pomodoro-len-len → Settings → Domains & Routes.

## Chạy thử trên máy (không bắt buộc)

```bash
npm install
```

```bash
npm run dev
```

Mở http://localhost:8787

## Bảo mật và giới hạn

- Mật khẩu được băm ngay trong trình duyệt bằng PBKDF2-SHA256 (200.000 vòng), rồi máy chủ băm thêm một lớp với salt ngẫu nhiên
  riêng từng tài khoản. Mật khẩu gốc không bao giờ rời khỏi trình duyệt. Phần băm nặng chạy ở trình duyệt để không vượt
  giới hạn ~10 ms CPU mỗi lượt gọi của gói Free.
- Đăng nhập sai 10 lần liên tiếp thì tài khoản bị khoá 15 phút. Phiên đăng nhập có hạn 30 ngày.
- Đổi mật khẩu sẽ đăng xuất các thiết bị khác.
- Không có email nên **không có chức năng quên mật khẩu**. Để đặt lại cho ai đó: Cloudflare Dashboard → Storage & Databases → D1 →
  `pomodoro-len-len` → Console, chạy `DELETE FROM users WHERE username='tên';`
  Thống kê (bảng `data`) vẫn giữ: đăng ký lại cùng tên sẽ nhận lại dữ liệu cũ.
- Ai có link cũng đăng ký được. Nếu công khai rộng, nên bật Cloudflare Rate Limiting hoặc Turnstile cho `/api/register`.

## Cách đồng bộ hoạt động

- Các phiên tập trung từ mọi thiết bị được gộp lại, không trùng lặp.
- Cài đặt và công thức âm thanh: lần thay đổi mới nhất được giữ.
- "Xoá toàn bộ thống kê" khi đang đăng nhập sẽ xoá trên mọi thiết bị.
- Đồng bộ tự động sau mỗi phiên, khi đổi cài đặt, khi quay lại tab và mỗi 5 phút.

## Bảng xếp hạng

- Xếp hạng theo số phút tập trung: hôm nay, tuần này (từ thứ Hai), tháng này, toàn bộ. Ngày tính theo giờ Việt Nam (UTC+7),
  đổi được ở hằng số `TZ_MIN` trong `src/worker.js`.
- Chỉ người đã đăng nhập mới xem được. Mỗi người có thể tắt "Hiện tôi trên bảng" để ẩn tên mình.
- Số liệu cập nhật mỗi khi người đó đồng bộ (sau mỗi phiên, tối đa vài phút), kết quả lưu tạm 1 phút để tiết kiệm hạn mức D1.
- Dữ liệu do trình duyệt gửi lên nên dựa trên tin tưởng: máy chủ chỉ chặn các trường hợp vô lý
  (quá 24 giờ mỗi ngày, phiên ở tương lai).

Âm thanh: bản thu từ dự án mã nguồn mở Moodist (CC0 / Pixabay Content License), xem `public/sounds/CREDITS.txt`.
