/*
   ARDUINO UNO - HỆ THỐNG TƯỚI CÂY (I2C SLAVE, địa chỉ 0x08)
   - Đọc cảm biến theo chu kỳ 5 giây (R1): nhiệt độ + độ ẩm không khí (DHT11), độ ẩm đất
   - Kiểm tra từng giá trị, giá trị lỗi được đánh dấu để ESP32 không gửi lên (NV13)
   - Nhận lệnh bật/tắt máy bơm từ ESP32-S3 qua I2C, điều khiển bơm bằng relay

   Đấu nối:
     DHT11 DATA        -> D2
     Relay IN          -> D7   (relay VCC -> 5V, GND -> GND)
     Cảm biến đất AO   -> A0
     Cảm biến đất VCC  -> D8   (chỉ cấp điện lúc đo để đầu dò đỡ bị ăn mòn), GND -> GND
     I2C: SDA = A4, SCL = A5 (nối sang ESP32 GPIO5, GPIO6 qua module chuyển mức)

   Giao thức I2C:
     ESP32 GHI 2 byte : [0x01 (CMD_PUMP), 0 hoặc 1]   -> tắt/bật bơm
     ESP32 ĐỌC 6 byte : [cờ, nhiệt độ x10 byte cao, byte thấp, độ ẩm không khí %, độ ẩm đất %, bơm]
       cờ: bit 7 = đã có số đo, bit 0 = DHT11 hợp lệ, bit 1 = cảm biến đất hợp lệ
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
#define F_HAS_DATA    0x80   // các bit trong byte cờ
#define F_DHT_OK      0x01
#define F_SOIL_OK     0x02

const unsigned long READ_INTERVAL = 5000;   // R1: đọc cảm biến mỗi 5 giây
const unsigned long MAX_PUMP_MS   = 60000;  // an toàn: bơm tự tắt sau 60 giây nếu không có lệnh tắt

DHT dht(DHTPIN, DHTTYPE);

// Bộ đệm gửi cho master. Được đọc trong ngắt I2C nên khai báo volatile
volatile uint8_t txBuf[6] = {0, 0, 0, 0, 0, 0};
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
  Wire.write((const uint8_t *)txBuf, 6);
}
// --------------------------------------------------

void setPump(bool on) {
  pumpOn = on;
  digitalWrite(RELAY_PIN, on ? RELAY_ON : RELAY_OFF);
  if (on) pumpStartedAt = millis();
  noInterrupts();
  txBuf[5] = on ? 1 : 0;
  interrupts();
  Serial.print("BOM: ");
  Serial.println(on ? "CHAY" : "TAT");
}

// Trả về độ ẩm đất 0..100 %, hoặc -1 nếu giá trị thô bất thường (đứt dây, chập mạch)
int readSoilPercent() {
  digitalWrite(SOIL_PWR_PIN, HIGH);       // cấp điện cho cảm biến
  delay(10);                              // chờ điện áp ổn định
  int raw = analogRead(SOIL_PIN);         // 0..1023, đất càng ướt giá trị càng nhỏ
  digitalWrite(SOIL_PWR_PIN, LOW);        // ngắt điện
  Serial.print("Dat (tho): ");
  Serial.print(raw);
  if (raw < 50 || raw > 1020) return -1;  // sát 0 hoặc sát 1023: cảm biến hỏng hoặc rút dây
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

  // 3. Đọc cảm biến mỗi 5 giây, kiểm tra hợp lệ rồi cập nhật bộ đệm gửi
  if (lastRead == 0 || millis() - lastRead >= READ_INTERVAL) {
    lastRead = millis();
    int soil = readSoilPercent();
    float t = dht.readTemperature();
    float h = dht.readHumidity();

    // DHT11 đo được 0..50 °C và 20..90 %; ngoài khoảng rộng hơn một chút coi là lỗi
    bool dhtOk  = !isnan(t) && !isnan(h) && t >= -5 && t <= 60 && h >= 5 && h <= 100;
    bool soilOk = soil >= 0;

    Serial.print("  Do am dat: ");
    if (soilOk) Serial.print(soil); else Serial.print("LOI");
    Serial.print("%  Nhiet do: ");
    if (dhtOk) Serial.print(t, 1); else Serial.print("LOI");
    Serial.print("  Do am KK: ");
    if (dhtOk) Serial.println(h, 0); else Serial.println("LOI");

    int16_t t10 = dhtOk ? (int16_t)round(t * 10) : 0;
    uint8_t flags = F_HAS_DATA | (dhtOk ? F_DHT_OK : 0) | (soilOk ? F_SOIL_OK : 0);
    noInterrupts();                       // cập nhật các byte cùng lúc
    txBuf[0] = flags;
    txBuf[1] = (uint8_t)(t10 >> 8);
    txBuf[2] = (uint8_t)(t10 & 0xFF);
    txBuf[3] = dhtOk ? (uint8_t)round(h) : 0;
    txBuf[4] = soilOk ? (uint8_t)soil : 0;
    interrupts();
  }
}
