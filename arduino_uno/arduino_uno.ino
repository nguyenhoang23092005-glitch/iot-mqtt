/*
   ARDUINO UNO (I2C SLAVE, địa chỉ 0x08)
   - Đọc nhiệt độ DHT11, chuẩn bị sẵn dữ liệu để ESP32-S3 (master) đọc qua I2C
   - Nhận lệnh bật/tắt LED từ ESP32-S3 qua I2C

   Đấu nối I2C trên Uno: SDA = A4, SCL = A5 (hoặc 2 chân SDA/SCL cạnh AREF, nối chung với A4/A5)

   Giao thức:
     ESP32 GHI 2 byte : [0x01 (CMD_LED), 0 hoặc 1]          -> tắt/bật LED
     ESP32 ĐỌC 4 byte : [trạng thái, nhiệt độ x10 byte cao, nhiệt độ x10 byte thấp, LED]
        trạng thái: 0 = chưa có dữ liệu, 1 = OK, 2 = lỗi đọc DHT11
        ví dụ 27.5°C -> 275 -> byte cao 0x01, byte thấp 0x13
*/
#include <Wire.h>
#include <DHT.h>

#define I2C_ADDR      0x08   // Địa chỉ slave của Arduino (không trùng LCD 0x27/0x3F)
#define DHTPIN        2      // Chân DATA của DHT11 nối với D2
#define DHTTYPE       DHT11
#define LED_PIN       7

#define CMD_LED       0x01

#define ST_NO_DATA    0
#define ST_OK         1
#define ST_ERROR      2

DHT dht(DHTPIN, DHTTYPE);

// Bộ đệm gửi cho master. Được đọc trong ngắt I2C nên khai báo volatile
volatile uint8_t txBuf[4] = {ST_NO_DATA, 0, 0, 1};
volatile int8_t pendingLed = -1;   // -1: không có lệnh mới, 0/1: lệnh vừa nhận

bool ledState = true;
unsigned long lastRead = 0;
const unsigned long READ_INTERVAL = 2000;  // DHT11 cần tối thiểu 1-2 giây giữa các lần đọc

// ---------- Hàm ngắt I2C: giữ thật ngắn, không đọc cảm biến ở đây ----------
void onI2CReceive(int howMany) {
  if (howMany >= 2) {
    uint8_t cmd = Wire.read();
    uint8_t val = Wire.read();
    if (cmd == CMD_LED) pendingLed = val ? 1 : 0;
  }
  while (Wire.available()) Wire.read();   // bỏ các byte thừa
}

void onI2CRequest() {
  Wire.write((const uint8_t *)txBuf, 4);
}
// --------------------------------------------------------------------------

void setLed(bool on) {
  ledState = on;
  digitalWrite(LED_PIN, on ? HIGH : LOW);
  noInterrupts();
  txBuf[3] = on ? 1 : 0;
  interrupts();
  Serial.print("LED: ");
  Serial.println(on ? "ON" : "OFF");
}

void setup() {
  Serial.begin(9600);          // Chân 0/1 giờ rảnh -> dùng để debug qua USB
  pinMode(LED_PIN, OUTPUT);
  setLed(true);

  dht.begin();

  Wire.begin(I2C_ADDR);        // Tham gia bus I2C với vai trò slave
  // Tắt điện trở kéo lên nội 5V của Uno trên A4/A5 để bus không bị kéo lên 5V
  // (điện trở kéo lên đã có sẵn trên module chuyển mức / module LCD)
  digitalWrite(SDA, LOW);
  digitalWrite(SCL, LOW);
  Wire.onReceive(onI2CReceive);
  Wire.onRequest(onI2CRequest);

  Serial.println("Arduino I2C slave 0x08 san sang");
}

void loop() {
  // 1. Xử lý lệnh LED nhận được từ ESP32
  if (pendingLed != -1) {
    noInterrupts();
    int8_t v = pendingLed;
    pendingLed = -1;
    interrupts();
    setLed(v == 1);
  }

  // 2. Đọc nhiệt độ định kỳ và cập nhật bộ đệm gửi
  if (millis() - lastRead >= READ_INTERVAL) {
    lastRead = millis();
    float t = dht.readTemperature();   // °C

    if (isnan(t)) {
      noInterrupts();
      txBuf[0] = ST_ERROR;
      interrupts();
      Serial.println("Doc DHT11 that bai");
    } else {
      int16_t t10 = (int16_t)round(t * 10);   // 27.5 -> 275
      noInterrupts();                          // cập nhật cả 3 byte cùng lúc
      txBuf[0] = ST_OK;
      txBuf[1] = (uint8_t)(t10 >> 8);
      txBuf[2] = (uint8_t)(t10 & 0xFF);
      interrupts();
      Serial.print("Nhiet do: ");
      Serial.println(t, 1);
    }
  }
}
