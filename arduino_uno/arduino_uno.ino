/*
   ARDUINO UNO - HỆ THỐNG TƯỚI CÂY (I2C SLAVE, địa chỉ 0x08)
   - Đọc nhiệt độ DHT11 và độ ẩm đất, chuẩn bị sẵn dữ liệu để ESP32-S3 (master) đọc qua I2C
   - Nhận lệnh bật/tắt máy bơm từ ESP32-S3 qua I2C, điều khiển bơm bằng relay

   Đấu nối:
     DHT11 DATA        -> D2
     Relay IN          -> D7   (relay VCC -> 5V, GND -> GND)
     Cảm biến đất AO   -> A0
     Cảm biến đất VCC  -> D8   (chỉ cấp điện lúc đo để đầu dò đỡ bị ăn mòn), GND -> GND
     I2C: SDA = A4, SCL = A5 (nối sang ESP32 GPIO5, GPIO6 qua module chuyển mức)

   Giao thức:
     ESP32 GHI 2 byte : [0x01 (CMD_PUMP), 0 hoặc 1]          -> tắt/bật bơm
     ESP32 ĐỌC 5 byte : [trạng thái DHT, nhiệt độ x10 byte cao, byte thấp, độ ẩm đất %, bơm]
        trạng thái: 0 = chưa có dữ liệu, 1 = OK, 2 = lỗi đọc DHT11
*/
#include <Wire.h>
#include <DHT.h>

#define I2C_ADDR      0x08
#define DHTPIN        2
#define DHTTYPE       DHT11
#define RELAY_PIN     7
#define SOIL_PIN      A0
#define SOIL_PWR_PIN  8

// Đa số module relay 1 kênh màu xanh kích mức THẤP: LOW = đóng relay = bơm chạy.
// Nếu bơm chạy ngược (lệnh tắt thì chạy), đổi hai dòng dưới cho nhau.
#define RELAY_ON      LOW
#define RELAY_OFF     HIGH

// Hiệu chuẩn cảm biến đất: đọc giá trị thô trên Serial Monitor khi cắm vào đất khô và khi nhúng nước
#define SOIL_DRY_RAW  1000   // giá trị thô khi đất khô (hoặc để ngoài không khí)
#define SOIL_WET_RAW  350    // giá trị thô khi đất ướt sũng (hoặc nhúng nước)

#define CMD_PUMP      0x01
#define ST_NO_DATA    0
#define ST_OK         1
#define ST_ERROR      2

const unsigned long READ_INTERVAL = 2000;   // đọc cảm biến mỗi 2 giây
const unsigned long MAX_PUMP_MS   = 60000;  // an toàn: bơm tự tắt sau 60 giây nếu không có lệnh tắt

DHT dht(DHTPIN, DHTTYPE);

// Bộ đệm gửi cho master. Được đọc trong ngắt I2C nên khai báo volatile
volatile uint8_t txBuf[5] = {ST_NO_DATA, 0, 0, 0, 0};
volatile int8_t pendingPump = -1;   // -1: không có lệnh mới, 0/1: lệnh vừa nhận

bool pumpOn = false;
unsigned long lastRead = 0, pumpStartedAt = 0;

// ---------- Hàm ngắt I2C: giữ thật ngắn ----------
void onI2CReceive(int howMany) {
  if (howMany >= 2) {
    uint8_t cmd = Wire.read();
    uint8_t val = Wire.read();
    if (cmd == CMD_PUMP) pendingPump = val ? 1 : 0;
  }
  while (Wire.available()) Wire.read();   // bỏ các byte thừa
}

void onI2CRequest() {
  Wire.write((const uint8_t *)txBuf, 5);
}
// --------------------------------------------------

void setPump(bool on) {
  pumpOn = on;
  digitalWrite(RELAY_PIN, on ? RELAY_ON : RELAY_OFF);
  if (on) pumpStartedAt = millis();
  noInterrupts();
  txBuf[4] = on ? 1 : 0;
  interrupts();
  Serial.print("BOM: ");
  Serial.println(on ? "CHAY" : "TAT");
}

int readSoilPercent() {
  digitalWrite(SOIL_PWR_PIN, HIGH);       // cấp điện cho cảm biến
  delay(10);                              // chờ điện áp ổn định
  int raw = analogRead(SOIL_PIN);         // 0..1023, đất càng ướt giá trị càng nhỏ
  digitalWrite(SOIL_PWR_PIN, LOW);        // ngắt điện
  Serial.print("Dat (tho): ");
  Serial.print(raw);
  int percent = map(raw, SOIL_DRY_RAW, SOIL_WET_RAW, 0, 100);
  return constrain(percent, 0, 100);
}

void setup() {
  Serial.begin(9600);
  digitalWrite(RELAY_PIN, RELAY_OFF);     // đặt mức TẮT trước khi bật ngõ ra, bơm không giật lúc khởi động
  pinMode(RELAY_PIN, OUTPUT);
  pinMode(SOIL_PWR_PIN, OUTPUT);
  digitalWrite(SOIL_PWR_PIN, LOW);
  setPump(false);

  dht.begin();

  Wire.begin(I2C_ADDR);
  digitalWrite(SDA, LOW);                 // tắt điện trở kéo lên 5V nội của Uno trên A4/A5
  digitalWrite(SCL, LOW);
  Wire.onReceive(onI2CReceive);
  Wire.onRequest(onI2CRequest);

  Serial.println("Arduino tuoi cay - I2C slave 0x08 san sang");
}

void loop() {
  // 1. Xử lý lệnh bơm nhận được từ ESP32
  if (pendingPump != -1) {
    noInterrupts();
    int8_t v = pendingPump;
    pendingPump = -1;
    interrupts();
    setPump(v == 1);
  }

  // 2. An toàn: bơm chạy quá lâu thì tự tắt (phòng mất mạng đúng lúc đang tưới)
  if (pumpOn && millis() - pumpStartedAt >= MAX_PUMP_MS) {
    Serial.println("Bom chay qua lau -> tu tat");
    setPump(false);
  }

  // 3. Đọc cảm biến định kỳ và cập nhật bộ đệm gửi
  if (millis() - lastRead >= READ_INTERVAL) {
    lastRead = millis();
    int soil = readSoilPercent();
    float t = dht.readTemperature();

    Serial.print("  Do am dat: ");
    Serial.print(soil);
    Serial.print("%  Nhiet do: ");
    Serial.println(t, 1);

    int16_t t10 = isnan(t) ? 0 : (int16_t)round(t * 10);
    noInterrupts();                       // cập nhật các byte cùng lúc
    txBuf[0] = isnan(t) ? ST_ERROR : ST_OK;
    txBuf[1] = (uint8_t)(t10 >> 8);
    txBuf[2] = (uint8_t)(t10 & 0xFF);
    txBuf[3] = (uint8_t)soil;
    interrupts();
  }
}
