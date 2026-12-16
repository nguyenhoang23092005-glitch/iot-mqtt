// Địa chỉ backend.
// - Trang mở từ Vercel (*.vercel.app): gọi backend trên Render (điền link Render của bạn, không có / ở cuối).
// - Mở từ chỗ khác (localhost:3000, IP laptop, link Render): "" = gọi chính nơi đang phục vụ trang.
window.BACKEND_URL = location.hostname.endsWith("vercel.app")
  ? "https://iot-backend-6ksl.onrender.com"
  : "";
