/*
 * ESP32-S3  -  HỆ THỐNG TƯỚI CÂY: I2C (Arduino Uno)  <->  MQTT (broker HiveMQ công cộng)
 *
 * Topic (đổi TOPIC_ROOT thành chuỗi riêng của bạn, backend phải dùng cùng chuỗi):
 *   <gốc>/nhietdo   ESP32 -> broker   "27.5"   mỗi 5 giây
 *   <gốc>/doamdat   ESP32 -> broker   "45"     độ ẩm đất %, mỗi 5 giây
 *   <gốc>/bom       ESP32 -> broker   "1"/"0"  trạng thái bơm thật, retained
 *   <gốc>/bom/set   broker -> ESP32   "1"/"0"  lệnh bật/tắt bơm từ backend
 *   <gốc>/status    ESP32 -> broker   "online"/"offline" retained, "offline" là LWT
 *
 * I2C tới Arduino (slave 0x08): GPIO5 (SDA) -> A4, GPIO6 (SCL) -> A5, qua module chuyển mức
 *   ESP32 ĐỌC 5 byte : [trạng thái DHT (1 = OK), nhiệt độ x10 byte cao, byte thấp, độ ẩm đất %, bơm]
 *   ESP32 GHI 2 byte : [0x01, 0 hoặc 1]  -> tắt/bật bơm
 * LCD I2C 16x2 (0x27): SDA = GPIO8, SCL = GPIO9
 *
 * Thư viện cần cài: PubSubClient (Nick O'Leary), LiquidCrystal I2C (Frank de Brabander)
 */

#include <WiFi.h>
#include <PubSubClient.h>
#include <Wire.h>
#include <LiquidCrystal_I2C.h>

#include "secrets.h"                         // WIFI_SSID, WIFI_PASS - file này KHÔNG đưa lên GitHub

const char* MQTT_HOST = "broker.hivemq.com"; // broker công cộng, không cần tài khoản
const int   MQTT_PORT = 1883;

#define TOPIC_ROOT  "iot-lanhhoang-2309/esp32"   // phải giống TOPIC_ROOT của backend
#define T_TEMP      TOPIC_ROOT "/nhietdo"
#define T_SOIL      TOPIC_ROOT "/doamdat"
#define T_PUMP      TOPIC_ROOT "/bom"
#define T_PUMP_SET  TOPIC_ROOT "/bom/set"
#define T_STATUS    TOPIC_ROOT "/status"

#define LCD_SDA       8
#define LCD_SCL       9
#define ARD_SDA       5
#define ARD_SCL       6
#define ARDUINO_ADDR  0x08
#define CMD_PUMP      0x01
#define I2C_FREQ      50000                  // 50 kHz

WiFiClient   wifiClient;
PubSubClient mqtt(wifiClient);
LiquidCrystal_I2C lcd(0x27, 16, 2);          // đổi 0x3F nếu LCD không lên

float temperature = 0;                       // độ C
int   soil        = 0;                       // độ ẩm đất %
int   pumpState   = 0;                       // 0 = bơm tắt, 1 = bơm chạy
int   failCount   = 0;                       // số lần đọc I2C lỗi liên tiếp
bool  arduinoOk   = false;
bool  sensorOk    = false;

const unsigned long READ_MS       = 1000;    // đọc Arduino mỗi 1 giây
const unsigned long PUBLISH_MS    = 5000;    // gửi số đo mỗi 5 giây
const unsigned long PUMP_SETTLE_MS = 1500;   // 1,5 giây sau lệnh, chưa tin byte bơm đọc về
unsigned long lastRead = 0, lastPublish = 0, lastPumpCmd = 0, lastMqttTry = 0;

void setup() {
  Serial.begin(115200);

  Wire.begin(LCD_SDA, LCD_SCL);              // bus I2C thứ nhất: LCD
  Wire1.begin(ARD_SDA, ARD_SCL, I2C_FREQ);   // bus I2C thứ hai: Arduino
  Wire1.setTimeOut(100);

  lcd.init();
  lcd.backlight();
  lcd.print("Dang noi WiFi...");

  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  while (WiFi.status() != WL_CONNECTED) {    // chờ tới khi vào được WiFi
    delay(300);
    Serial.print(".");
  }
  Serial.print("\nWiFi OK, IP: ");
  Serial.println(WiFi.localIP());

  mqtt.setServer(MQTT_HOST, MQTT_PORT);
  mqtt.setKeepAlive(15);                     // 15 giây không có gói nào -> gửi PINGREQ
  mqtt.setCallback(onMqttMessage);           // hàm chạy khi có tin tới topic đã subscribe
}

void loop() {
  if (WiFi.status() == WL_CONNECTED && !mqtt.connected() && millis() - lastMqttTry >= 3000) {
    lastMqttTry = millis();                  // mất kết nối -> 3 giây thử lại 1 lần
    connectMqtt();
  }
  mqtt.loop();                               // giữ kết nối, nhận tin từ broker

  if (millis() - lastRead >= READ_MS) {
    lastRead = millis();
    readArduino();
  }
  if (millis() - lastPublish >= PUBLISH_MS) {
    lastPublish = millis();
    publishSensors();
  }
}

// ---------- MQTT ----------

void connectMqtt() {
  String clientId = "esp32s3-" + String((uint32_t)ESP.getEfuseMac(), HEX);   // ID riêng của chip
  Serial.print("Dang noi MQTT broker... ");
  // Không có user/pass. Đăng ký LWT: nếu ESP32 rớt mạng, broker tự gửi "offline" (retained) lên T_STATUS
  if (mqtt.connect(clientId.c_str(), nullptr, nullptr, T_STATUS, 0, true, "offline")) {
    Serial.println("OK");
    mqtt.publish(T_STATUS, "online", true);  // retained: ai vào sau cũng biết ESP32 đang online
    mqtt.subscribe(T_PUMP_SET, 1);           // nhận lệnh bật/tắt bơm, QoS 1
    publishPump();                           // báo trạng thái bơm hiện tại
  } else {
    Serial.print("loi, ma ");
    Serial.println(mqtt.state());            // -2: không tới được broker, -4: hết thời gian chờ
  }
  updateLCD();
}

void onMqttMessage(char* topic, byte* payload, unsigned int length) {
  if (strcmp(topic, T_PUMP_SET) != 0 || length == 0) return;
  if (payload[0] != '0' && payload[0] != '1') return;   // bỏ nội dung lạ (broker công cộng ai cũng gửi được)
  int state = payload[0] - '0';
  Serial.printf("Nhan lenh BOM: %d\n", state);
  sendPumpCommand(state);
  publishPump();                              // báo trạng thái thật (gửi lỗi thì vẫn là trạng thái cũ)
  updateLCD();
}

void publishPump() {
  mqtt.publish(T_PUMP, pumpState ? "1" : "0", true);    // retained
}

void publishSensors() {
  if (!arduinoOk || !mqtt.connected()) return;          // không đọc được Arduino thì không gửi
  char buf[8];
  snprintf(buf, sizeof(buf), "%d", soil);
  mqtt.publish(T_SOIL, buf);                            // độ ẩm đất luôn có
  if (sensorOk) {                                       // DHT11 lỗi thì bỏ nhiệt độ, vẫn gửi độ ẩm đất
    snprintf(buf, sizeof(buf), "%.1f", temperature);
    mqtt.publish(T_TEMP, buf);
  }
}

// ---------- I2C với Arduino ----------

bool sendPumpCommand(int state) {            // ghi 2 byte [CMD_PUMP, state], lỗi thì thử thêm
  for (int attempt = 0; attempt < 3; attempt++) {
    Wire1.beginTransmission(ARDUINO_ADDR);
    Wire1.write(CMD_PUMP);
    Wire1.write(state);
    if (Wire1.endTransmission() == 0) {      // 0 = Arduino đã nhận
      pumpState = state;
      lastPumpCmd = millis();
      return true;
    }
    delay(10);                               // Arduino có thể đang bận đọc DHT11
  }
  Serial.println("Gui lenh BOM that bai");
  return false;
}

void readArduino() {                         // đọc 5 byte: trạng thái DHT, nhiệt độ (2 byte), độ ẩm đất, bơm
  if (Wire1.requestFrom((uint8_t)ARDUINO_ADDR, (uint8_t)5) != 5) {
    if (++failCount >= 3) {
      Serial.println("Mat ket noi I2C voi Arduino");
      arduinoOk = false;
      recoverBus();
    }
    updateLCD();
    return;
  }
  failCount = 0;
  arduinoOk = true;
  uint8_t status = Wire1.read();             // 1 = cảm biến OK
  uint8_t hi     = Wire1.read();
  uint8_t lo     = Wire1.read();
  soil           = Wire1.read();             // 0..100 %
  int     pump   = Wire1.read();

  sensorOk = (status == 1);
  if (sensorOk) temperature = (int16_t)((hi << 8) | lo) / 10.0;   // 270 -> 27.0

  bool settling = (millis() - lastPumpCmd < PUMP_SETTLE_MS);
  if (pump != pumpState && !settling) {      // bơm thật khác trạng thái đang nhớ (vd Arduino tự tắt) -> báo lại
    pumpState = pump;
    publishPump();
  }
  updateLCD();
}

// ---------- LCD ----------

void updateLCD() {
  lcd.setCursor(0, 0);                       // dòng 1: trạng thái mạng
  if (WiFi.status() != WL_CONNECTED) lcd.print("WiFi: mat song  ");
  else lcd.print(mqtt.connected() ? "MQTT: online    " : "MQTT: offline   ");

  char line[17];                             // dòng 2: nhiệt độ, độ ẩm đất, bơm
  if (!arduinoOk)     snprintf(line, sizeof(line), "%-16s", "Mat ket noi I2C");
  else if (!sensorOk) snprintf(line, sizeof(line), "Dat%3d%%  B:%-5s", soil, pumpState ? "CHAY" : "TAT");
  else                snprintf(line, sizeof(line), "%4.1fC D%3d%% %-3s", temperature, soil, pumpState ? "ON" : "OFF");
  lcd.setCursor(0, 1);
  lcd.print(line);
}

// ---------- Gỡ treo bus I2C (thay cho việc nhấn RST) ----------
void recoverBus() {
  Wire1.end();
  pinMode(ARD_SDA, INPUT_PULLUP);
  pinMode(ARD_SCL, OUTPUT_OPEN_DRAIN);
  digitalWrite(ARD_SCL, HIGH);
  for (int i = 0; i < 9 && digitalRead(ARD_SDA) == LOW; i++) {
    digitalWrite(ARD_SCL, LOW);
    delayMicroseconds(10);
    digitalWrite(ARD_SCL, HIGH);
    delayMicroseconds(10);
  }
  pinMode(ARD_SDA, OUTPUT_OPEN_DRAIN);       // STOP: SDA từ thấp lên cao khi SCL đang cao
  digitalWrite(ARD_SDA, LOW);
  delayMicroseconds(10);
  digitalWrite(ARD_SDA, HIGH);
  Wire1.begin(ARD_SDA, ARD_SCL, I2C_FREQ);
  Wire1.setTimeOut(100);
}
