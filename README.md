# Hệ thống tưới cây tự động: Arduino – ESP32 – MQTT (TLS, EMQX Cloud) – Backend – Frontend

```
arduino_uno/      Arduino Uno: DHT11 (nhiệt độ, độ ẩm KK), cảm biến độ ẩm đất, relay máy bơm (I2C slave 0x08)
esp32_s3_mqtt/    ESP32-S3: I2C <-> MQTT qua TLS, đổi WiFi từ web, phát AP cấu hình 192.168.4.1
backend/          Node.js: MQTT + HTTP (đăng nhập, phân quyền) + WebSocket + PostgreSQL (Supabase)
frontend/         Trang web: Dashboard / Setup / Analytics / Quản trị
web_mo_phong/    Trang mô phỏng luồng hoạt động, mở index.html bằng trình duyệt
```

## Đáp ứng yêu cầu của đề

| Mã | Yêu cầu | Làm ở đâu |
| --- | --- | --- |
| R1 | Đọc cảm biến mỗi 5 giây, bỏ giá trị lỗi | Arduino đọc 5 s, số lỗi gửi là 255; ESP32 đổi thành `null`; backend kiểm tra khoảng đo |
| R2 | Web cập nhật trong ~2 giây | WebSocket (Socket.IO) đẩy tin `device` |
| R3 | Online/offline | Last Will `status` retained + cảnh báo khi 30 giây không có số đo |
| R4 | Lệnh bơm có phản hồi, quá 5 giây báo lỗi | `pump/set` và `pump/state` có `cmdId`, bảng `pump_commands` |
| R5 | Lưu kèm thời gian, mã thiết bị | Bảng `readings` (`device_id`, `recorded_at`) |
| R6 | Thống kê thấp nhất/cao nhất/trung bình, biểu đồ | Tab Analytics, chọn khoảng thời gian tuỳ ý |
| R7 | Đổi WiFi từ web, lỗi thì quay về mạng cũ | Tab Quản trị, `wifi/set` và `wifi/result`, bảng `wifi_requests` |
| R8 | Không vào được mạng thì phát AP | ESP32 phát `TuoiCay-esp01` sau 60 s, trang 192.168.4.1 |
| R9 | Tự nối lại WiFi, broker | ESP32 thử WiFi mỗi 10 s, broker mỗi 3 s; backend 3 s |
| R10 | Đăng nhập, phân quyền; MQTT TLS + tài khoản | Bảng `users`, vai trò `admin`/`user`; EMQX Cloud cổng 8883 |

## Topic MQTT (`<gốc>` = `tuoicay-hoang/<mã thiết bị>`)

| Topic | Chiều | Nội dung | Retained |
| --- | --- | --- | --- |
| `<gốc>/sensor` | ESP → Backend | `{"temp":28.5,"hum":70,"soil":45,"pump":0,"ssid":"Lab1"}` | Không |
| `<gốc>/pump/set` | Backend → ESP | `{"cmdId":"p1a2b3c4","state":1}` | Không |
| `<gốc>/pump/state` | ESP → Backend | `{"cmdId":"p1a2b3c4","state":1}` | Không |
| `<gốc>/wifi/set` | Backend → ESP | `{"cmdId":"w1","ssid":"...","pass":"..."}` | Không, vì có mật khẩu |
| `<gốc>/wifi/result` | ESP → Backend | `{"cmdId":"w1","ok":true,"ssid":"...","reason":""}` | Không |
| `<gốc>/status` | ESP hoặc broker → Backend | `online` / `offline` | Có |

## Cài đặt

### 1. EMQX Cloud Serverless (broker có TLS và tài khoản, miễn phí)
1. Đăng ký https://www.emqx.com, vào EMQX Cloud, tạo project, chọn **EMQX Broker → New → Serverless**,
   region Asia–Pacific, **Spend Limit = 0** (chỉ dùng hạn mức miễn phí, không bao giờ bị tính tiền).
2. **Access Control → Authentication**: tạo 2 tài khoản `esp01` (cho ESP32) và `backend`.
3. Trang **Deployment Overview** có địa chỉ broker (`p5033cc0.ala.asia-southeast1.emqxsl.com`), cổng TLS 8883.
   Chứng chỉ gốc của broker (DigiCert Global Root G2) đã có sẵn trong `esp32_s3_mqtt/ca_cert.h`.

### 2. Supabase (PostgreSQL)
1. Tạo project ở https://supabase.com.
2. Nút **Connect** → chọn **Session pooler** → chép chuỗi kết nối `postgresql://...` làm `DATABASE_URL`.
3. Không cần tạo bảng: backend tự tạo 5 bảng lúc khởi động.

### 3. Backend trên Render — biến môi trường
| Biến | Ví dụ | Ý nghĩa |
| --- | --- | --- |
| `MQTT_URL` | `mqtts://p5033cc0.ala.asia-southeast1.emqxsl.com:8883` | `mqtts` = MQTT qua TLS |
| `MQTT_USER`, `MQTT_PASS` | `backend` / ... | Tài khoản EMQX của backend |
| `DATABASE_URL` | `postgresql://...` | Supabase, bắt buộc phải có |
| `ADMIN_USER`, `ADMIN_PASS` | `admin` / ... | Tài khoản quản trị tạo lần đầu (mặc định admin / admin123) |
| `TOPIC_PREFIX` | `tuoicay-hoang` | Giống `TOPIC_PREFIX` trong ESP32 |
| `CORS_ORIGIN` | `https://iot-mqtt-frontend.vercel.app` | Địa chỉ trang Vercel |

Chạy trên máy: đặt biến `DATABASE_URL`, `MQTT_USER`, `MQTT_PASS`, rồi `cd backend && npm install && npm start`, mở http://localhost:3000.

### 4. ESP32
1. Cài thư viện: PubSubClient, **ArduinoJson (bản 7)**, LiquidCrystal I2C.
2. Chép `secrets.example.h` thành `secrets.h`, điền WiFi và mật khẩu tài khoản `esp01` trên EMQX.
3. Nạp code. Sau đó vào web, tab **Quản trị**, khai báo thiết bị mã `esp01`.

### 5. Arduino Uno
Nạp `arduino_uno.ino`. Khung I2C là **5 byte** `[nhiệt độ phần nguyên, phần lẻ, độ ẩm không khí, độ ẩm đất, bơm]`,
số 255 là cảm biến lỗi; lệnh bơm là **1 byte** (1 = bật, 0 = tắt). Khác bản cũ, nên phải nạp lại **cả** Arduino và ESP32.

## Phân quyền
| Việc | Người dùng | Quản trị viên |
| --- | :---: | :---: |
| Xem số đo, thống kê; bật/tắt bơm; cấu hình tưới tự động | ✓ | ✓ |
| Khai báo/xoá thiết bị, đổi WiFi từ xa, quản lý tài khoản | | ✓ |
