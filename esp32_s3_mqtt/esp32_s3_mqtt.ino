/*
   ESP32-S3 - HỆ THỐNG TƯỚI CÂY

   Nhiệm vụ của ESP32: làm cầu nối giữa Arduino (dây I2C) và Internet (WiFi, MQTT)
     1. Mỗi 1 giây hỏi Arduino lấy số đo, hiện lên màn hình LCD
     2. Mỗi 5 giây gửi số đo lên MQTT broker (EMQX Cloud)
     3. Nhận lệnh bật/tắt bơm từ broker, chuyển xuống Arduino, rồi gửi phản hồi
     4. Mất WiFi hoặc mất broker thì tự nối lại
     5. Đổi WiFi: từ web, hoặc tại chỗ qua trang http://192.168.4.1

   Đấu nối:
     Arduino:  SDA = GPIO5 (sang A4), SCL = GPIO6 (sang A5), qua module chuyển mức 3,3V - 5V
     LCD I2C:  SDA = GPIO8, SCL = GPIO9, địa chỉ 0x27

   Thư viện cần cài: PubSubClient, ArduinoJson (bản 7), LiquidCrystal I2C
*/
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <WebServer.h>
#include <Preferences.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <Wire.h>
#include <LiquidCrystal_I2C.h>

#include "secrets.h"     // tên và mật khẩu WiFi, địa chỉ và tài khoản broker
#include "ca_cert.h"     // chứng chỉ để kiểm tra đúng broker thật (TLS)

// ---------- Topic MQTT: tiền tố / mã thiết bị / loại tin ----------
// Tiền tố "tuoicay-hoang" phải giống TOPIC_PREFIX của backend.
// Mã "esp01" phải giống mã thiết bị khai báo trên web (tab Quản trị).
const char MA_THIET_BI[]      = "esp01";
const char TOPIC_SENSOR[]     = "tuoicay-hoang/esp01/sensor";        // gửi số đo
const char TOPIC_PUMP_SET[]   = "tuoicay-hoang/esp01/pump/set";      // nhận lệnh bơm
const char TOPIC_PUMP_STATE[] = "tuoicay-hoang/esp01/pump/state";    // gửi phản hồi bơm
const char TOPIC_WIFI_SET[]   = "tuoicay-hoang/esp01/wifi/set";      // nhận lệnh đổi WiFi
const char TOPIC_WIFI_RESULT[] = "tuoicay-hoang/esp01/wifi/result";  // gửi kết quả đổi WiFi
const char TOPIC_STATUS[]     = "tuoicay-hoang/esp01/status";        // báo online / offline

const char TEN_AP[] = "TuoiCay-esp01";      // tên mạng WiFi do ESP32 phát khi cần cấu hình

// ---------- Chân kết nối ----------
const int LCD_SDA = 8;
const int LCD_SCL = 9;
const int ARD_SDA = 5;
const int ARD_SCL = 6;
const int DIA_CHI_ARDUINO = 0x08;
const int LOI = 255;                       // Arduino gửi 255 nghĩa là cảm biến lỗi

// ---------- Các khoảng thời gian (mili giây) ----------
const unsigned long CHU_KY_DOC      = 1000;     // hỏi Arduino mỗi 1 giây
const unsigned long CHU_KY_GUI      = 5000;     // gửi số đo mỗi 5 giây
const unsigned long CHU_KY_LCD      = 60000;    // khởi động lại LCD mỗi 60 giây, phòng khi bị nhiễu
const unsigned long THU_LAI_MQTT    = 3000;     // mất broker: 3 giây thử lại
const unsigned long THU_LAI_WIFI    = 10000;    // mất WiFi: 10 giây thử lại
const unsigned long MAT_WIFI_TOI_DA = 60000;    // mất WiFi 60 giây thì phát mạng cấu hình
const unsigned long AP_TOI_DA       = 300000;   // phát 5 phút không ai cấu hình thì thử lại mạng cũ
const unsigned long BOM_TOI_DA      = 65000;    // sau 65 giây chắc chắn Arduino đã tự tắt bơm

// ---------- Các đối tượng của thư viện ----------
WiFiClientSecure ketNoi;                   // kết nối Internet có mã hoá TLS
PubSubClient mqtt(ketNoi);                 // MQTT chạy trên kết nối đó
WebServer web(80);                         // trang cấu hình WiFi 192.168.4.1
Preferences boNho;                         // bộ nhớ trong, mất điện không mất dữ liệu
LiquidCrystal_I2C lcd(0x27, 16, 2);        // đổi thành 0x3F nếu LCD không lên chữ

// ---------- Số đo nhận từ Arduino ----------
double nhietDo = 0;
int doAmKK = 0;
int doAmDat = 0;
bool dhtTot = false;                       // DHT11 có đo được không
bool datTot = false;                       // cảm biến đất có đo được không
bool arduinoTot = false;                   // có nói chuyện được với Arduino không
int soLanLoiI2C = 0;                       // số lần hỏi Arduino bị lỗi liên tiếp

// ---------- Máy bơm ----------
int trangThaiBom = 0;                      // 0 = tắt, 1 = chạy
bool choTatBom = false;                    // có lệnh tắt nhưng chưa gửi được tới Arduino
bool vuaBom = false;                       // vòng lặp trước bơm còn chạy
unsigned long lucBatBom = 0;
unsigned long lucGuiLenh = 0;

// ---------- WiFi ----------
String tenWifi;                            // mạng đang dùng
String matKhauWifi;
bool dangPhatAP = false;                   // đang phát mạng cấu hình
bool daLuuWifi = false;                    // người dùng vừa lưu mạng mới trên trang 192.168.4.1
bool dangMatWifi = false;
unsigned long lucMatWifi = 0;
unsigned long lucPhatAP = 0;

// Lệnh đổi WiFi nhận từ web
bool coLenhWifi = false;
String maLenhWifi;
String tenWifiMoi;
String matKhauWifiMoi;

// Kết quả đổi WiFi, chờ nối lại broker rồi gửi lên web
bool coKetQuaWifi = false;
bool doiWifiThanhCong = false;
String lyDoWifi;

// ---------- Thời điểm làm việc gần nhất ----------
unsigned long lanDocCuoi = 0;
unsigned long lanGuiCuoi = 0;
unsigned long lanLcdCuoi = 0;
unsigned long lanThuMqtt = 0;
unsigned long lanThuWifi = 0;

// ==================== KHỞI ĐỘNG (chạy 1 lần) ====================
void setup() {
  Serial.begin(115200);

  // ESP32-S3 có 2 bộ I2C: Wire cho LCD, Wire1 cho Arduino
  Wire.begin(LCD_SDA, LCD_SCL, 100000);
  Wire1.begin(ARD_SDA, ARD_SCL, 50000);
  Wire1.setTimeOut(100);

  lcd.init();
  lcd.backlight();
  inDong(0, "Dang noi WiFi...");

  // Lấy tên WiFi đã lưu. Chưa lưu lần nào thì dùng WiFi trong secrets.h
  boNho.begin("wifi", false);
  tenWifi = boNho.getString("ssid", WIFI_SSID);
  matKhauWifi = boNho.getString("pass", WIFI_PASS);

  WiFi.persistent(false);                  // chương trình tự lưu mạng bằng Preferences
  WiFi.setAutoReconnect(false);            // chương trình tự nối lại trong hàm giuKetNoiWifi()
  noiWifi();

  ketNoi.setCACert(ROOT_CA);               // chỉ tin broker có chứng chỉ hợp lệ
  mqtt.setServer(MQTT_HOST, 8883);         // cổng 8883 là MQTT có mã hoá TLS
  mqtt.setKeepAlive(15);                   // im lặng khoảng 22 giây thì broker coi là mất kết nối
  mqtt.setBufferSize(512);                 // độ dài bản tin tối đa
  mqtt.setCallback(nhanTinMqtt);           // có tin tới thì tự chạy hàm nhanTinMqtt

  web.on("/", trangCauHinh);               // mở 192.168.4.1        -> chạy trangCauHinh
  web.on("/save", luuCauHinh);             // bấm "Lưu và kết nối"  -> chạy luuCauHinh
}

// ==================== VÒNG LẶP (chạy mãi) ====================
void loop() {
  // 1. Giữ kết nối mạng
  if (dangPhatAP) {
    xuLyMangCauHinh();
  } else {
    giuKetNoiWifi();
    giuKetNoiMqtt();
  }

  // 2. Đổi WiFi theo lệnh từ web
  if (coLenhWifi) {
    doiWifi();
  }
  if (coKetQuaWifi && mqtt.connected()) {
    guiKetQuaWifi();
  }

  // 3. Lần trước chưa tắt được bơm thì gửi lại lệnh tắt
  if (choTatBom) {
    guiLaiLenhTat();
  }

  // 4. Bơm đang chạy gây nhiễu dây I2C -> không đọc Arduino, không ghi LCD
  if (bomDangChay()) {
    vuaBom = true;
    return;
  }
  if (vuaBom) {                            // bơm vừa tắt xong
    vuaBom = false;
    khoiPhucSauKhiBom();
  }

  // 5. Các việc làm theo chu kỳ
  if (millis() - lanDocCuoi >= CHU_KY_DOC) {
    lanDocCuoi = millis();
    docArduino();
    hienLCD();
  }
  if (millis() - lanGuiCuoi >= CHU_KY_GUI) {
    lanGuiCuoi = millis();
    guiSoDo();
  }
  if (millis() - lanLcdCuoi >= CHU_KY_LCD) {
    khoiDongLaiLCD();
    hienLCD();
  }
}

// ==================== I2C: NÓI CHUYỆN VỚI ARDUINO ====================

// Hỏi Arduino lấy 5 byte số đo
void docArduino() {
  int soByte = Wire1.requestFrom(DIA_CHI_ARDUINO, 5);

  if (soByte != 5) {                       // Arduino không trả lời
    soLanLoiI2C++;
    if (soLanLoiI2C >= 3) {                // lỗi 3 lần liền mới coi là mất kết nối
      Serial.println("Mat ket noi I2C voi Arduino");
      arduinoTot = false;
      goTreoBusArduino();
    }
    return;
  }
  soLanLoiI2C = 0;
  arduinoTot = true;

  // Đọc lần lượt, đúng thứ tự Arduino đã xếp
  int phanNguyen = Wire1.read();
  int phanLe     = Wire1.read();
  int doAm       = Wire1.read();
  int dat        = Wire1.read();
  int bom        = Wire1.read();

  dhtTot = (phanNguyen != LOI);
  if (dhtTot) {
    nhietDo = phanNguyen + phanLe / 10.0;  // 27 và 5 -> 27,5
    doAmKK = doAm;
  }

  datTot = (dat != LOI);
  if (datTot) {
    doAmDat = dat;
  }

  // Bơm thật khác với điều ESP32 đang nhớ (ví dụ Arduino tự tắt sau 60 giây) -> báo lên web.
  // Bỏ qua 1,5 giây sau khi gửi lệnh, vì Arduino có thể chưa kịp đổi relay.
  if (bom != trangThaiBom && millis() - lucGuiLenh >= 1500) {
    trangThaiBom = bom;
    guiTrangThaiBom("");                   // mã lệnh rỗng = không do lệnh nào
  }
}

// Gửi 1 byte lệnh xuống Arduino (1 = bật, 0 = tắt). Trả về true nếu Arduino đã nhận.
bool guiLenhI2C(int lenh) {
  Wire1.beginTransmission(DIA_CHI_ARDUINO);
  Wire1.write(lenh);
  int ketQua = Wire1.endTransmission();    // 0 = Arduino đã trả lời "đã nhận"
  return ketQua == 0;
}

// Khi dây I2C bị nhiễu, một thiết bị có thể giữ dây SDA mãi ở mức thấp làm cả dây bị treo.
// Cách gỡ: bật tắt chân SCL 9 lần để thiết bị đó nhả dây ra.
void gatChanSCL(int chanSDA, int chanSCL) {
  pinMode(chanSDA, INPUT_PULLUP);
  pinMode(chanSCL, OUTPUT_OPEN_DRAIN);
  for (int i = 0; i < 9; i++) {
    digitalWrite(chanSCL, LOW);
    delayMicroseconds(10);
    digitalWrite(chanSCL, HIGH);
    delayMicroseconds(10);
  }
  pinMode(chanSDA, OUTPUT_OPEN_DRAIN);     // SDA từ thấp lên cao = tín hiệu "kết thúc" của I2C
  digitalWrite(chanSDA, LOW);
  delayMicroseconds(10);
  digitalWrite(chanSDA, HIGH);
  delayMicroseconds(10);
}

void goTreoBusArduino() {
  Wire1.end();
  gatChanSCL(ARD_SDA, ARD_SCL);
  Wire1.begin(ARD_SDA, ARD_SCL, 50000);
  Wire1.setTimeOut(100);
}

// ==================== MÁY BƠM ====================

// Bơm đang chạy (hoặc còn chờ tắt) và chưa quá 65 giây
bool bomDangChay() {
  if (trangThaiBom == 0 && !choTatBom) {
    return false;
  }
  return millis() - lucBatBom < BOM_TOI_DA;
}

void batBom() {
  if (choTatBom) {                         // bơm vẫn đang chạy vì lệnh tắt chưa tới -> thôi không tắt nữa
    choTatBom = false;
    return;
  }
  if (trangThaiBom == 1) {
    return;                                // đang chạy rồi
  }

  // Ghi LCD TRƯỚC khi bơm chạy, vì lúc bơm chạy dây I2C bị nhiễu
  inDong(0, "Dang tuoi cay...");
  inDong(1, "Bom: DANG CHAY");

  for (int lan = 1; lan <= 3; lan++) {     // thử tối đa 3 lần, vì Arduino có thể đang bận đọc DHT11
    if (guiLenhI2C(1)) {
      trangThaiBom = 1;
      lucBatBom = millis();
      lucGuiLenh = millis();
      return;
    }
    delay(10);
  }
  Serial.println("Khong gui duoc lenh BAT bom");
  hienLCD();
}

void tatBom() {
  // Bơm đang chạy nên dây bị nhiễu: thử nhiều lần, cứ 5 lần lỗi thì gỡ treo dây một lần
  for (int lan = 1; lan <= 30; lan++) {
    if (guiLenhI2C(0)) {
      trangThaiBom = 0;
      choTatBom = false;
      lucGuiLenh = millis();
      return;
    }
    if (lan % 5 == 0) {
      goTreoBusArduino();
    }
    delay(20);
  }
  Serial.println("Chua gui duoc lenh TAT bom, se thu lai");
  choTatBom = true;                        // loop() sẽ gọi guiLaiLenhTat()
}

void guiLaiLenhTat() {
  if (millis() - lucBatBom >= BOM_TOI_DA) {
    choTatBom = false;                     // quá 65 giây: Arduino đã tự tắt bơm, không cần gửi nữa
    return;
  }
  delay(300);
  tatBom();
  if (!choTatBom) {                        // lần này đã tắt được
    guiTrangThaiBom("");
  }
}

// Bơm vừa tắt: chờ động cơ dừng hẳn, gỡ treo dây, khởi động lại LCD
void khoiPhucSauKhiBom() {
  delay(300);
  goTreoBusArduino();
  khoiDongLaiLCD();
  soLanLoiI2C = 0;
}

// ==================== MQTT: NÓI CHUYỆN VỚI BACKEND QUA BROKER ====================

// Mất broker thì 3 giây thử nối lại một lần
void giuKetNoiMqtt() {
  if (WiFi.status() == WL_CONNECTED && !mqtt.connected() && millis() - lanThuMqtt >= THU_LAI_MQTT) {
    lanThuMqtt = millis();
    noiMqtt();
  }
  mqtt.loop();                             // nhận tin từ broker, phải gọi liên tục
}

void noiMqtt() {
  Serial.print("Dang noi MQTT broker... ");

  // Tên client không được trùng với client khác trên broker
  String tenClient = String(MA_THIET_BI) + "-" + String((uint32_t)ESP.getEfuseMac(), HEX);

  // 4 thông số cuối là "di chúc" (Last Will): nếu ESP32 mất điện, broker tự gửi "offline"
  // lên TOPIC_STATUS thay cho ESP32 (QoS 1, giữ lại bản tin)
  bool thanhCong = mqtt.connect(tenClient.c_str(), MQTT_USER, MQTT_PASS, TOPIC_STATUS, 1, true, "offline");

  if (thanhCong) {
    Serial.println("OK");
    mqtt.publish(TOPIC_STATUS, "online", true);   // true = broker giữ lại, ai vào sau cũng biết
    mqtt.subscribe(TOPIC_PUMP_SET, 1);            // đăng ký nhận lệnh bơm
    mqtt.subscribe(TOPIC_WIFI_SET, 1);            // đăng ký nhận lệnh đổi WiFi
    guiTrangThaiBom("");
  } else {
    Serial.print("loi, ma ");
    Serial.println(mqtt.state());                 // -2: không tới được broker, 4 hoặc 5: sai tài khoản
  }
}

// Hàm này TỰ CHẠY khi có tin tới topic đã đăng ký
void nhanTinMqtt(char* topic, byte* noiDung, unsigned int doDai) {
  String tenTopic = String(topic);

  JsonDocument tin;
  if (deserializeJson(tin, noiDung, doDai) != DeserializationError::Ok) {
    return;                                // không phải JSON thì bỏ qua
  }
  String maLenh = tin["cmdId"].as<String>();

  if (tenTopic == TOPIC_PUMP_SET) {
    if (!tin["state"].is<int>()) {
      return;                              // tin không có trạng thái thì bỏ qua
    }
    int lenh = tin["state"];
    Serial.println("Nhan lenh bom: " + String(lenh));
    if (lenh == 1) {
      batBom();
    } else if (lenh == 0) {
      tatBom();
    } else {
      return;
    }
    guiTrangThaiBom(maLenh);               // phản hồi: bơm bây giờ thật sự đang thế nào
  }

  if (tenTopic == TOPIC_WIFI_SET) {
    // Chỉ ghi nhớ lệnh, để loop() làm, vì đổi WiFi mất tới 40 giây
    maLenhWifi = maLenh;
    tenWifiMoi = tin["ssid"].as<String>();
    matKhauWifiMoi = tin["pass"].as<String>();
    coLenhWifi = true;
  }
}

// Gửi {"cmdId":"p3f9a1c2","state":1}
void guiTrangThaiBom(String maLenh) {
  JsonDocument tin;
  tin["cmdId"] = maLenh;
  tin["state"] = trangThaiBom;
  guiTin(TOPIC_PUMP_STATE, tin);
}

// Gửi {"temp":27.5,"hum":70,"soil":45,"pump":0,"ssid":"Redmi"}
void guiSoDo() {
  if (!arduinoTot || !mqtt.connected()) {
    return;                                // chưa có số đo hoặc chưa có mạng thì không gửi
  }
  JsonDocument tin;
  if (dhtTot) {
    tin["temp"] = nhietDo;
    tin["hum"] = doAmKK;
  } else {
    tin["temp"] = nullptr;                 // null = cảm biến lỗi, không có số
    tin["hum"] = nullptr;
  }
  if (datTot) {
    tin["soil"] = doAmDat;
  } else {
    tin["soil"] = nullptr;
  }
  tin["pump"] = trangThaiBom;
  tin["ssid"] = tenWifi;
  guiTin(TOPIC_SENSOR, tin);
}

// Đổi JSON thành chuỗi rồi gửi lên broker
bool guiTin(String topic, JsonDocument tin) {
  String chuoi;
  serializeJson(tin, chuoi);
  return mqtt.publish(topic.c_str(), chuoi.c_str());
}

// ==================== WIFI ====================

// Bắt đầu nối vào mạng đang lưu
void noiWifi() {
  Serial.println("Dang noi WiFi " + tenWifi);
  WiFi.mode(WIFI_STA);
  WiFi.begin(tenWifi.c_str(), matKhauWifi.c_str());
  dangMatWifi = true;                      // coi như đang mất, tới khi nối được
  lucMatWifi = millis();
  lanThuWifi = millis();
}

// Mất WiFi: 10 giây thử lại một lần, quá 60 giây thì phát mạng cấu hình
void giuKetNoiWifi() {
  if (WiFi.status() == WL_CONNECTED) {
    if (dangMatWifi) {
      dangMatWifi = false;
      Serial.print("WiFi OK, IP: ");
      Serial.println(WiFi.localIP());
    }
    return;
  }

  if (!dangMatWifi) {                      // vừa mới mất
    Serial.println("Mat WiFi");
    dangMatWifi = true;
    lucMatWifi = millis();
  }
  if (millis() - lanThuWifi >= THU_LAI_WIFI) {
    lanThuWifi = millis();
    WiFi.disconnect();
    WiFi.begin(tenWifi.c_str(), matKhauWifi.c_str());
  }
  if (millis() - lucMatWifi >= MAT_WIFI_TOI_DA) {
    phatMangCauHinh();
  }
}

void luuWifi(String ten, String matKhau) {
  tenWifi = ten;
  matKhauWifi = matKhau;
  boNho.putString("ssid", ten);
  boNho.putString("pass", matKhau);
}

// Thử nối vào một mạng, chờ tối đa 20 giây
bool thuNoiWifi(String ten, String matKhau) {
  WiFi.disconnect();
  delay(100);
  WiFi.begin(ten.c_str(), matKhau.c_str());
  for (int i = 0; i < 100; i++) {          // 100 lần x 200 mili giây = 20 giây
    if (WiFi.status() == WL_CONNECTED) {
      return true;
    }
    delay(200);
  }
  return false;
}

// Đổi WiFi theo lệnh từ web. Mạng mới không vào được thì quay về mạng cũ.
void doiWifi() {
  coLenhWifi = false;
  coKetQuaWifi = true;
  doiWifiThanhCong = false;

  if (bomDangChay()) {                     // đang tưới thì không đổi, vì mất mạng sẽ không tắt bơm được
    lyDoWifi = "Bom dang chay, hay tat bom truoc";
    return;
  }

  inDong(0, "Dang doi WiFi...");
  mqtt.publish(TOPIC_STATUS, "offline", true);   // báo trước vì sắp ngắt mạng
  mqtt.disconnect();

  if (thuNoiWifi(tenWifiMoi, matKhauWifiMoi)) {
    luuWifi(tenWifiMoi, matKhauWifiMoi);   // vào được rồi mới lưu
    doiWifiThanhCong = true;
    lyDoWifi = "";
  } else {
    thuNoiWifi(tenWifi, matKhauWifi);      // quay về mạng cũ
    lyDoWifi = "Khong vao duoc mang moi, da quay ve mang cu";
  }
  lanThuWifi = millis();
}

// Gửi {"cmdId":"w7c21e0b","ok":true,"ssid":"Lab2","reason":""}
void guiKetQuaWifi() {
  JsonDocument tin;
  tin["cmdId"] = maLenhWifi;
  tin["ok"] = doiWifiThanhCong;
  tin["ssid"] = tenWifiMoi;
  tin["reason"] = lyDoWifi;
  if (guiTin(TOPIC_WIFI_RESULT, tin)) {
    coKetQuaWifi = false;
  }
}

// ==================== MẠNG CẤU HÌNH TẠI CHỖ (192.168.4.1) ====================

void phatMangCauHinh() {
  Serial.println("Phat mang cau hinh, mo http://192.168.4.1");
  WiFi.disconnect();
  WiFi.mode(WIFI_AP_STA);                  // vừa phát mạng cho điện thoại, vừa quét được mạng xung quanh
  WiFi.softAP(TEN_AP, AP_PASS);
  web.begin();
  dangPhatAP = true;
  daLuuWifi = false;
  lucPhatAP = millis();
}

void xuLyMangCauHinh() {
  web.handleClient();                      // trả lời điện thoại đang mở trang 192.168.4.1

  if (daLuuWifi || millis() - lucPhatAP >= AP_TOI_DA) {
    delay(1500);                           // chờ trang "Đã lưu" gửi xong tới điện thoại
    web.stop();
    WiFi.softAPdisconnect(true);
    dangPhatAP = false;
    noiWifi();
  }
}

// Trang cho người lắp đặt chọn mạng và nhập mật khẩu
void trangCauHinh() {
  int soMang = WiFi.scanNetworks();

  String html = "<html><head><meta charset='utf-8'>";
  html += "<meta name='viewport' content='width=device-width'></head><body>";
  html += "<h2>Cấu hình WiFi cho " + String(MA_THIET_BI) + "</h2>";
  html += "<form method='POST' action='/save'>";
  html += "<p>Mạng WiFi (2,4 GHz):<br><input name='ssid' list='ds' required></p><datalist id='ds'>";
  for (int i = 0; i < soMang; i++) {
    html += "<option value='" + boKyTuHTML(WiFi.SSID(i)) + "'>";
  }
  html += "</datalist><p>Mật khẩu:<br><input name='pass' type='password'></p>";
  html += "<button>Lưu và kết nối</button></form></body></html>";
  web.send(200, "text/html; charset=utf-8", html);
}

void luuCauHinh() {
  String ten = web.arg("ssid");
  if (ten == "") {
    web.send(400, "text/plain; charset=utf-8", "Chưa nhập tên WiFi");
    return;
  }
  luuWifi(ten, web.arg("pass"));
  web.send(200, "text/plain; charset=utf-8", "Đã lưu. Nếu không vào được mạng mới, sau 60 giây mạng cấu hình sẽ hiện lại.");
  daLuuWifi = true;                        // xuLyMangCauHinh() sẽ tắt mạng cấu hình và nối mạng mới
}

// Tên WiFi có thể chứa ký tự làm hỏng trang HTML, nên phải thay đi
String boKyTuHTML(String chu) {
  chu.replace("&", "&amp;");
  chu.replace("<", "&lt;");
  chu.replace("'", "&#39;");
  return chu;
}

// ==================== MÀN HÌNH LCD ====================

// In một dòng, thêm khoảng trắng cho đủ 16 ký tự để xoá chữ cũ
void inDong(int dong, String chu) {
  while (chu.length() < 16) {
    chu += " ";
  }
  lcd.setCursor(0, dong);
  lcd.print(chu);
}

void hienLCD() {
  // Đang phát mạng cấu hình: hướng dẫn người lắp đặt
  if (dangPhatAP) {
    inDong(0, "AP:" + String(TEN_AP));
    inDong(1, "Mo 192.168.4.1");
    return;
  }

  // Dòng 1: trạng thái mạng
  if (WiFi.status() != WL_CONNECTED) {
    inDong(0, "WiFi: mat song");
  } else if (mqtt.connected()) {
    inDong(0, "MQTT: online");
  } else {
    inDong(0, "MQTT: offline");
  }

  // Dòng 2: ví dụ "27.5C D45% OFF"
  if (!arduinoTot) {
    inDong(1, "Mat ket noi I2C");
    return;
  }
  String chuNhiet = "Loi DHT";
  if (dhtTot) {
    chuNhiet = String(nhietDo, 1) + "C";
  }
  String chuDat = " Dat:Loi";
  if (datTot) {
    chuDat = " D" + String(doAmDat) + "%";
  }
  String chuBom = "";
  if (dhtTot && datTot) {
    if (trangThaiBom == 1) {
      chuBom = " ON";
    } else {
      chuBom = " OFF";
    }
  }
  inDong(1, chuNhiet + chuDat + chuBom);
}

void khoiDongLaiLCD() {
  lanLcdCuoi = millis();
  Wire.end();
  gatChanSCL(LCD_SDA, LCD_SCL);
  Wire.begin(LCD_SDA, LCD_SCL, 100000);
  lcd.init();
  lcd.backlight();
}
