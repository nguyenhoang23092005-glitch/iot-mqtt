/*
 * ESP32-S3  -  HỆ THỐNG TƯỚI CÂY: I2C (Arduino Uno)  <->  MQTT qua TLS (EMQX Cloud Serverless)
 *
 * Topic (gốc = TOPIC_PREFIX/DEVICE_ID, backend dùng cùng TOPIC_PREFIX; DEVICE_ID phải được khai báo trên web):
 *   <gốc>/sensor       ESP32 -> backend  {"temp":27.5,"hum":70,"soil":45,"pump":0,"ssid":"Lab1"}  mỗi 5 giây
 *                                         giá trị lỗi gửi là null
 *   <gốc>/pump/set     backend -> ESP32  {"cmdId":"p1a2b3","state":1}    lệnh bật/tắt bơm
 *   <gốc>/pump/state   ESP32 -> backend  {"cmdId":"p1a2b3","state":1}    phản hồi trạng thái THẬT của bơm
 *                                         cmdId rỗng = bơm tự đổi trạng thái (Arduino tự tắt sau 60 s)
 *   <gốc>/wifi/set     backend -> ESP32  {"cmdId":"w1","ssid":"...","pass":"..."}   đổi WiFi từ xa
 *   <gốc>/wifi/result  ESP32 -> backend  {"cmdId":"w1","ok":true,"ssid":"...","reason":""}
 *   <gốc>/status       ESP32/broker -> backend  "online"/"offline", retained, "offline" là Last Will
 *
 * Quản lý WiFi:
 *   - Tên và mật khẩu WiFi lưu trong bộ nhớ trong (Preferences); lần đầu lấy từ secrets.h
 *   - Mất WiFi: tự thử lại mỗi 10 giây (R9). Mất liên tục 60 giây -> phát AP "TuoiCay-<id>",
 *     người lắp đặt nối vào và mở http://192.168.4.1 để chọn mạng mới (R8).
 *     Mở AP 5 phút mà không ai cấu hình -> tắt AP, thử lại mạng cũ.
 *   - Đổi WiFi từ web (R7): thử mạng mới 20 giây, không được thì quay về mạng cũ, báo kết quả.
 *
 * I2C tới Arduino (slave 0x08): GPIO5 (SDA) -> A4, GPIO6 (SCL) -> A5, qua module chuyển mức
 *   ESP32 ĐỌC 6 byte : [cờ, nhiệt độ x10 byte cao, byte thấp, độ ẩm KK %, độ ẩm đất %, bơm]
 *                      cờ: bit 7 = đã có số đo, bit 0 = DHT11 hợp lệ, bit 1 = cảm biến đất hợp lệ
 *   ESP32 GHI 2 byte : [0x01, 0 hoặc 1]  -> tắt/bật bơm
 * LCD I2C 16x2 (0x27): SDA = GPIO8, SCL = GPIO9
 *
 * CHỐNG NHIỄU TỪ BƠM: lúc bơm chạy, ESP32 KHÔNG dùng I2C (không đọc Arduino, không ghi LCD), chỉ gửi lệnh
 * tắt bơm (gửi lại nhiều lần cho chắc). Bơm tắt xong thì gỡ treo cả hai bus và khởi tạo lại LCD.
 *
 * Thư viện cần cài: PubSubClient (Nick O'Leary), ArduinoJson (Benoit Blanchon, bản 7),
 *                   LiquidCrystal I2C (Frank de Brabander)
 */

#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <WebServer.h>
#include <Preferences.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <Wire.h>
#include <LiquidCrystal_I2C.h>

#include "secrets.h"                         // WIFI_SSID, WIFI_PASS, MQTT_HOST, MQTT_USER, MQTT_PASS, AP_PASS
#include "ca_cert.h"                         // chứng chỉ gốc để kiểm tra broker khi dùng TLS

#if !defined(MQTT_HOST) || !defined(MQTT_USER) || !defined(MQTT_PASS)
#error "secrets.h thieu MQTT_HOST, MQTT_USER, MQTT_PASS - xem file secrets.example.h"
#endif
#ifndef AP_PASS
#define AP_PASS "tuoicay123"                 // mật khẩu mạng cấu hình, nếu secrets.h chưa đặt
#endif

const int MQTT_PORT = 8883;                  // MQTT qua TLS

#define DEVICE_ID     "esp01"                // mã thiết bị, phải khai báo giống hệt trên web (tab Quản trị)
#define TOPIC_PREFIX  "tuoicay-hoang"        // phải giống TOPIC_PREFIX của backend
#define TOPIC(x)      TOPIC_PREFIX "/" DEVICE_ID "/" x
#define T_SENSOR      TOPIC("sensor")
#define T_PUMP_SET    TOPIC("pump/set")
#define T_PUMP_STATE  TOPIC("pump/state")
#define T_WIFI_SET    TOPIC("wifi/set")
#define T_WIFI_RESULT TOPIC("wifi/result")
#define T_STATUS      TOPIC("status")
#define AP_NAME       "TuoiCay-" DEVICE_ID   // tên mạng WiFi cấu hình do ESP32 phát

#define LCD_SDA       8
#define LCD_SCL       9
#define ARD_SDA       5
#define ARD_SCL       6
#define ARDUINO_ADDR  0x08
#define CMD_PUMP      0x01
#define I2C_FREQ      50000                  // 50 kHz (bus Arduino)
#define LCD_FREQ      100000                 // 100 kHz (bus LCD)
#define F_HAS_DATA    0x80                   // các bit trong byte cờ của Arduino
#define F_DHT_OK      0x01
#define F_SOIL_OK     0x02

WiFiClientSecure net;                        // kết nối TCP có mã hoá TLS
PubSubClient     mqtt(net);
WebServer        web(80);                    // trang cấu hình WiFi, chỉ chạy khi đang phát AP
Preferences      prefs;                      // bộ nhớ trong, giữ được khi mất điện
LiquidCrystal_I2C lcd(0x27, 16, 2);          // đổi 0x3F nếu LCD không lên

// ---------- Số đo và trạng thái ----------
float temperature = 0;                       // độ C
int   humidity    = 0;                       // độ ẩm không khí %
int   soil        = 0;                       // độ ẩm đất %
bool  hasData     = false;                   // Arduino đã có số đo đầu tiên chưa
bool  dhtOk       = false;
bool  soilOk      = false;
int   pumpState   = 0;                       // 0 = bơm tắt, 1 = bơm chạy
int   failCount   = 0;                       // số lần đọc I2C lỗi liên tiếp
bool  arduinoOk   = false;

// ---------- WiFi ----------
String wifiSsid, wifiPass;                   // mạng đang dùng (đọc từ Preferences)
bool   apMode = false;
unsigned long wifiLostAt = 0, lastWifiRetry = 0, apStartedAt = 0, apSavedAt = 0;

struct WifiRequest { bool active; String cmdId, ssid, pass; } wifiReq;          // lệnh đổi WiFi đang chờ làm
struct WifiResult  { bool pending; String cmdId; bool ok; String ssid, reason; } wifiRes;   // kết quả chờ gửi

// ---------- Mốc thời gian ----------
const unsigned long READ_MS          = 1000;    // đọc bộ đệm Arduino mỗi 1 giây
const unsigned long PUBLISH_MS       = 5000;    // gửi số đo mỗi 5 giây
const unsigned long PUMP_SETTLE_MS   = 1500;    // 1,5 giây sau lệnh, chưa tin byte bơm đọc về
const unsigned long QUIET_MAX_MS     = 65000;   // im lặng tối đa 65 s (Arduino tự tắt bơm sau 60 s)
const unsigned long OFF_RETRY_MS     = 300;     // gửi lệnh tắt chưa được -> 0,3 s thử lại
const unsigned long LCD_REINIT_MS    = 60000;   // 60 s khởi tạo lại LCD 1 lần, lỡ bị nhiễu cũng tự sửa
const unsigned long WIFI_RETRY_MS    = 10000;   // mất WiFi: 10 s thử lại 1 lần
const unsigned long WIFI_LOST_AP_MS  = 60000;   // mất WiFi liên tục 60 s -> mở AP
const unsigned long AP_MAX_MS        = 300000;  // mở AP 5 phút không ai cấu hình -> thử lại mạng cũ
const unsigned long WIFI_TRY_MS      = 20000;   // đổi WiFi từ web: thử mạng mới tối đa 20 s
unsigned long lastRead = 0, lastPublish = 0, lastPumpCmd = 0, lastMqttTry = 0;
unsigned long pumpOnAt = 0, lastOffTry = 0, lastLcdInit = 0;
bool pendingOff = false;                     // đã nhận lệnh tắt nhưng chưa gửi được tới Arduino
bool wasQuiet   = false;

void setup() {
  Serial.begin(115200);

  Wire.begin(LCD_SDA, LCD_SCL, LCD_FREQ);    // bus I2C thứ nhất: LCD
  Wire1.begin(ARD_SDA, ARD_SCL, I2C_FREQ);   // bus I2C thứ hai: Arduino
  Wire1.setTimeOut(100);

  lcd.init();
  lcd.backlight();
  lcd.print("Dang noi WiFi...");

  prefs.begin("wifi", false);
  wifiSsid = prefs.getString("ssid", WIFI_SSID);   // chưa lưu lần nào -> dùng mạng trong secrets.h
  wifiPass = prefs.getString("pass", WIFI_PASS);

  WiFi.persistent(false);                    // tự quản lý việc lưu mạng bằng Preferences
  WiFi.setAutoReconnect(false);              // tự quản lý việc nối lại trong handleNetwork()
  startSTA();

  net.setCACert(ROOT_CA);               // chỉ tin broker có chứng chỉ hợp lệ
  mqtt.setServer(MQTT_HOST, MQTT_PORT);
  mqtt.setKeepAlive(15);                     // broker coi là mất kết nối sau ~22 s (15 x 1,5)
  mqtt.setBufferSize(512);                   // đủ cho bản tin đổi WiFi
  mqtt.setCallback(onMqttMessage);           // hàm chạy khi có tin tới topic đã subscribe

  web.on("/", HTTP_GET, handleApPage);       // trang cấu hình WiFi (chỉ dùng khi phát AP)
  web.on("/save", HTTP_POST, handleApSave);
}

void loop() {
  handleNetwork();                           // giữ WiFi, mở/tắt AP

  if (!apMode && WiFi.status() == WL_CONNECTED && !mqtt.connected() && millis() - lastMqttTry >= 3000) {
    lastMqttTry = millis();                  // R9: mất broker -> 3 giây thử lại 1 lần
    connectMqtt();
  }
  mqtt.loop();                               // giữ kết nối, nhận tin từ broker

  if (wifiReq.active) doWifiChange();        // có lệnh đổi WiFi từ web
  if (wifiRes.pending && mqtt.connected()) publishWifiResult();

  if (pendingOff && millis() - lastOffTry >= OFF_RETRY_MS) {   // lệnh tắt lần trước chưa tới -> gửi lại
    if (sendPumpOff()) publishPumpState("");
  }

  bool quiet = isQuiet();
  if (wasQuiet && !quiet) afterPump();       // bơm vừa tắt -> gỡ treo bus, khởi tạo lại LCD
  wasQuiet = quiet;
  if (quiet) return;                         // bơm đang chạy -> không đụng tới I2C

  if (millis() - lastRead >= READ_MS) {
    lastRead = millis();
    readArduino();
  }
  if (millis() - lastPublish >= PUBLISH_MS) {
    lastPublish = millis();
    publishSensors();
  }
  if (millis() - lastLcdInit >= LCD_REINIT_MS) {
    reinitLCD();
    updateLCD();
  }
}

// Bơm đang chạy (hoặc còn chờ tắt) và chưa quá 65 s -> im lặng trên I2C
bool isQuiet() {
  if (!(pumpState == 1 || pendingOff)) return false;
  if (millis() - pumpOnAt < QUIET_MAX_MS) return true;
  pendingOff = false;                        // quá 65 s: Arduino đã tự tắt bơm, thôi gửi lại
  return false;
}

// ================= WIFI: nối lại, phát AP, đổi mạng =================

void startSTA() {                            // nối vào mạng đang lưu
  WiFi.mode(WIFI_STA);
  WiFi.begin(wifiSsid.c_str(), wifiPass.c_str());
  wifiLostAt = millis();
  lastWifiRetry = millis();
  Serial.printf("Dang noi WiFi \"%s\"...\n", wifiSsid.c_str());
}

void handleNetwork() {
  if (apMode) {
    web.handleClient();
    if (apSavedAt && millis() - apSavedAt >= 1500) {   // vừa lưu mạng mới, đã trả trang xong -> nối thử
      apSavedAt = 0;
      stopAP();
      startSTA();
    } else if (millis() - apStartedAt >= AP_MAX_MS) {
      Serial.println("Mo AP 5 phut khong ai cau hinh -> thu lai mang cu");
      stopAP();
      startSTA();
    }
    return;
  }

  if (WiFi.status() == WL_CONNECTED) {
    if (wifiLostAt) {
      Serial.print("WiFi OK, IP: ");
      Serial.println(WiFi.localIP());
      wifiLostAt = 0;
      updateLCD();
    }
    return;
  }

  if (!wifiLostAt) {                         // vừa mất WiFi
    Serial.println("Mat WiFi");
    wifiLostAt = millis();
    updateLCD();
  }
  if (millis() - lastWifiRetry >= WIFI_RETRY_MS) {    // R9: 10 giây thử lại 1 lần
    lastWifiRetry = millis();
    WiFi.disconnect();
    WiFi.begin(wifiSsid.c_str(), wifiPass.c_str());
  }
  if (millis() - wifiLostAt >= WIFI_LOST_AP_MS) startAP();   // R8: mất liên tục 60 giây
}

void startAP() {
  Serial.println("Khong vao duoc WiFi 60 giay -> phat AP " AP_NAME ", mo http://192.168.4.1");
  WiFi.disconnect();
  WiFi.mode(WIFI_AP_STA);                    // AP để điện thoại nối vào, STA để quét các mạng xung quanh
  WiFi.softAP(AP_NAME, AP_PASS);
  web.begin();
  apMode = true;
  apStartedAt = millis();
  apSavedAt = 0;
  updateLCD();
}

void stopAP() {
  web.stop();
  WiFi.softAPdisconnect(true);
  apMode = false;
}

void saveWifi(const String &ssid, const String &pass) {
  wifiSsid = ssid;
  wifiPass = pass;
  prefs.putString("ssid", ssid);
  prefs.putString("pass", pass);
}

// Trang http://192.168.4.1: danh sách mạng quét được + ô nhập mật khẩu
void handleApPage() {
  int n = WiFi.scanNetworks();
  String html = F("<!DOCTYPE html><html><head><meta charset='utf-8'>"
                  "<meta name='viewport' content='width=device-width,initial-scale=1'>"
                  "<title>Cấu hình WiFi</title><style>body{font-family:sans-serif;max-width:360px;margin:24px auto;padding:0 12px}"
                  "input,select,button{width:100%;padding:10px;margin:6px 0;font-size:16px;box-sizing:border-box}"
                  "button{background:#2563eb;color:#fff;border:0;border-radius:6px}</style></head><body>"
                  "<h2>Cấu hình WiFi cho thiết bị " DEVICE_ID "</h2>");
  html += "<p>Mạng đang lưu: <b>" + htmlEscape(wifiSsid) + "</b></p>";
  html += F("<form method='POST' action='/save'><label>Mạng WiFi (2,4 GHz)</label>"
            "<input name='ssid' list='nets' required><datalist id='nets'>");
  for (int i = 0; i < n; i++) html += "<option value='" + htmlEscape(WiFi.SSID(i)) + "'>";
  html += F("</datalist><label>Mật khẩu</label><input name='pass' type='password'>"
            "<button type='submit'>Lưu và kết nối</button></form></body></html>");
  WiFi.scanDelete();
  web.send(200, "text/html; charset=utf-8", html);
}

void handleApSave() {
  String ssid = web.arg("ssid");
  ssid.trim();
  if (ssid.isEmpty()) {
    web.send(400, "text/plain; charset=utf-8", "Chưa nhập tên WiFi");
    return;
  }
  saveWifi(ssid, web.arg("pass"));
  web.send(200, "text/html; charset=utf-8",
           "<meta charset='utf-8'><p>Đã lưu mạng <b>" + htmlEscape(ssid) +
           "</b>. Thiết bị sẽ tắt mạng cấu hình và nối vào mạng mới. "
           "Nếu không vào được, sau 60 giây mạng cấu hình sẽ hiện lại.</p>");
  apSavedAt = millis();                      // handleNetwork() tắt AP sau khi trang đã gửi xong
}

String htmlEscape(String s) {
  s.replace("&", "&amp;");
  s.replace("<", "&lt;");
  s.replace(">", "&gt;");
  s.replace("'", "&#39;");
  return s;
}

bool tryConnect(const String &ssid, const String &pass, unsigned long ms) {
  WiFi.disconnect();
  delay(100);
  WiFi.begin(ssid.c_str(), pass.c_str());
  unsigned long t = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - t < ms) delay(200);
  return WiFi.status() == WL_CONNECTED;
}

// R7: đổi WiFi theo lệnh từ web. Mạng mới lỗi thì quay về mạng cũ.
void doWifiChange() {
  WifiRequest r = wifiReq;
  wifiReq.active = false;

  if (pumpState == 1 || pendingOff) {        // không đổi mạng giữa lúc đang tưới
    wifiRes = {true, r.cmdId, false, r.ssid, "Bom dang chay, hay tat bom truoc"};
    return;
  }

  Serial.printf("Doi WiFi sang \"%s\"...\n", r.ssid.c_str());
  lcd.setCursor(0, 0);
  lcd.print("Dang doi WiFi...");
  mqtt.publish(T_STATUS, "offline", true);   // báo trước, vì sắp ngắt MQTT
  mqtt.disconnect();

  bool ok = tryConnect(r.ssid, r.pass, WIFI_TRY_MS);
  if (ok) {
    saveWifi(r.ssid, r.pass);
    Serial.println("Mang moi OK, da luu");
    wifiRes = {true, r.cmdId, true, r.ssid, ""};
  } else {
    Serial.println("Mang moi loi -> quay ve mang cu");
    tryConnect(wifiSsid, wifiPass, WIFI_TRY_MS);   // nếu mạng cũ cũng lỗi, handleNetwork() sẽ mở AP sau 60 s
    wifiRes = {true, r.cmdId, false, r.ssid, "Khong vao duoc mang moi, da quay ve mang cu"};
  }
  wifiLostAt = (WiFi.status() == WL_CONNECTED) ? 0 : millis();
  lastWifiRetry = millis();
  lastMqttTry = 0;                           // nối lại broker ngay
  updateLCD();
}

void publishWifiResult() {
  JsonDocument doc;
  doc["cmdId"]  = wifiRes.cmdId;
  doc["ok"]     = wifiRes.ok;
  doc["ssid"]   = wifiRes.ssid;
  doc["reason"] = wifiRes.reason;
  char buf[200];
  serializeJson(doc, buf);
  if (mqtt.publish(T_WIFI_RESULT, buf)) wifiRes.pending = false;
}

// ================= MQTT =================

void connectMqtt() {
  String clientId = String(DEVICE_ID) + "-" + String((uint32_t)ESP.getEfuseMac(), HEX);
  Serial.print("Dang noi MQTT broker (TLS)... ");
  // Có tài khoản. Đăng ký Last Will: ESP32 rớt mạng thì broker tự gửi "offline" (retained) lên T_STATUS
  if (mqtt.connect(clientId.c_str(), MQTT_USER, MQTT_PASS, T_STATUS, 1, true, "offline")) {
    Serial.println("OK");
    mqtt.publish(T_STATUS, "online", true);  // retained: ai vào sau cũng biết thiết bị đang online
    mqtt.subscribe(T_PUMP_SET, 1);           // nhận lệnh bơm, QoS 1
    mqtt.subscribe(T_WIFI_SET, 1);           // nhận lệnh đổi WiFi
    publishPumpState("");                    // báo trạng thái bơm hiện tại
  } else {
    Serial.print("loi, ma ");
    Serial.println(mqtt.state());            // -2: không tới được broker/TLS lỗi, 4: sai tài khoản, 5: không có quyền
  }
  updateLCD();
}

void onMqttMessage(char* topic, byte* payload, unsigned int length) {
  JsonDocument doc;
  if (deserializeJson(doc, payload, length)) return;   // không phải JSON -> bỏ
  String cmdId = doc["cmdId"] | "";

  if (strcmp(topic, T_PUMP_SET) == 0) {
    int state = doc["state"] | -1;
    if (state != 0 && state != 1) return;
    Serial.printf("Nhan lenh BOM %s: %d\n", cmdId.c_str(), state);
    if (state == 1) sendPumpOn();
    else            sendPumpOff();
    publishPumpState(cmdId);                 // R4: phản hồi trạng thái THẬT (gửi lỗi thì vẫn là trạng thái cũ)
    updateLCD();
  } else if (strcmp(topic, T_WIFI_SET) == 0) {
    String ssid = doc["ssid"] | "";
    if (ssid.isEmpty()) return;
    wifiReq = {true, cmdId, ssid, String(doc["pass"] | "")};   // làm trong loop(), không làm trong callback
  }
}

void publishPumpState(const String &cmdId) {
  char buf[64];
  snprintf(buf, sizeof(buf), "{\"cmdId\":\"%s\",\"state\":%d}", cmdId.c_str(), pumpState);
  mqtt.publish(T_PUMP_STATE, buf);
}

void publishSensors() {
  if (!arduinoOk || !hasData || !mqtt.connected() || isQuiet()) return;   // chưa có số đo thì không gửi
  JsonDocument doc;
  if (dhtOk) {                               // giá trị lỗi gửi null, backend không lưu số sai (R1, NV13)
    doc["temp"] = round(temperature * 10) / 10.0;
    doc["hum"]  = humidity;
  } else {
    doc["temp"] = nullptr;
    doc["hum"]  = nullptr;
  }
  if (soilOk) doc["soil"] = soil; else doc["soil"] = nullptr;
  doc["pump"] = pumpState;
  doc["ssid"] = wifiSsid;
  char buf[160];
  serializeJson(doc, buf);
  mqtt.publish(T_SENSOR, buf);
}

// ================= I2C với Arduino =================

bool writePump(int state) {                  // ghi 2 byte [CMD_PUMP, state]; true = Arduino đã nhận
  Wire1.beginTransmission(ARDUINO_ADDR);
  Wire1.write(CMD_PUMP);
  Wire1.write(state);
  return Wire1.endTransmission() == 0;
}

bool sendPumpOn() {
  if (pendingOff) {                          // bơm vẫn đang chạy vì lệnh tắt chưa tới -> giữ nguyên
    pendingOff = false;
    return true;
  }
  if (pumpState == 1) return true;
  showPumpingLCD();                          // ghi LCD TRƯỚC khi bơm chạy, lúc bus còn sạch
  for (int attempt = 0; attempt < 3; attempt++) {
    if (writePump(1)) {
      pumpState   = 1;
      pumpOnAt    = millis();
      lastPumpCmd = millis();
      return true;
    }
    delay(10);                               // Arduino có thể đang bận đọc DHT11
  }
  Serial.println("Gui lenh BAT BOM that bai");
  updateLCD();
  return false;
}

// Lúc này bơm đang chạy, bus có thể bị nhiễu: gửi nhiều lần, cứ 5 lần lỗi thì gỡ treo bus 1 lần
bool sendPumpOff() {
  for (int attempt = 1; attempt <= 30; attempt++) {
    if (writePump(0)) {
      pumpState   = 0;
      pendingOff  = false;
      lastPumpCmd = millis();
      Serial.printf("Da tat BOM (lan thu %d)\n", attempt);
      return true;
    }
    if (attempt % 5 == 0) recoverBus(Wire1, ARD_SDA, ARD_SCL, I2C_FREQ);
    delay(20);
  }
  Serial.println("Chua gui duoc lenh TAT BOM, se thu lai");
  pendingOff = true;                         // loop() gửi lại mỗi 0,3 s; Arduino vẫn tự tắt sau 60 s
  lastOffTry = millis();
  return false;
}

// Bơm vừa tắt: chờ động cơ dừng hẳn, gỡ treo cả hai bus, khởi tạo lại LCD rồi đọc lại Arduino ngay
void afterPump() {
  delay(300);
  recoverBus(Wire1, ARD_SDA, ARD_SCL, I2C_FREQ);
  reinitLCD();
  failCount = 0;
  lastRead  = millis() - READ_MS;            // vòng loop sau đọc Arduino luôn
  updateLCD();
}

void readArduino() {                         // đọc 6 byte: cờ, nhiệt độ (2 byte), độ ẩm KK, độ ẩm đất, bơm
  if (Wire1.requestFrom((uint8_t)ARDUINO_ADDR, (uint8_t)6) != 6) {
    if (++failCount >= 3) {
      Serial.println("Mat ket noi I2C voi Arduino");
      arduinoOk = false;
      recoverBus(Wire1, ARD_SDA, ARD_SCL, I2C_FREQ);
    }
    updateLCD();
    return;
  }
  failCount = 0;
  arduinoOk = true;
  uint8_t flags = Wire1.read();
  uint8_t hi    = Wire1.read();
  uint8_t lo    = Wire1.read();
  uint8_t hum   = Wire1.read();
  uint8_t s     = Wire1.read();
  int     pump  = Wire1.read();

  hasData = flags & F_HAS_DATA;
  dhtOk   = flags & F_DHT_OK;
  soilOk  = flags & F_SOIL_OK;
  if (dhtOk) {
    temperature = (int16_t)((hi << 8) | lo) / 10.0;   // 270 -> 27.0
    humidity    = hum;
  }
  if (soilOk) soil = s;

  bool settling = (millis() - lastPumpCmd < PUMP_SETTLE_MS);
  if (pump != pumpState && !settling) {      // bơm thật khác trạng thái đang nhớ (vd Arduino tự tắt) -> báo lại
    pumpState = pump;
    publishPumpState("");                    // cmdId rỗng = không phải do lệnh nào
  }
  updateLCD();
}

// ================= LCD =================

void reinitLCD() {
  recoverBus(Wire, LCD_SDA, LCD_SCL, LCD_FREQ);
  lcd.init();
  lcd.backlight();
  lcd.clear();
  lastLcdInit = millis();
}

void showPumpingLCD() {                      // hiện trong suốt lúc bơm chạy (không ghi LCD nữa cho tới khi tắt)
  lcd.setCursor(0, 0);
  lcd.print("Dang tuoi cay...");
  lcd.setCursor(0, 1);
  lcd.print("Bom: DANG CHAY  ");
}

void updateLCD() {
  if (isQuiet()) return;                     // bơm đang chạy -> không ghi LCD
  if (apMode) {                              // đang phát AP: hướng dẫn người lắp đặt
    lcd.setCursor(0, 0);
    lcd.print("AP:" AP_NAME "    ");      // "AP:TuoiCay-esp01" vừa đủ 16 ký tự
    lcd.setCursor(0, 1);
    lcd.print("Mo 192.168.4.1  ");
    return;
  }
  lcd.setCursor(0, 0);                       // dòng 1: trạng thái mạng
  if (WiFi.status() != WL_CONNECTED) lcd.print("WiFi: mat song  ");
  else lcd.print(mqtt.connected() ? "MQTT: online    " : "MQTT: offline   ");

  char line[17];                             // dòng 2: nhiệt độ, độ ẩm đất, bơm
  if (!arduinoOk)            snprintf(line, sizeof(line), "%-16s", "Mat ket noi I2C");
  else if (!dhtOk && !soilOk) snprintf(line, sizeof(line), "Loi cam bien B:%d", pumpState);
  else if (!dhtOk)           snprintf(line, sizeof(line), "Dat%3d%%  B:%-5s", soil, pumpState ? "CHAY" : "TAT");
  else if (!soilOk)          snprintf(line, sizeof(line), "%4.1fC Dat:LOI %d", temperature, pumpState);
  else                       snprintf(line, sizeof(line), "%4.1fC D%3d%% %-3s", temperature, soil, pumpState ? "ON" : "OFF");
  lcd.setCursor(0, 1);
  lcd.print(line);
}

// ---------- Gỡ treo bus I2C (thay cho việc nhấn RST), dùng cho cả bus Arduino và bus LCD ----------
void recoverBus(TwoWire &bus, int sda, int scl, uint32_t freq) {
  bus.end();
  pinMode(sda, INPUT_PULLUP);
  pinMode(scl, OUTPUT_OPEN_DRAIN);
  digitalWrite(scl, HIGH);
  for (int i = 0; i < 9 && digitalRead(sda) == LOW; i++) {   // nhả thiết bị đang giữ SDA ở mức thấp
    digitalWrite(scl, LOW);
    delayMicroseconds(10);
    digitalWrite(scl, HIGH);
    delayMicroseconds(10);
  }
  pinMode(sda, OUTPUT_OPEN_DRAIN);           // STOP: SDA từ thấp lên cao khi SCL đang cao
  digitalWrite(sda, LOW);
  delayMicroseconds(10);
  digitalWrite(sda, HIGH);
  bus.begin(sda, scl, freq);
  bus.setTimeOut(100);
}
