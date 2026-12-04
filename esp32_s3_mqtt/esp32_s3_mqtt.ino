/*
 * ESP32-S3  -  Gateway: I2C (Arduino Uno)  <->  MQTT (broker HiveMQ công cộng)
 *
 * Topic (đổi TOPIC_ROOT thành chuỗi riêng của bạn, backend phải dùng cùng chuỗi):
 *   iot-hoang/esp32/nhietdo   ESP32 -> broker   "27.5"           mỗi 5 giây, QoS 0
 *   iot-hoang/esp32/led       ESP32 -> broker   "1" / "0"        khi đèn đổi, retained
 *   iot-hoang/esp32/led/set   broker -> ESP32   "1" / "0"        lệnh từ backend
 *   iot-hoang/esp32/status    ESP32 -> broker   "online"/"offline" retained, "offline" là LWT
 *
 * I2C tới Arduino (slave 0x08): GPIO5 (SDA) -> A4, GPIO6 (SCL) -> A5, kéo lên 3V3
 *   ESP32 ĐỌC 4 byte : [trạng thái (1 = OK), nhiệt độ x10 byte cao, byte thấp, LED]
 *   ESP32 GHI 2 byte : [0x01, 0 hoặc 1]  -> tắt/bật LED
 * LCD I2C 16x2 (0x27): SDA = GPIO8, SCL = GPIO9
 * Code Arduino (arduino_uno.ino) giữ nguyên.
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

#define TOPIC_ROOT  "iot-lanhhoang-2309/esp32"        // đổi thành chuỗi riêng, ví dụ "iot-hoang-7351/esp32"
#define T_TEMP      TOPIC_ROOT "/nhietdo"
#define T_LED       TOPIC_ROOT "/led"
#define T_LED_SET   TOPIC_ROOT "/led/set"
#define T_STATUS    TOPIC_ROOT "/status"

#define LCD_SDA       8
#define LCD_SCL       9
#define ARD_SDA       5
#define ARD_SCL       6
#define ARDUINO_ADDR  0x08
#define CMD_LED       0x01
#define I2C_FREQ      50000                  // 50 kHz

WiFiClient   wifiClient;
PubSubClient mqtt(wifiClient);
LiquidCrystal_I2C lcd(0x27, 16, 2);          // đổi 0x3F nếu LCD không lên

float temperature = 0;                       // độ C
int   ledState    = 0;                       // 0 = tắt, 1 = bật
int   failCount   = 0;                       // số lần đọc I2C lỗi liên tiếp
bool  arduinoOk   = false;
bool  sensorOk    = false;

const unsigned long READ_MS       = 1000;    // đọc Arduino mỗi 1 giây
const unsigned long PUBLISH_MS    = 5000;    // gửi nhiệt độ mỗi 5 giây
const unsigned long LED_SETTLE_MS = 1500;    // 1,5 giây sau lệnh, chưa tin byte LED đọc về
unsigned long lastRead = 0, lastPublish = 0, lastLedCmd = 0, lastMqttTry = 0;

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
    publishTemp();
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
    mqtt.subscribe(T_LED_SET, 1);            // nhận lệnh bật/tắt đèn, QoS 1
    publishLed();                            // báo trạng thái đèn hiện tại
  } else {
    Serial.print("loi, ma ");
    Serial.println(mqtt.state());            // -2: không tới được broker, -4: hết thời gian chờ
  }
  updateLCD();
}

void onMqttMessage(char* topic, byte* payload, unsigned int length) {
  if (strcmp(topic, T_LED_SET) != 0 || length == 0) return;
  if (payload[0] != '0' && payload[0] != '1') return;   // bỏ nội dung lạ (broker công cộng ai cũng gửi được)
  int state = payload[0] - '0';
  Serial.printf("Nhan lenh LED: %d\n", state);
  sendLedCommand(state);
  publishLed();                              // báo trạng thái thật (gửi lỗi thì vẫn là trạng thái cũ)
  updateLCD();
}

void publishLed() {
  mqtt.publish(T_LED, ledState ? "1" : "0", true);      // retained
}

void publishTemp() {
  if (!arduinoOk || !sensorOk || !mqtt.connected()) return;   // không có số đúng thì không gửi
  char buf[8];
  snprintf(buf, sizeof(buf), "%.1f", temperature);
  mqtt.publish(T_TEMP, buf);
}

// ---------- I2C với Arduino ----------

bool sendLedCommand(int state) {             // ghi 2 byte [CMD_LED, state], lỗi thì thử thêm
  for (int attempt = 0; attempt < 3; attempt++) {
    Wire1.beginTransmission(ARDUINO_ADDR);
    Wire1.write(CMD_LED);
    Wire1.write(state);
    if (Wire1.endTransmission() == 0) {      // 0 = Arduino đã nhận
      ledState = state;
      lastLedCmd = millis();
      return true;
    }
    delay(10);                               // Arduino có thể đang bận đọc DHT11
  }
  Serial.println("Gui lenh LED that bai");
  return false;
}

void readArduino() {                         // đọc 4 byte: trạng thái, nhiệt độ (2 byte), LED
  if (Wire1.requestFrom((uint8_t)ARDUINO_ADDR, (uint8_t)4) != 4) {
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
  int     led    = Wire1.read();

  sensorOk = (status == 1);
  if (sensorOk) temperature = (int16_t)((hi << 8) | lo) / 10.0;   // 270 -> 27.0

  bool settling = (millis() - lastLedCmd < LED_SETTLE_MS);
  if (led != ledState && !settling) {        // đèn thật khác trạng thái đang nhớ -> báo lại
    ledState = led;
    publishLed();
  }
  updateLCD();
}

// ---------- LCD ----------

void updateLCD() {
  lcd.setCursor(0, 0);                       // dòng 1: trạng thái mạng
  if (WiFi.status() != WL_CONNECTED) lcd.print("WiFi: mat song  ");
  else lcd.print(mqtt.connected() ? "MQTT: online    " : "MQTT: offline   ");

  char line[17];                             // dòng 2: nhiệt độ + LED
  if (!arduinoOk)     snprintf(line, sizeof(line), "%-16s", "Mat ket noi I2C");
  else if (!sensorOk) snprintf(line, sizeof(line), "%-16s", "Loi cam bien DHT");
  else                snprintf(line, sizeof(line), "%4.1f%cC   LED:%-3s", temperature, 223, ledState ? "ON" : "OFF");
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
