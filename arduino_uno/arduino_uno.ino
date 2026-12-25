/*
   ARDUINO UNO - HỆ THỐNG TƯỚI CÂY

   Nhiệm vụ của Arduino:
     1. Cứ 5 giây đọc cảm biến một lần (nhiệt độ, độ ẩm không khí, độ ẩm đất)
     2. Khi ESP32 hỏi thì trả số đo cho ESP32 qua dây I2C
     3. Khi ESP32 gửi lệnh thì bật hoặc tắt máy bơm (qua relay)
     4. Tự tắt bơm nếu bơm chạy quá 60 giây

   Đấu nối:
     DHT11 DATA        -> D2
     Relay IN          -> D7
     Cảm biến đất AO   -> A0
     Cảm biến đất VCC  -> D8   (chỉ cấp điện lúc đo để que đo đỡ bị ăn mòn)
     I2C: SDA = A4, SCL = A5 (nối sang ESP32 GPIO5, GPIO6 qua module chuyển mức)

   Arduino và ESP32 nói chuyện qua I2C:
     ESP32 hỏi       -> Arduino trả 5 byte: [nhiệt độ phần nguyên, nhiệt độ phần lẻ,
                                             độ ẩm không khí, độ ẩm đất, bơm]
                        Ví dụ 27,5 độ, 70 %, 45 %, bơm tắt -> [27, 5, 70, 45, 0]
                        Số 255 nghĩa là "cảm biến lỗi" (vì không số đo nào lên tới 255)
     ESP32 ra lệnh   -> gửi 1 byte: 1 = bật bơm, 0 = tắt bơm
*/
#include <Wire.h>
#include <DHT.h>

// ---------- Chân kết nối ----------
const int CHAN_DHT      = 2;
const int CHAN_RELAY    = 7;
const int CHAN_DAT      = A0;
const int CHAN_NGUON_DAT = 8;

const int DIA_CHI_I2C = 0x08;          // địa chỉ của Arduino trên dây I2C

// Relay này kích mức THẤP: chân D7 ở mức LOW thì bơm chạy.
// Nếu bơm chạy ngược (lệnh tắt mà lại chạy) thì đổi LOW và HIGH cho nhau.
const int MUC_BAT_BOM = LOW;
const int MUC_TAT_BOM = HIGH;

// Hai mốc để đổi số đọc được ra phần trăm (xem trên Serial Monitor rồi chỉnh lại nếu cần)
const int DAT_KHO = 1000;              // số đọc được khi đất khô
const int DAT_UOT = 350;               // số đọc được khi đất ướt sũng

const unsigned long CHU_KY_DO  = 5000;    // đo mỗi 5 giây
const unsigned long BOM_TOI_DA = 60000;   // bơm chạy tối đa 60 giây

const byte LOI = 255;                  // số đặc biệt báo cảm biến lỗi
const byte KHONG_CO_LENH = 255;        // số đặc biệt báo chưa có lệnh bơm mới

DHT dht(CHAN_DHT, DHT11);

// ---------- Biến toàn cục ----------
byte soLieu[5] = {LOI, LOI, LOI, LOI, 0};   // 5 byte sẽ trả cho ESP32

// Lệnh bơm vừa nhận. Biến này bị thay đổi trong hàm ngắt nhanLenh() nên phải có "volatile",
// để chương trình luôn đọc giá trị mới nhất
volatile byte lenhMoi = KHONG_CO_LENH;

bool bomDangChay = false;
unsigned long lucBatBom = 0;           // thời điểm bật bơm (mili giây)
unsigned long lanDoCuoi = 0;           // thời điểm đo gần nhất (mili giây)

// ==================== KHỞI ĐỘNG (chạy 1 lần) ====================
void setup() {
  Serial.begin(9600);

  digitalWrite(CHAN_RELAY, MUC_TAT_BOM);   // đặt mức TẮT trước, để bơm không giật lúc cấp điện
  pinMode(CHAN_RELAY, OUTPUT);
  pinMode(CHAN_NGUON_DAT, OUTPUT);
  digitalWrite(CHAN_NGUON_DAT, LOW);

  Wire.begin(DIA_CHI_I2C);                 // vào dây I2C với địa chỉ 0x08 (là slave)
  digitalWrite(SDA, LOW);                  // tắt điện trở kéo lên 5V bên trong Arduino,
  digitalWrite(SCL, LOW);                  // vì ESP32 chỉ dùng 3,3V
  Wire.onRequest(traSoLieu);               // khi ESP32 hỏi     -> tự chạy hàm traSoLieu
  Wire.onReceive(nhanLenh);                // khi ESP32 gửi lệnh -> tự chạy hàm nhanLenh

  dht.begin();
  delay(1000);                             // chờ DHT11 ổn định sau khi cấp điện
  docCamBien();                            // đo ngay lần đầu
  lanDoCuoi = millis();

  Serial.println("Arduino san sang");
}

// ==================== VÒNG LẶP (chạy mãi) ====================
void loop() {
  xuLyLenhBom();        // 1. có lệnh bơm mới thì làm
  kiemTraBomQuaLau();   // 2. bơm chạy quá 60 giây thì tắt

  // 3. đủ 5 giây thì đo lại. Dùng millis() thay cho delay(5000)
  //    để trong lúc chờ vẫn làm được việc 1 và 2
  if (millis() - lanDoCuoi >= CHU_KY_DO) {
    lanDoCuoi = millis();
    docCamBien();
  }
}

// ==================== ĐO CẢM BIẾN ====================

// Đọc cả hai cảm biến rồi cất kết quả vào mảng soLieu
void docCamBien() {
  int doAmDat = docDoAmDat();              // 0..100, hoặc 255 nếu lỗi
  float nhietDo = dht.readTemperature();
  float doAmKK = dht.readHumidity();

  byte phanNguyen = LOI;
  byte phanLe = LOI;
  byte doAm = LOI;

  // isnan() đúng khi thư viện không đọc được DHT11 (ví dụ lỏng dây)
  if (!isnan(nhietDo) && !isnan(doAmKK) && nhietDo >= 0 && nhietDo <= 60 && doAmKK >= 5 && doAmKK <= 100) {
    int nhan10 = round(nhietDo * 10);      // 27,5 -> 275
    phanNguyen = nhan10 / 10;              // 275 chia 10 được 27
    phanLe = nhan10 % 10;                  // còn dư 5
    doAm = round(doAmKK);
  }

  noInterrupts();                          // tạm khoá ngắt để ESP32 không lấy số lúc đang ghi dở
  soLieu[0] = phanNguyen;
  soLieu[1] = phanLe;
  soLieu[2] = doAm;
  soLieu[3] = doAmDat;
  interrupts();                            // mở lại ngắt

  Serial.print("Nhiet do: ");
  Serial.print(nhietDo);
  Serial.print("  Do am KK: ");
  Serial.print(doAmKK);
  Serial.print("  Do am dat: ");
  Serial.println(doAmDat);                 // in 255 nghĩa là lỗi
}

// Đo độ ẩm đất, trả về phần trăm 0..100, hoặc 255 nếu cảm biến lỗi
int docDoAmDat() {
  digitalWrite(CHAN_NGUON_DAT, HIGH);      // cấp điện cho que đo
  delay(10);                               // chờ điện ổn định
  int soDoc = analogRead(CHAN_DAT);        // 0..1023, đất càng ướt số càng nhỏ
  digitalWrite(CHAN_NGUON_DAT, LOW);       // ngắt điện que đo

  Serial.print("So doc cam bien dat: ");
  Serial.println(soDoc);

  if (soDoc < 50 || soDoc > 1020) {        // sát 0 hoặc sát 1023: đứt dây hoặc chập mạch
    return LOI;
  }
  int phanTram = map(soDoc, DAT_KHO, DAT_UOT, 0, 100);   // đổi 1000..350 thành 0..100
  return constrain(phanTram, 0, 100);      // giữ trong khoảng 0..100
}

// ==================== MÁY BƠM ====================

void batBom() {
  digitalWrite(CHAN_RELAY, MUC_BAT_BOM);
  bomDangChay = true;
  lucBatBom = millis();                    // nhớ giờ bật để biết khi nào quá 60 giây
  soLieu[4] = 1;                           // để ESP32 đọc được trạng thái bơm
  Serial.println("BOM: CHAY");
}

void tatBom() {
  digitalWrite(CHAN_RELAY, MUC_TAT_BOM);
  bomDangChay = false;
  soLieu[4] = 0;
  Serial.println("BOM: TAT");
}

// Nếu ESP32 vừa gửi lệnh thì bật hoặc tắt bơm
void xuLyLenhBom() {
  if (lenhMoi == KHONG_CO_LENH) {
    return;
  }
  noInterrupts();
  byte lenh = lenhMoi;                     // lấy lệnh ra
  lenhMoi = KHONG_CO_LENH;                 // đánh dấu đã lấy
  interrupts();

  if (lenh == 1) {
    batBom();
  } else {
    tatBom();
  }
}

// An toàn: nếu mất mạng đúng lúc đang tưới, không ai gửi lệnh tắt thì Arduino tự tắt
void kiemTraBomQuaLau() {
  if (bomDangChay && millis() - lucBatBom >= BOM_TOI_DA) {
    Serial.println("Bom chay qua 60 giay -> tu tat");
    tatBom();
  }
}

// ==================== I2C (hai hàm này tự chạy khi ESP32 gọi tới) ====================

// ESP32 hỏi số đo -> gửi 5 byte
void traSoLieu() {
  Wire.write(soLieu, 5);
}

// ESP32 gửi lệnh bơm -> chỉ ghi nhớ lệnh, việc bật tắt relay để loop() làm.
// Hàm ngắt phải thật ngắn vì lúc nó chạy thì chương trình chính phải dừng.
void nhanLenh(int soByte) {
  byte lenh = Wire.read();
  if (lenh == 0 || lenh == 1) {
    lenhMoi = lenh;
  }
}
