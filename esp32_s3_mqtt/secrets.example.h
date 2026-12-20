// secrets.example.h - MẪU. Chép file này thành "secrets.h" rồi điền thông tin thật.
// secrets.h đã nằm trong .gitignore nên mật khẩu không bị đưa lên GitHub.

// WiFi dùng cho LẦN ĐẦU nạp code. Sau đó ESP32 nhớ mạng trong bộ nhớ trong (Preferences),
// đổi mạng bằng web (tab Quản trị) hoặc qua trang 192.168.4.1 mà không phải nạp lại code.
#define WIFI_SSID   "Ten_WiFi_2.4GHz"
#define WIFI_PASS   "mat_khau_wifi"

// Broker HiveMQ Cloud (gói Serverless miễn phí): lấy địa chỉ ở trang Overview của cluster,
// tạo tài khoản ở mục Access Management (tài khoản RIÊNG cho ESP32, khác tài khoản của backend).
#define MQTT_HOST   "xxxxxxxxxxxxxxxx.s1.eu.hivemq.cloud"
#define MQTT_USER   "esp01"
#define MQTT_PASS   "mat_khau_mqtt_cua_esp"

// Mật khẩu của mạng WiFi cấu hình do ESP32 tự phát (ít nhất 8 ký tự)
#define AP_PASS     "tuoicay123"
