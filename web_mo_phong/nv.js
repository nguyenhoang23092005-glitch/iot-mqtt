/* nv.js - Nội dung phân tích và các bước mô phỏng của từng nghiệp vụ */

const GOALS = [
  { id: 'G1', t: 'Giám sát nhiệt độ, độ ẩm không khí và độ ẩm đất từ xa qua Internet' },
  { id: 'G2', t: 'Điều khiển máy bơm từ xa và biết trạng thái thực của bơm' },
  { id: 'G3', t: 'Lưu trữ và thống kê dữ liệu đo' },
  { id: 'G4', t: 'Đổi mạng Wi-Fi cho thiết bị mà không phải nạp lại code' },
  { id: 'G5', t: 'Hoạt động ổn định, tự phục hồi khi có sự cố, chỉ người có quyền mới được điều khiển' },
];

const REQS = [
  { id: 'R1', t: 'Arduino đọc cảm biến theo chu kỳ 5 giây, loại bỏ giá trị lỗi', g: ['G1'], nv: [2, 7, 13] },
  { id: 'R2', t: 'Dữ liệu mới hiển thị trên web trong khoảng 2 giây, không cần tải lại trang', g: ['G1'], nv: [8] },
  { id: 'R3', t: 'Web hiển thị thiết bị online hay offline', g: ['G1', 'G5'], nv: [8, 11] },
  { id: 'R4', t: 'Lệnh bơm có phản hồi từ thiết bị; quá 5 giây không có phản hồi thì báo lỗi', g: ['G2'], nv: [9] },
  { id: 'R5', t: 'Mỗi bản ghi đo được lưu kèm thời gian và mã thiết bị', g: ['G3'], nv: [1, 7] },
  { id: 'R6', t: 'Thống kê thấp nhất, cao nhất, trung bình theo khoảng thời gian, có biểu đồ', g: ['G3'], nv: [10] },
  { id: 'R7', t: 'Đổi Wi-Fi được từ web; mạng mới lỗi thì quay về mạng cũ', g: ['G4'], nv: [4] },
  { id: 'R8', t: 'Không vào được mạng nào thì ESP32-S3 phát AP để cấu hình tại chỗ', g: ['G4', 'G5'], nv: [3] },
  { id: 'R9', t: 'Tự kết nối lại khi mất Wi-Fi hoặc broker', g: ['G5'], nv: [12] },
  { id: 'R10', t: 'Đăng nhập và phân quyền trên web; MQTT dùng TLS và có tài khoản', g: ['G5'], nv: [1, 5, 6] },
];

const ACTORS = [
  ['Người dùng', 'Theo dõi số đo, bật tắt bơm, cấu hình tưới tự động, xem thống kê', 'Giao diện web'],
  ['Quản trị viên', 'Khai báo thiết bị, quản lý tài khoản, đổi Wi-Fi từ xa', 'Giao diện web, tab Quản trị'],
  ['Người lắp đặt', 'Nối mạch, nạp chương trình, cấu hình Wi-Fi tại chỗ', 'Mạch, Arduino IDE, trang 192.168.4.1'],
  ['Hệ thống', 'Các tiến trình tự chạy theo chu kỳ hoặc khi có sự cố', 'Không cần người thao tác'],
];

const I2C_ROWS = [
  ['Byte 1', 'Arduino → ESP32', 'Nhiệt độ, phần nguyên (27,5 °C → 27)'],
  ['Byte 2', 'Arduino → ESP32', 'Nhiệt độ, phần lẻ (27,5 °C → 5)'],
  ['Byte 3', 'Arduino → ESP32', 'Độ ẩm không khí 5–100 %'],
  ['Byte 4', 'Arduino → ESP32', 'Độ ẩm đất 0–100 %'],
  ['Byte 5', 'Arduino → ESP32', 'Trạng thái bơm: 0 tắt, 1 chạy'],
  ['Số 255', 'Arduino → ESP32', 'Ở byte 1–4: cảm biến đó đang lỗi'],
  ['1 byte lệnh', 'ESP32 → Arduino', '1 = bật bơm, 0 = tắt bơm'],
];

const TOPIC_ROWS = [
  ['…/sensor', 'ESP32 → Backend', '{"temp":27.5,"hum":70,"soil":45,"pump":0,"ssid":"Redmi"}, lỗi gửi null', 'Không'],
  ['…/pump/set', 'Backend → ESP32', '{"cmdId":"p3f9a1c2","state":1}', 'Không'],
  ['…/pump/state', 'ESP32 → Backend', '{"cmdId":"p3f9a1c2","state":1}, cmdId rỗng khi bơm tự đổi', 'Không'],
  ['…/wifi/set', 'Backend → ESP32', '{"cmdId":"w7c2","ssid":"...","pass":"..."}', 'Không, vì có mật khẩu'],
  ['…/wifi/result', 'ESP32 → Backend', '{"cmdId":"w7c2","ok":true,"ssid":"...","reason":""}', 'Không'],
  ['…/status', 'ESP32 hoặc broker → Backend', '"online" / "offline" (Last Will)', 'Có'],
];

const DB_ROWS = [
  ['users', 'id, username, password_hash, role, active'],
  ['devices', 'device_id, name, status, pump_state, wifi_ssid, last_seen, auto_mode, soil_min, water_sec'],
  ['readings', 'id, device_id, temp, hum, soil, recorded_at'],
  ['pump_commands', 'cmd_id, device_id, user_id, state, source, status, created_at'],
  ['wifi_requests', 'cmd_id, device_id, user_id, ssid, status, reason, created_at (không có mật khẩu)'],
];

const TIME_ROWS = [
  ['Chu kỳ đo của Arduino', '5 giây'], ['Chờ phản hồi lệnh bơm', '5 giây'],
  ['Thử mạng mới khi đổi Wi-Fi', '20 giây'], ['Chờ kết quả đổi Wi-Fi', '90 giây'],
  ['Broker coi thiết bị là mất kết nối', 'Khoảng 22 giây (keepalive 15 giây × 1,5)'],
  ['Thử lại Wi-Fi / broker', '10 giây / 3 giây'], ['Mất Wi-Fi liên tục trước khi mở AP', '60 giây'],
  ['Mở AP trước khi thử lại mạng cũ', '5 phút'], ['Không có số đo thì cảnh báo', '30 giây'],
  ['Bơm tự tắt nếu không có lệnh tắt', '60 giây'], ['Chờ nước ngấm giữa hai đợt tưới tự động', '60 giây'],
];

/* ---------- công cụ viết bước ---------- */
const S = (n, fn, t, d, o = {}) => ({ n, fn, t, d, ...o });
const mem = (x) => ['mem', 'Trong bộ nhớ', x];
const CMD = 'p3f9a1c2', WCMD = 'w7c21e0b';
const PRE = 'tuoicay-hoang/esp01';

const BASE = {
  uiName: 'Giao diện web', ui1: 'hoang (người dùng)', ui2: 'Đất 45 % · bơm TẮT', btn: 'Bật bơm',
  beL: 'Hẹn giờ', be: 'không có', dbL: 'Bản ghi', db: '—', brL: 'Client đang nối', br: 'esp01, backend',
  espL: 'Kết nối', esp: 'online · Redmi', arL: 'Chân D7', ar: 'HIGH (bơm tắt)',
  dht: '27.5 °C · 70 %', soil: '45 %', pump: 'TẮT', pumpOn: 0, lcd1: 'MQTT: online', lcd2: '27.5C D45% OFF',
};

/* ===================================================================== */
const NVS = [];

/* ---------------- NV1: Khai báo thiết bị ---------------- */
NVS.push({ id: 1, t: 'Khai báo thiết bị', g: 'Thiết lập và cấu hình', actor: 'Quản trị viên', cond: 'Đã đăng nhập', req: ['R5', 'R10'],
  init: { ui1: 'admin (quản trị viên)', ui2: 'Tab Quản trị', btn: 'Khai báo thiết bị', esp: 'chưa khai báo', ar: 'HIGH (bơm tắt)' },
  sc: [
    { name: 'Bình thường', steps: () => nv1('ok') },
    { name: 'Tài khoản người dùng', steps: () => nv1('user') },
    { name: 'Mã đã tồn tại', steps: () => nv1('dup') },
  ] });
function nv1(k) {
  const s = [
    S('ui', 'app_device', 'Quản trị viên điền mã thiết bị và bấm khai báo', 'Mã esp01 phải giống MA_THIET_BI trong code ESP32-S3, vì backend nhận ra thiết bị qua phần mã nằm trong topic.',
      { by: 'Trình duyệt, sự kiện submit', hl: ['lay(\'deviceForm\').onsubmit', 'goiAPI(\'POST\', \'/api/devices\''], in: ['', 'Ô nhập', 'esp01 / Chậu cỏ mèo'],
        out: ['http', 'HTTP request', 'POST /api/devices\nAuthorization: Bearer 9c41f0...\n{"deviceId":"esp01","name":"Chậu cỏ mèo"}'],
        mv: ['http', 1, 'POST /api/devices'], v: { deviceId: '"esp01"', name: '"Chậu cỏ mèo"' }, set: { btn: 'Đang gửi...' } }),
    S('be', 'be_guard', 'Kiểm tra token đăng nhập', 'Backend tìm token trong danh sách phienDangNhap, xem còn hạn không, rồi đọc lại tài khoản trong database.',
      { by: 'Express, trước handler /api/devices', hl: ['async function timNguoiDung', 'phienDangNhap.find', 'phien.hetHan', 'db.timTaiKhoanTheoId', 'req.user = await'],
        in: ['http', 'Header', 'Authorization: Bearer 9c41f0...'], out: mem(k === 'user' ? 'req.user = { id: 2, role: "user" }' : 'req.user = { id: 1, role: "admin" }'),
        v: { 'user.id': k === 'user' ? 2 : 1, 'user.role': k === 'user' ? '"user"' : '"admin"' } }),
  ];
  if (k === 'user') {
    s.push(S('be', 'be_guard', 'Không phải quản trị viên: trả lỗi 403', 'Kiểm tra quyền nằm ở backend nên dù có tự gửi request bằng công cụ khác cũng bị chặn. Đây là phân quyền của R10.',
      { by: 'Express, sau yeuCauDangNhap()', hl: ['req.user.role !== \'admin\'', 'status(403)'], in: mem('req.user.role = "user"'),
        out: ['http', 'HTTP response', '403 {"error":"Chỉ quản trị viên được làm việc này"}'], mv: ['http', -1, '403'], v: { 'req.user.role': '"user"', status: 403 }, set: { btn: 'Lỗi 403' }, end: 'err' }));
    return s;
  }
  s.push(S('be', 'be_device', 'Kiểm tra mã và xem đã có chưa', 'Mã chỉ gồm chữ, số, dấu - và _. Backend tìm trong mảng thietBi đang giữ trong RAM.',
    { by: 'Express, sau yeuCauQuanTri()', hl: ['const id = String', 'test(id)', 'timThietBi(id)) {'].concat(k === 'dup' ? ['status(409)'] : []),
      in: ['http', 'Nội dung', '{"deviceId":"esp01"}'], out: mem(k === 'dup' ? 'timThietBi("esp01") có kết quả' : 'mã hợp lệ, chưa tồn tại'), v: { id: '"esp01"', 'thietBi.length': k === 'dup' ? 1 : 0 } }));
  if (k === 'dup') {
    s.push(S('be', 'be_device', 'Trả lỗi 409: mã đã tồn tại', 'Không cho hai thiết bị trùng mã, vì bản tin MQTT của thiết bị chỉ phân biệt bằng mã trong topic.',
      { by: 'Express', hl: ['status(409)'], out: ['http', 'HTTP response', '409 {"error":"Mã thiết bị đã tồn tại"}'], mv: ['http', -1, '409'], v: { status: 409 }, set: { btn: 'Lỗi 409' }, end: 'err' }));
    return s;
  }
  s.push(
    S('db', 'db_sql', 'Lưu thiết bị vào bảng devices', 'Thiết bị mới có trạng thái offline, cấu hình tưới mặc định ngưỡng 35 %, bơm 5 giây.',
      { by: 'db.themThietBi()', hl: ['INSERT INTO devices'], in: mem('id = "esp01", name = "Chậu cỏ mèo"'), out: ['sql', 'Bản ghi devices', 'esp01 | Chậu cỏ mèo | offline'],
        mv: ['sql', 1, 'INSERT esp01'], v: { $1: '"esp01"', $2: '"Chậu cỏ mèo"' }, set: { dbL: 'devices', db: 'esp01 · offline' } }),
    S('be', 'be_device', 'Báo cho mọi trình duyệt đang mở', 'guiTatCaThietBi() gửi danh sách thiết bị mới qua WebSocket, nên trang của mọi người dùng tự có thiết bị này trong ô chọn.',
      { by: 'Handler /api/devices', hl: ['guiTatCaThietBi()', 'res.json(timThietBi(id))'], out: ['ws', 'WebSocket: devices', '[{"deviceId":"esp01","online":false,...}]'],
        mv: ['http', -1, 'devices (WebSocket)', 'ws'], v: { 'thietBi.length': 1 } }),
    S('ui', 'app_device', 'Bảng thiết bị hiện esp01 (offline)', 'Thiết bị chờ ESP32-S3 nối broker (NV2). Từ giờ backend mới xử lý bản tin có mã esp01 (R5).',
      { by: 'socket.on("devices")', hl: ['function veBangThietBi', 'offline</span>'], in: ['ws', 'Danh sách', 'esp01 offline'], out: ['', 'Màn hình', 'esp01 | Chậu cỏ mèo | offline'],
        set: { btn: 'Khai báo thiết bị', ui2: 'esp01 · offline' }, end: 'ok' }),
  );
  return s;
}

/* ---------------- NV2: Lắp mạch, nạp chương trình, khởi động ---------------- */
NVS.push({ id: 2, t: 'Lắp mạch, nạp chương trình, khởi động', g: 'Thiết lập và cấu hình', actor: 'Người lắp đặt', cond: 'Có mã thiết bị từ NV1 và tài khoản MQTT', req: ['R1'],
  init: { uiName: 'Giao diện web', ui1: 'admin (quản trị viên)', ui2: 'esp01 · offline', btn: null, esp: 'chưa chạy', ar: 'chưa chạy', br: 'backend', lcd1: '', lcd2: '', dht: '—', soil: '—', db: 'esp01 · offline', dbL: 'devices' },
  sc: [
    { name: 'Bình thường', steps: () => nv2('ok') },
    { name: 'Sai mật khẩu MQTT', steps: () => nv2('pass') },
    { name: 'Chưa khai báo thiết bị', steps: () => nv2('nodev') },
  ] });
function nv2(k) {
  const s = [
    S('ar', 'ar_setup', 'Arduino khởi động: tắt relay trước', 'Chân D7 được đặt mức TẮT trước khi thành ngõ ra, nên bơm không giật lúc cấp điện. Arduino làm I2C slave địa chỉ 0x08.',
      { by: 'Sau khi nạp code, bo tự chạy setup()', hl: ['digitalWrite(CHAN_RELAY, MUC_TAT_BOM)', 'pinMode(CHAN_RELAY', 'Wire.begin(DIA_CHI_I2C)', 'Wire.onReceive', 'Wire.onRequest'], out: ['gpio', 'Chân D7', 'HIGH (relay hở)'],
        v: { CHAN_RELAY: 7, 'I2C addr': '0x08' }, set: { ar: 'HIGH (bơm tắt)' } }),
    S('esp', 'esp_setup', 'ESP32-S3 khởi động, đọc Wi-Fi đã lưu', 'Lần đầu chưa có gì trong bộ nhớ (boNho) nên lấy mạng ghi trong secrets.h. LCD báo đang nối Wi-Fi.',
      { by: 'ESP32 tự chạy setup()', hl: ['Wire1.begin', 'inDong(0, "Dang noi WiFi..."', 'boNho.getString("ssid"', '  noiWifi();'], in: ['', 'secrets.h', 'WIFI_SSID = "Redmi"'],
        out: mem('tenWifi = "Redmi"'), v: { tenWifi: '"Redmi"', dangPhatAP: 'false' }, set: { esp: 'đang nối Wi-Fi', lcd1: 'Dang noi WiFi...', lcd2: '' } }),
    S('esp', 'esp_net', 'Vào được Wi-Fi', 'giuKetNoiWifi() thấy đã nối được. Từ đây loop() bắt đầu thử nối broker.',
      { by: 'loop()', hl: ['WiFi.status() == WL_CONNECTED'], out: mem('IP = 192.168.43.57'), v: { 'WiFi.status()': 'WL_CONNECTED', dangMatWifi: 'false' }, set: { esp: 'Wi-Fi OK · Redmi' } }),
    S('esp', 'esp_conn', 'Nối broker qua TLS bằng tài khoản esp01', 'ESP32 kiểm tra chứng chỉ của broker (ca_cert.h), gửi tài khoản esp01 và đăng ký Last Will "offline" để broker tự báo khi thiết bị rớt mạng.',
      { by: 'loop(), 3 giây thử một lần', hl: ['mqtt.connect(', 'MQTT_USER, MQTT_PASS', 'TOPIC_STATUS, 1, true, "offline"'],
        out: ['mqtt', 'CONNECT (TLS 8883)', 'clientId=esp01-a1b2c3\nuser=esp01\nwill: .../status = "offline"'], mv: ['mq2', 1, 'CONNECT (TLS)'],
        v: { MQTT_HOST: '"p5033cc0...emqxsl.com"', MQTT_USER: '"esp01"', keepAlive: 15 } }),
  ];
  if (k === 'pass') {
    s.push(S('br', 'broker', 'Broker từ chối: sai tài khoản', 'EMQX không cho kết nối ẩn danh và kiểm tra mật khẩu. PubSubClient trả mã 4, ESP32 in "loi, ma 4" và 3 giây sau thử lại.',
      { by: 'EMQX tự xử lý', hl: ['1. Kiểm tra kết nối', 'esp01       ESP32-S3'], in: ['mqtt', 'CONNECT', 'user=esp01, pass sai'], out: ['mqtt', 'CONNACK', 'Bad username or password'],
        mv: ['mq2', -1, 'CONNACK: từ chối'], v: { 'mqtt.state()': 4 }, set: { esp: 'loi, ma 4', lcd1: 'MQTT: offline' }, end: 'err' }));
    return s;
  }
  s.push(
    S('br', 'broker', 'Broker nhận kết nối, ghi nhớ Last Will', 'Tài khoản đúng nên broker chấp nhận. Từ giờ broker theo dõi keepalive của esp01.',
      { by: 'EMQX tự xử lý', hl: ['1. Kiểm tra kết nối', 'Last Will của esp01'], in: ['mqtt', 'CONNECT', 'user=esp01'], out: ['mqtt', 'CONNACK', 'accepted'],
        mv: ['mq2', -1, 'CONNACK OK'], v: { client: '"esp01-a1b2c3"', will: '"offline"' }, set: { br: 'esp01, backend' } }),
    S('esp', 'esp_conn', 'Báo online, đăng ký nhận lệnh', '"online" được gửi kèm cờ retained, nên ai nối broker sau cũng biết ngay thiết bị đang chạy. ESP32 subscribe hai topic lệnh.',
      { by: 'noiMqtt()', hl: ['publish(TOPIC_STATUS, "online"', 'subscribe(TOPIC_PUMP_SET', 'subscribe(TOPIC_WIFI_SET', 'guiTrangThaiBom("")'],
        out: ['mqtt', `${PRE}/status`, '"online" (retained)'], mv: ['mq2', 1, 'status: online'], v: { TOPIC_STATUS: `"${PRE}/status"` }, set: { esp: 'online · Redmi', lcd1: 'MQTT: online', lcd2: '27.5C D45% OFF', dht: '27.5 °C · 70 %', soil: '45 %' } }),
    S('br', 'broker', 'Broker chuyển "online" tới backend', 'Backend đã subscribe tuoicay-hoang/+/# nên nhận mọi topic của mọi thiết bị.',
      { by: 'EMQX tự xử lý', hl: ['backend   tuoicay-hoang/+/#', 'status = "online"'], in: ['mqtt', 'Từ esp01', '"online"'], out: ['mqtt', 'Đến backend', '"online"'], mv: ['mq1', -1, 'online'] }),
  );
  if (k === 'nodev') {
    s.push(S('be', 'be_msg', 'Backend bỏ qua: esp01 chưa được khai báo', 'Mã esp01 không có trong bảng devices nên bản tin bị bỏ. Trên web không thấy thiết bị dù ESP32 đã online. Cách sửa: làm NV1 trước.',
      { by: "client.on('message')", hl: ['if (!tb)'], in: ['mqtt', 'Topic', `${PRE}/status`], out: mem('timThietBi("esp01") = undefined → return'), v: { id: '"esp01"', tb: 'undefined' }, end: 'err' }));
    return s;
  }
  s.push(
    S('be', 'be_msg', 'Backend ghi trạng thái online', 'Backend tách mã thiết bị từ topic, thấy esp01 đã khai báo, cập nhật trạng thái và thời điểm thấy lần cuối.',
      { by: "client.on('message')", hl: ['loaiTin === \'status\'', 'chuoi === \'online\'', 'db.luuTrangThaiMang', 'guiThietBi(tb)'], in: ['mqtt', 'Topic', `${PRE}/status = "online"`],
        out: ['sql', 'UPDATE devices', "status = 'online', last_seen = now()"], mv: ['sql', 1, 'UPDATE online'], v: { id: '"esp01"', name: '"status"', online: 'true' }, set: { db: 'esp01 · online' } }),
    S('ui', 'app_socket', 'Trang web chuyển sang online', 'Backend đẩy sự kiện device qua WebSocket, huy hiệu đổi sang xanh mà không cần tải lại trang.',
      { by: "socket.on('device')", hl: ['socket.on(\'device\'', 'veLaiTatCa()'], in: ['ws', 'device', '{"deviceId":"esp01","online":true}'], mv: ['http', -1, 'device: online', 'ws'],
        out: ['', 'Màn hình', 'Thiết bị: online'], set: { ui2: 'esp01 · online' }, end: 'ok' }),
  );
  return s;
}

/* ---------------- NV3: Cấu hình Wi-Fi tại chỗ qua AP ---------------- */
NVS.push({ id: 3, t: 'Cấu hình Wi-Fi tại chỗ qua AP', g: 'Thiết lập và cấu hình', actor: 'Người lắp đặt', cond: 'ESP32-S3 không vào được mạng trong 60 giây', req: ['R8'],
  init: { uiName: 'Điện thoại', ui1: 'Người lắp đặt', ui2: 'chưa nối', btn: null, esp: 'mất Wi-Fi Redmi', espL: 'Wi-Fi', lcd1: 'WiFi: mat song', lcd2: '27.5C D45% OFF', br: 'backend', be: '—' },
  sc: [
    { name: 'Bình thường', steps: () => nv3('ok') },
    { name: 'Nhập sai mật khẩu', steps: () => nv3('bad') },
    { name: 'Không ai cấu hình trong 5 phút', steps: () => nv3('idle') },
  ] });
function nv3(k) {
  const s = [
    S('esp', 'esp_net', 'Mất Wi-Fi: 10 giây thử lại một lần', 'Router Redmi tắt hoặc đổi mật khẩu. ESP32 ghi lại lúc mất mạng (lucMatWifi) và cứ 10 giây gọi WiFi.begin() một lần.',
      { by: 'loop()', hl: ['if (!dangMatWifi)', 'lanThuWifi >= THU_LAI_WIFI', 'WiFi.begin('], out: mem('lucMatWifi = 120000'), v: { 'WiFi.status()': 'WL_DISCONNECTED', 'đã mất': '10 s, 20 s, ...' } }),
    S('esp', 'esp_net', 'Đủ 60 giây: bật chế độ AP', 'Mất liên tục 60 giây thì ESP32 tự phát mạng riêng, để người lắp đặt cấu hình mà không cần nạp lại code (R8).',
      { by: 'loop()', hl: ['lucMatWifi >= MAT_WIFI_TOI_DA', 'phatMangCauHinh()'], out: mem('millis() - lucMatWifi = 60012'), v: { 'millis() - lucMatWifi': 60012 } }),
    S('esp', 'esp_ap', 'Phát mạng TuoiCay-esp01, LCD hướng dẫn', 'Chế độ AP_STA: vừa phát mạng cho điện thoại vào, vừa quét được các mạng xung quanh. Ngay sau đó LCD hiện tên mạng và địa chỉ trang.',
      { by: 'giuKetNoiWifi()', hl: ['WIFI_AP_STA', 'WiFi.softAP(TEN_AP', 'web.begin()', 'dangPhatAP = true'], out: ['', 'Mạng Wi-Fi mới', 'TuoiCay-esp01 (mật khẩu AP_PASS)'],
        v: { dangPhatAP: 'true', 'IP của AP': '192.168.4.1' }, set: { esp: 'AP: TuoiCay-esp01', lcd1: 'AP:TuoiCay-esp01', lcd2: 'Mo 192.168.4.1' } }),
  ];
  if (k === 'idle') {
    s.push(S('esp', 'esp_net', '5 phút không ai cấu hình: thử lại mạng cũ', 'Có thể router chỉ tạm tắt. ESP32 tắt AP và thử lại Redmi. Nếu vẫn không được, 60 giây sau AP lại bật.',
      { by: 'loop() → xuLyMangCauHinh()', hl: ['AP_TOI_DA', '  noiWifi();'], out: mem('dangPhatAP = false, WiFi.begin("Redmi")'),
        v: { 'millis() - lucPhatAP': 300004, dangPhatAP: 'false' }, set: { esp: 'thử lại Redmi', lcd1: 'WiFi: mat song', lcd2: '27.5C D45% OFF' }, end: 'err' }));
    return s;
  }
  s.push(
    S('ui', 'esp_ap', 'Điện thoại nối mạng AP, mở 192.168.4.1', 'Người lắp đặt vào Cài đặt Wi-Fi của điện thoại, chọn TuoiCay-esp01, rồi mở trình duyệt.',
      { by: 'Người lắp đặt', hl: ['void trangCauHinh'], out: ['http', 'HTTP qua Wi-Fi AP', 'GET http://192.168.4.1/'], mv: ['ap', 1, 'GET /'], set: { ui1: 'Đã nối TuoiCay-esp01', ui2: 'mở 192.168.4.1' } }),
    S('esp', 'esp_ap', 'Quét mạng, trả trang cấu hình', 'ESP32 quét các mạng xung quanh và đưa vào danh sách gợi ý của ô nhập tên mạng.',
      { by: 'web.handleClient()', hl: ['WiFi.scanNetworks()', 'html +=', 'web.send(200'], in: ['http', 'Request', 'GET /'], out: ['http', 'HTML', 'Form: Mạng Wi-Fi [Lab2, Redmi, ...], Mật khẩu'],
        mv: ['ap', -1, 'Trang cấu hình'], v: { soMang: 4, 'WiFi.SSID(0)': '"Lab2"' } }),
    S('ui', 'esp_ap', 'Chọn mạng Lab2, nhập mật khẩu, bấm lưu', k === 'bad' ? 'Người lắp đặt gõ nhầm mật khẩu.' : 'Form gửi tên và mật khẩu mạng mới về ESP32 qua mạng AP, không qua Internet.',
      { by: 'Người lắp đặt', hl: ['void luuCauHinh'], out: ['http', 'HTTP request', 'POST /save\nssid=Lab2&pass=' + (k === 'bad' ? 'sai123456' : '••••••••')], mv: ['ap', 1, 'POST /save'], set: { ui2: 'đã gửi Lab2' } }),
    S('esp', 'esp_ap', 'Lưu mạng mới vào bộ nhớ trong', 'Mạng mới được ghi vào bộ nhớ trong nên lần khởi động sau vẫn dùng được. ESP32 trả trang "Đã lưu" trước, sau đó mới tắt AP.',
      { by: 'web.handleClient()', hl: ['web.arg("ssid")', 'luuWifi(ten', 'daLuuWifi = true'], in: ['http', 'Form', 'ssid=Lab2'], out: mem('boNho: ssid = "Lab2"'),
        mv: ['ap', -1, 'Đã lưu'], v: { ssid: '"Lab2"', daLuuWifi: 'true' }, set: { ui2: 'Đã lưu Lab2' } }),
    S('esp', 'esp_net', 'Tắt AP, nối mạng Lab2', 'xuLyMangCauHinh() thấy daLuuWifi = true thì chờ 1,5 giây cho trang gửi xong, tắt AP rồi gọi noiWifi() với mạng mới.',
      { by: 'loop()', hl: ['if (daLuuWifi ||'], out: mem('WiFi.begin("Lab2", ...)'), v: { dangPhatAP: 'false', tenWifi: '"Lab2"' }, set: { esp: 'nối Lab2...', lcd1: 'WiFi: mat song', lcd2: '27.5C D45% OFF', ui1: 'AP đã tắt', ui2: '' } }),
  );
  if (k === 'bad') {
    s.push(S('esp', 'esp_net', 'Sai mật khẩu: 60 giây sau AP bật lại', 'Lab2 từ chối nên ESP32 lại đếm 60 giây mất mạng, rồi phát TuoiCay-esp01 lần nữa để người lắp đặt nhập lại.',
      { by: 'loop()', hl: ['lucMatWifi >= MAT_WIFI_TOI_DA', 'phatMangCauHinh()'], out: mem('phatMangCauHinh()'), v: { 'WiFi.status()': 'WL_CONNECT_FAILED' }, set: { esp: 'AP: TuoiCay-esp01', lcd1: 'AP:TuoiCay-esp01', lcd2: 'Mo 192.168.4.1' }, end: 'err' }));
    return s;
  }
  s.push(S('esp', 'esp_conn', 'Vào được Lab2, nối lại broker, báo online', 'Có Internet trở lại nên loop() nối broker qua TLS, gửi status "online". Backend và trang web thấy thiết bị online.',
    { by: 'loop()', hl: ['mqtt.connect(', 'publish(TOPIC_STATUS, "online"'], out: ['mqtt', `${PRE}/status`, '"online"'], mv: ['mq2', 1, 'online'],
      v: { tenWifi: '"Lab2"' }, set: { esp: 'online · Lab2', lcd1: 'MQTT: online' }, end: 'ok' }));
  return s;
}

/* ---------------- NV4: Đổi Wi-Fi từ xa qua web ---------------- */
NVS.push({ id: 4, t: 'Đổi Wi-Fi từ xa qua web', g: 'Thiết lập và cấu hình', actor: 'Quản trị viên', cond: 'Thiết bị đang online ở mạng cũ Redmi', req: ['R7'],
  init: { ui1: 'admin (quản trị viên)', ui2: 'Mạng hiện tại: Redmi', btn: 'Đổi Wi-Fi' },
  sc: [
    { name: 'Bình thường', steps: () => nv4('ok') },
    { name: 'Mật khẩu mạng mới sai', steps: () => nv4('bad') },
    { name: 'Bơm đang chạy', steps: () => nv4('pump') },
    { name: 'Thiết bị mất điện giữa chừng', steps: () => nv4('dead') },
  ] });
function nv4(k) {
  const s = [
    S('ui', 'app_wifi', 'Quản trị viên nhập mạng mới Lab2', 'Ô mật khẩu được xóa ngay sau khi gửi. Trình duyệt không nói chuyện với ESP32 mà chỉ gửi tới backend.',
      { by: 'Trình duyệt, sự kiện submit', hl: ['lay(\'wifiForm\').onsubmit', '/wifi\'', 'ssid: lay('], in: ['', 'Ô nhập', 'Lab2 / ••••••••'],
        out: ['http', 'HTTP request', 'POST /api/devices/esp01/wifi\n{"ssid":"Lab2","pass":"..."}'], mv: ['http', 1, 'POST /wifi'], v: { ssid: '"Lab2"' }, set: { btn: 'Đang đổi...' } }),
    S('be', 'be_wifi', 'Kiểm tra quyền, tạo mã yêu cầu', 'Chỉ quản trị viên được đổi Wi-Fi (yeuCauQuanTri). Thiết bị phải đang online thì lệnh mới tới được.',
      { by: 'Express, sau yeuCauDangNhap(), yeuCauQuanTri()', hl: ['auth.yeuCauQuanTri', '!tb.online', 'taoMaLenh(\'w\')'], in: ['http', 'Nội dung', '{"ssid":"Lab2"}'],
        out: mem(`maLenh = "${WCMD}"`), v: { 'req.user.role': '"admin"', online: 'true', maLenh: `"${WCMD}"` } }),
    S('db', 'db_sql', 'Ghi yêu cầu, không lưu mật khẩu', 'Bảng wifi_requests không có cột mật khẩu. Mật khẩu chỉ đi qua MQTT có mã hóa TLS rồi biến mất khỏi backend.',
      { by: 'db.themYeuCauWifi()', hl: ['INSERT INTO wifi_requests'], out: ['sql', 'Bản ghi wifi_requests', `${WCMD} | esp01 | admin | Lab2 | pending`], mv: ['sql', 1, 'INSERT pending'],
        set: { dbL: 'wifi_requests', db: `${WCMD} pending` } }),
    S('be', 'be_wifi', 'Gửi wifi/set, hẹn giờ 90 giây', 'Bản tin không giữ lại (retain false) vì có mật khẩu. Backend trả ngay mã lệnh cho trình duyệt.',
      { by: 'guiLenhWifi()', hl: ['setTimeout(hetGioLenhWifi', 'guiMqtt(tb, \'wifi/set\'', 'res.json({ cmdId: maLenh })'], out: ['mqtt', `${PRE}/wifi/set`, `{"cmdId":"${WCMD}","ssid":"Lab2","pass":"..."}`],
        mv: ['mq1', 1, 'wifi/set'], v: { CHO_WIFI: 90000, retain: 'false' }, set: { beL: 'Hẹn giờ 90 giây', be: 'đang chạy', ui2: 'Đang chờ thiết bị (≤ 90 s)' } }),
    S('br', 'broker', 'Broker chuyển lệnh tới esp01', 'esp01 đã subscribe tuoicay-hoang/esp01/wifi/set khi nối broker.',
      { by: 'EMQX tự xử lý', hl: ['esp01     tuoicay-hoang/esp01/wifi/set'], in: ['mqtt', 'Từ backend', 'wifi/set'], out: ['mqtt', 'Đến esp01', 'wifi/set'], mv: ['mq2', 1, 'wifi/set'] }),
  ];
  if (k === 'dead') {
    s.push(
      S('esp', 'hw', 'ESP32 mất điện, không xử lý được lệnh', 'Không có ai gửi wifi/result. Broker phát Last Will "offline" sau khoảng 22 giây.',
        { by: 'Sự cố', hl: [], set: { esp: 'mất điện', lcd1: '', lcd2: '' } }),
      S('be', 'be_wres', 'Đủ 90 giây: ghi timeout, báo trang web', 'hetGioLenhWifi() tự chạy, thấy lệnh vẫn trong danh sách chờ nên báo quá giờ. Trang web báo không đổi được.',
        { by: 'setTimeout 90 giây', hl: ['async function hetGioLenhWifi', 'db.ghiKetQuaWifi', 'io.emit(\'wifiResult\''], out: ['ws', 'wifiResult', '{"ok":false,"reason":"Quá 90 giây không nhận được kết quả"}'],
          mv: ['http', -1, 'wifiResult: timeout', 'ws'], set: { be: 'hết giờ', db: `${WCMD} timeout`, ui2: 'Không đổi được: quá 90 giây', btn: 'Đổi Wi-Fi' }, end: 'err' }),
    );
    return s;
  }
  s.push(S('esp', 'esp_msg', 'ESP32 nhận lệnh, để loop() xử lý', 'Callback chỉ ghi nhớ lệnh (coLenhWifi = true) rồi thoát ngay, vì đổi mạng mất tới 40 giây, không được làm trong callback của MQTT.',
    { by: 'loop() → mqtt.loop()', hl: ['TOPIC_WIFI_SET', 'coLenhWifi = true'], in: ['mqtt', 'Payload', '{"cmdId":"' + WCMD + '","ssid":"Lab2",...}'], out: mem('coLenhWifi = true'), v: { tenWifiMoi: '"Lab2"' } }));
  if (k === 'pump') {
    s.push(
      S('esp', 'esp_wifi', 'Từ chối vì bơm đang chạy', 'Nếu đổi mạng lúc này, lệnh tắt bơm có thể không tới. ESP32 giữ mạng cũ và báo lý do.',
        { by: 'loop()', hl: ['if (bomDangChay())', 'Bom dang chay'], in: mem('trangThaiBom = 1'), out: mem('doiWifiThanhCong = false'), v: { trangThaiBom: 1 }, set: { pump: 'CHẠY', pumpOn: 1, ar: 'LOW (bơm chạy)' } }),
      S('esp', 'esp_wifi', 'Gửi wifi/result ok = false', 'Vẫn đang nối broker nên ESP32 gửi kết quả ngay.',
        { by: 'loop()', hl: ['void guiKetQuaWifi', 'TOPIC_WIFI_RESULT'], out: ['mqtt', `${PRE}/wifi/result`, '{"ok":false,"reason":"Bom dang chay, hay tat bom truoc"}'], mv: ['mq2', -1, 'wifi/result: false'] }),
      S('be', 'be_wres', 'Backend ghi failed, báo trang web', 'Lệnh được lấy khỏi danh sách chờ. Quản trị viên tắt bơm rồi gửi lại.',
        { by: "client.on('message')", hl: ['async function xuLyKetQuaWifi', '\'failed\', tin.reason', 'io.emit(\'wifiResult\''], mv: ['mq1', -1, 'wifi/result'], out: ['ws', 'wifiResult', '{"ok":false}'],
          set: { be: 'xong', db: `${WCMD} failed`, ui2: 'Không đổi được: bơm đang chạy', btn: 'Đổi Wi-Fi' }, end: 'err' }),
    );
    return s;
  }
  const ok = k === 'ok';
  s.push(
    S('esp', 'esp_wifi', 'Báo offline, thử mạng Lab2 tối đa 20 giây', 'ESP32 gửi "offline" trước khi ngắt MQTT để web không tưởng thiết bị còn nghe lệnh.',
      { by: 'loop()', hl: ['publish(TOPIC_STATUS, "offline"', 'mqtt.disconnect()', 'thuNoiWifi(tenWifiMoi'], out: ['mqtt', `${PRE}/status`, '"offline"'], mv: ['mq2', -1, 'status: offline'],
        v: { tenWifiMoi: '"Lab2"', 'tối đa': '20 giây' }, set: { esp: 'thử Lab2...', lcd1: 'Dang doi WiFi...', ui2: 'Thiết bị offline (đang đổi mạng)' } }),
    ok ? S('esp', 'esp_wifi', 'Vào được Lab2: lưu vào bộ nhớ trong', 'Mạng mới chỉ được lưu khi đã vào được, nên không bao giờ lưu nhầm một mạng hỏng.',
      { by: 'loop()', hl: ['doiWifiThanhCong = true', 'luuWifi(tenWifiMoi'], out: mem('boNho: ssid = "Lab2"'), v: { doiWifiThanhCong: 'true' }, set: { esp: 'Wi-Fi OK · Lab2' } })
       : S('esp', 'esp_wifi', 'Không vào được Lab2: quay về Redmi', 'Sau 20 giây vẫn thất bại, ESP32 nối lại mạng cũ. Mạng mới không được lưu (R7).',
      { by: 'loop()', hl: ['  } else {', 'thuNoiWifi(tenWifi,', 'da quay ve mang cu'], out: mem('tenWifi vẫn là "Redmi"'), v: { doiWifiThanhCong: 'false', tenWifi: '"Redmi"' }, set: { esp: 'Wi-Fi OK · Redmi' } }),
    S('esp', 'esp_wifi', 'Nối lại broker, gửi wifi/result', 'loop() tự nối lại broker. Nối được rồi thì guiKetQuaWifi() gửi kết quả.',
      { by: 'loop()', hl: ['void guiKetQuaWifi', 'TOPIC_WIFI_RESULT'], out: ['mqtt', `${PRE}/wifi/result`, `{"cmdId":"${WCMD}","ok":${ok},"ssid":"Lab2"${ok ? '' : ',"reason":"...quay ve mang cu"'}}`],
        mv: ['mq2', -1, 'wifi/result'], set: { esp: 'online · ' + (ok ? 'Lab2' : 'Redmi'), lcd1: 'MQTT: online' } }),
    S('br', 'broker', 'Broker chuyển kết quả tới backend', 'Cùng lúc đó bản tin status "online" cũng tới backend.',
      { by: 'EMQX tự xử lý', hl: ['backend   tuoicay-hoang/+/#'], mv: ['mq1', -1, 'wifi/result'] }),
    S('be', 'be_wres', ok ? 'Backend lưu mạng mới, báo web' : 'Backend ghi failed, báo web', ok ? 'Cột wifi_ssid của thiết bị đổi sang Lab2. Lệnh được lấy khỏi danh sách chờ.' : 'Lý do thất bại được ghi vào cột reason trong bảng wifi_requests.',
      { by: "client.on('message')", hl: ['async function xuLyKetQuaWifi', ok ? 'db.luuTenWifi' : '\'failed\', tin.reason', 'lenhWifiDangCho.filter', 'db.ghiKetQuaWifi'],
        out: ['sql', 'UPDATE', ok ? `wifi_requests: ${WCMD} → ok\ndevices: wifi_ssid → Lab2` : `wifi_requests: ${WCMD} → failed`], mv: ['sql', 1, ok ? 'UPDATE ok' : 'UPDATE failed'],
        set: { be: 'xong', db: `${WCMD} ${ok ? 'ok' : 'failed'}` } }),
    S('ui', 'app_wifi', ok ? 'Web báo: Đã chuyển sang mạng "Lab2"' : 'Web báo: Không đổi được', 'Sự kiện wifiResult tới qua WebSocket.',
      { by: "socket.on('wifiResult')", hl: ['socket.on(\'wifiResult\'', 'hienThongBao'], in: ['ws', 'wifiResult', `{"ok":${ok}}`], mv: ['http', -1, 'wifiResult', 'ws'],
        set: { ui2: ok ? 'Mạng hiện tại: Lab2' : 'Không đổi được, vẫn ở Redmi', btn: 'Đổi Wi-Fi' }, end: ok ? 'ok' : 'err' }),
  );
  return s;
}

/* ---------------- NV5: Quản lý tài khoản và phân quyền ---------------- */
NVS.push({ id: 5, t: 'Quản lý tài khoản và phân quyền', g: 'Thiết lập và cấu hình', actor: 'Quản trị viên', cond: 'Đã đăng nhập', req: ['R10'],
  init: { ui1: 'admin (quản trị viên)', ui2: 'Tab Quản trị · Tài khoản', btn: 'Thêm tài khoản' },
  sc: [
    { name: 'Thêm tài khoản người dùng', steps: () => nv5('add') },
    { name: 'Khóa tài khoản', steps: () => nv5('lock') },
    { name: 'Gỡ quyền admin cuối cùng', steps: () => nv5('last') },
  ] });
function nv5(k) {
  if (k === 'add') return [
    S('ui', 'app_user', 'Nhập tài khoản mới "lam", vai trò người dùng', 'Mật khẩu chỉ đi qua HTTPS tới backend.',
      { by: 'Trình duyệt, sự kiện submit', hl: ['lay(\'userForm\').onsubmit', 'goiAPI(\'POST\', \'/api/users\''], out: ['http', 'HTTP request', 'POST /api/users\n{"username":"lam","password":"...","role":"user"}'], mv: ['http', 1, 'POST /api/users'], set: { btn: 'Đang gửi...' } }),
    S('be', 'be_guard', 'Chỉ quản trị viên được thêm tài khoản', 'yeuCauDangNhap() kiểm tra token, yeuCauQuanTri() kiểm tra vai trò.',
      { by: 'Express', hl: ['async function yeuCauDangNhap', 'function yeuCauQuanTri'], out: mem('req.user.role = "admin"'), v: { 'req.user.role': '"admin"' } }),
    S('be', 'be_auth', 'Băm mật khẩu bằng scrypt kèm muối', 'Muối ngẫu nhiên làm hai người cùng mật khẩu vẫn ra hai giá trị băm khác nhau. CSDL không giữ mật khẩu gốc.',
      { by: "app.post('/api/users')", hl: ['function bamMatKhau', 'randomBytes(16)', 'scryptSync(matKhau, muoi, 64)', 'muoi + \':\' + bam'], in: mem('matKhau = "123456"'),
        out: mem('"9f2c...e1:5ab0...7d"'), v: { muoi: '"9f2c4b...e1"', 'bam.length': 128 } }),
    S('db', 'db_sql', 'Lưu tài khoản mới', 'Cột role chỉ nhận admin hoặc user, cột active mặc định true.',
      { by: 'db.themTaiKhoan()', hl: ['INSERT INTO users'], out: ['sql', 'Bản ghi users', 'lam | 9f2c...:5ab0... | user | true'], mv: ['sql', 1, 'INSERT lam'], set: { dbL: 'users', db: 'admin, hoang, lam' } }),
    S('ui', 'app_user', 'Bảng tài khoản có thêm "lam"', 'Backend trả lại danh sách tài khoản, không kèm giá trị băm.',
      { by: 'goiAPI() trả kết quả', hl: ['veBangTaiKhoan(await'], in: ['http', 'HTTP response', '[{"username":"lam","role":"user","active":true},...]'], mv: ['http', -1, '200 danh sách'], set: { btn: 'Thêm tài khoản', ui2: '3 tài khoản' }, end: 'ok' }),
  ];
  if (k === 'lock') return [
    S('ui', 'app_user', 'Bỏ tích "Hoạt động" của tài khoản lam', 'Thay đổi được gửi ngay khi bỏ tích.',
      { by: 'Sự kiện change', hl: ['async function suaTaiKhoan', '\'PATCH\''], out: ['http', 'HTTP request', 'PATCH /api/users/3\n{"active":false}'], mv: ['http', 1, 'PATCH {"active":false}'] }),
    S('be', 'be_users', 'Kiểm tra rồi cập nhật', 'lam không phải quản trị viên nên khóa được.',
      { by: 'Express, sau yeuCauQuanTri()', hl: ['app.patch(\'/api/users/:id\'', 'laQuanTriCuoi', 'db.khoaHoacMoTaiKhoan'], out: mem('user.role = "user" → khóa được'), v: { 'user.role': '"user"', laQuanTriCuoi: 'false' } }),
    S('db', 'db_sql', 'Ghi active = false', '',
      { by: 'db.khoaHoacMoTaiKhoan()', hl: ['UPDATE users SET active'], out: ['sql', 'UPDATE users', 'lam: active → false'], mv: ['sql', 1, 'UPDATE lam'], set: { dbL: 'users', db: 'lam: bị khóa' } }),
    S('be', 'be_guard', 'Lần gọi sau của lam bị từ chối ngay', 'Token của lam vẫn còn hạn, nhưng timNguoiDung() đọc lại tài khoản mỗi lần nên thấy active = false và trả 401. Khóa có hiệu lực ngay, không phải chờ token hết hạn.',
      { by: 'Request tiếp theo của lam', hl: ['db.timTaiKhoanTheoId', '!user.active', 'status(401)'], in: ['http', 'Request của lam', 'GET /api/devices + token cũ'], out: ['http', 'HTTP response', '401 Chưa đăng nhập hoặc phiên đã hết hạn'],
        mv: ['http', -1, '401 cho lam'], v: { 'user.active': 'false' }, end: 'ok' }),
  ];
  return [
    S('ui', 'app_user', 'Đổi quyền admin của chính mình thành người dùng', 'Hệ thống chỉ có một quản trị viên đang hoạt động.',
      { by: 'Sự kiện change', hl: ['async function suaTaiKhoan', '\'PATCH\''], out: ['http', 'HTTP request', 'PATCH /api/users/1\n{"role":"user"}'], mv: ['http', 1, 'PATCH {"role":"user"}'] }),
    S('be', 'be_users', 'Chặn: phải còn ít nhất một quản trị viên', 'Nếu cho đổi, không ai còn quyền quản lý tài khoản, khai báo thiết bị hay đổi Wi-Fi.',
      { by: 'Express, sau yeuCauQuanTri()', hl: ['laQuanTriCuoi', 'const soQuanTri', 'Phải còn ít nhất một'], out: ['http', 'HTTP response', '400 Phải còn ít nhất một quản trị viên đang hoạt động'],
        mv: ['http', -1, '400'], v: { laQuanTriCuoi: 'true', soQuanTri: 1 } }),
    S('ui', 'app_user', 'Web báo lỗi, bảng trở lại giá trị cũ', '',
      { by: 'catch trong suaTaiKhoan()', hl: ['hienThongBao(\'userMsg\', loi.message, true)'], set: { ui2: 'Lỗi: phải còn 1 quản trị viên' }, end: 'err' }),
  ];
}

/* ---------------- NV6: Đăng nhập ---------------- */
NVS.push({ id: 6, t: 'Đăng nhập', g: 'Vận hành', actor: 'Người dùng, quản trị viên', cond: 'Đã có tài khoản', req: ['R10'],
  init: { ui1: 'Chưa đăng nhập', ui2: 'Trang đăng nhập', btn: 'Đăng nhập', dbL: 'users', db: 'admin, hoang' },
  sc: [
    { name: 'Đúng mật khẩu', steps: () => nv6('ok') },
    { name: 'Sai mật khẩu', steps: () => nv6('bad') },
    { name: 'Tài khoản bị khóa', steps: () => nv6('lock') },
  ] });
function nv6(k) {
  const dung = k !== 'bad';
  const s = [
    S('ui', 'app_login', 'Nhập tên và mật khẩu, bấm Đăng nhập', 'preventDefault() để trang không tải lại, rồi gửi bằng goiAPI().',
      { by: 'Trình duyệt, sự kiện submit', hl: ["lay('loginForm').onsubmit", 'preventDefault', "goiAPI('POST', '/api/login'"], in: ['', 'Ô nhập', 'hoang / ••••••'],
        out: ['http', 'HTTP request', 'POST /api/login\n{"username":"hoang","password":"..."}'], mv: ['http', 1, 'POST /api/login'], set: { btn: 'Đang kiểm tra...' } }),
    S('db', 'db_sql', 'Tìm tài khoản theo tên', 'Tên được đưa vào chỗ $1 chứ không ghép vào câu lệnh, nên không chèn được SQL lạ.',
      { by: 'db.timTaiKhoanTheoTen()', hl: ['SELECT * FROM users WHERE username'], out: ['sql', 'Kết quả', `id 2 | hoang | 9f2c...:5ab0... | user | ${k !== 'lock'}`], mv: ['sql', 1, 'SELECT hoang'], v: { $1: '"hoang"' } }),
    S('be', 'be_auth', 'So mật khẩu với chuỗi băm', 'Băm mật khẩu vừa nhập với đúng muối đã lưu, rồi so hai chuỗi. Database không có mật khẩu gốc.',
      { by: "app.post('/api/login')", hl: ['function kiemTraMatKhau', 'scryptSync(matKhau, muoi, 64)', 'return bam === bamDaLuu'], in: mem('mật khẩu vừa nhập + password_hash'),
        out: mem('kiemTraMatKhau() = ' + dung), v: { muoi: '"9f2c4b...e1"', 'bam === bamDaLuu': String(dung) } }),
  ];
  if (k !== 'ok') {
    const loi = dung ? 'Tài khoản đã bị khoá' : 'Sai tên đăng nhập hoặc mật khẩu';
    s.push(
      S('be', 'be_login', dung ? 'Tài khoản đã bị khóa: trả 401' : 'Sai mật khẩu: trả 401', dung ? 'Quản trị viên đã bỏ tích "Hoạt động" của tài khoản này (NV5).' : 'Thông báo không nói sai tên hay sai mật khẩu, để người ngoài không dò được tên tài khoản nào có thật.',
        { by: 'Express', hl: [dung ? 'if (!user.active)' : 'if (!user || !auth.kiemTraMatKhau', loi], out: ['http', 'HTTP response', '401 ' + loi], mv: ['http', -1, '401'], v: { 'user.active': String(k !== 'lock') } }),
      S('ui', 'app_login', 'Trang báo lỗi dưới nút đăng nhập', '', { by: 'catch', hl: ["hienChu('loginMsg', loi.message)"], set: { btn: 'Đăng nhập', ui2: loi }, end: 'err' }),
    );
    return s;
  }
  s.push(
    S('be', 'be_auth', 'Phát thẻ đăng nhập (token), hạn 12 giờ', 'Token là chuỗi ngẫu nhiên. Backend ghi thẻ và mã tài khoản vào danh sách phienDangNhap trong RAM, nên backend khởi động lại thì phải đăng nhập lại.',
      { by: "app.post('/api/login')", hl: ['function taoToken', 'randomBytes(32)', 'phienDangNhap.push'], out: ['http', 'HTTP response', '200 {"token":"9c41f0...","user":{"username":"hoang","role":"user"}}'],
        mv: ['http', -1, '200 token'], v: { userId: 2, hetHan: '+12 giờ', 'phienDangNhap.length': 1 } }),
    S('ui', 'app_login', 'Lưu token, mở Dashboard', 'xoaManHinhCu() xóa dữ liệu của phiên trước, nên người đăng nhập sau không thấy màn hình của người trước.',
      { by: 'goiAPI() trả kết quả', hl: ['token = ketQua.token', "localStorage.setItem('token'", '  xoaManHinhCu();', 'moWebSocket()'], out: mem('token = "9c41f0..."'), set: { ui1: 'hoang (người dùng)', ui2: 'Dashboard', btn: null } }),
    S('be', 'be_io', 'Mở WebSocket kèm token, nhận dữ liệu', 'WebSocket cũng phải qua kiểm tra token. Hợp lệ thì backend gửi ngay danh sách thiết bị.',
      { by: 'Socket.IO khi có kết nối mới', hl: ['io.use(', 'auth.timNguoiDung', "socket.emit('devices'"], in: ['ws', 'Handshake', 'auth: { token }'], out: ['ws', 'devices', '[{"deviceId":"esp01","online":true,"soil":45,...}]'],
        mv: ['http', -1, 'devices (WebSocket)', 'ws'], set: { ui2: 'Đất 45 % · bơm TẮT' }, end: 'ok' }),
  );
  return s;
}

/* ---------------- NV7: Thu thập, truyền và lưu số đo ---------------- */
NVS.push({ id: 7, t: 'Thu thập, truyền và lưu số đo', g: 'Vận hành', actor: 'Hệ thống, tự chạy mỗi 5 giây', cond: 'Thiết bị đã kết nối broker', req: ['R1', 'R5'],
  init: { btn: null, dbL: 'readings', db: '…' },
  sc: [
    { name: 'Bình thường', steps: () => nv7('ok') },
    { name: 'DHT11 lỗi', steps: () => nv7('dht') },
    { name: 'Cảm biến đất đứt dây', steps: () => nv7('soil') },
  ] });
function nv7(k) {
  const d = k !== 'dht', o = k !== 'soil';
  const khung = `[${d ? '27, 5, 70' : '255, 255, 255'}, ${o ? 32 : 255}, 0]`;
  const temp = d ? '27.5' : 'null', hum = d ? '70' : 'null', soil = o ? '32' : 'null';
  const json = `{"temp":${temp},"hum":${hum},"soil":${soil},"pump":0,"ssid":"Redmi"}`;
  return [
    S('soil', 'hw', 'Cảm biến đất: điện áp ở chân AO', o ? 'Đất khá khô nên điện trở giữa hai que lớn, điện áp AO cao.' : 'Dây AO bị đứt nên số đọc trôi lên sát 1023.',
      { by: 'Phần cứng', hl: ['Cảm biến đất FC-28', o ? 'Đất càng ướt' : 'Đứt dây AO'], out: ['gpio', 'Chân A0', o ? '≈ 3,9 V' : 'trôi, ≈ 5 V'], mv: ['soil', 1, o ? 'A0 ≈ 3,9 V' : 'A0 trôi'], set: { soil: o ? '32 %' : 'đứt dây' } }),
    S('ar', 'ar_loop', 'Arduino đọc cảm biến đất (5 giây một lần)', 'Chỉ cấp điện cho que đo trong lúc đo để que đỡ bị ăn mòn. ' + (o ? 'Số đọc 792 đổi ra 32 %.' : 'Số đọc 1023 lớn hơn 1020 nên hàm trả 255, nghĩa là lỗi.'),
      { by: 'loop() → docCamBien()', hl: ['millis() - lanDoCuoi >= CHU_KY_DO', 'int doAmDat = docDoAmDat()', 'analogRead(CHAN_DAT)', o ? 'return constrain' : 'soDoc > 1020'], in: ['gpio', 'A0', o ? 'soDoc = 792' : 'soDoc = 1023'],
        out: mem('doAmDat = ' + (o ? 32 : 255)), v: { soDoc: o ? 792 : 1023, doAmDat: o ? 32 : 255 } }),
    S('dht', 'hw', 'DHT11 gửi nhiệt độ và độ ẩm', d ? 'DHT11 trả 40 bit qua một dây ở D2.' : 'Dây DATA lỏng, thư viện không đọc được nên trả NaN ("không phải số").',
      { by: 'Phần cứng', hl: ['DHT11  (chân DATA', d ? 'Gửi 40 bit' : 'trả về NaN'], out: ['gpio', 'Chân D2', d ? '27,5 °C, 70 %' : 'NaN'], mv: ['dht', 1, d ? '27,5 °C 70 %' : 'NaN'], set: { dht: d ? '27.5 °C · 70 %' : 'NaN (lỗi)' } }),
    S('ar', 'ar_loop', 'Kiểm tra rồi cất vào mảng 5 byte (R1)', (d ? 'Mỗi byte chỉ chứa số nguyên 0–255, nên 27,5 được tách thành 27 và 5. ' : 'DHT11 lỗi nên ba byte đầu giữ số 255. ') + 'Số 255 nghĩa là "cảm biến lỗi", vì không số đo nào lên tới 255.',
      { by: 'loop() → docCamBien()', hl: ['if (!isnan(nhietDo)'].concat(d ? ['int nhan10', 'phanNguyen = nhan10 / 10', 'phanLe = nhan10 % 10'] : ['byte phanNguyen = LOI', 'byte phanLe = LOI', 'byte doAm = LOI'], ['soLieu[0]', 'soLieu[1]', 'soLieu[2]', 'soLieu[3]']),
        in: mem(`nhietDo = ${d ? 27.5 : 'NaN'}, doAmKK = ${d ? 70 : 'NaN'}, doAmDat = ${o ? 32 : 255}`), out: mem('soLieu = ' + khung), v: d ? { nhan10: 275, phanNguyen: 27, phanLe: 5, doAm: 70 } : { phanNguyen: 255, phanLe: 255, doAm: 255 } }),
    S('esp', 'esp_read', 'ESP32 hỏi, Arduino trả 5 byte qua I2C', 'ESP32 là master nên chủ động hỏi mỗi giây. Phía Arduino, hàm traSoLieu() tự chạy và gửi mảng soLieu.',
      { by: 'loop(), mỗi 1 giây', hl: ['requestFrom(DIA_CHI_ARDUINO, 5)', 'dhtTot = (phanNguyen != LOI)', 'datTot = (dat != LOI)'].concat(d ? ['nhietDo = phanNguyen + phanLe / 10.0'] : []), in: ['i2c', 'I2C, 5 byte', khung],
        out: mem(`dhtTot = ${d}, datTot = ${o}`), mv: ['i2c', -1, khung], v: { nhietDo: d ? '27 + 5/10 = 27.5' : '(giữ cũ)', doAmDat: o ? 32 : '(giữ cũ)' },
        set: { lcd2: d && o ? '27.5C D32% OFF' : (!d ? 'Loi DHT D32%' : '27.5C Dat:Loi') } }),
    S('esp', 'esp_read', 'Gửi JSON lên topic sensor (5 giây một lần)', 'Số lỗi được gửi là null, số còn lại vẫn gửi bình thường.',
      { by: 'loop(), mỗi 5 giây', hl: ['void guiSoDo', d ? 'tin["temp"] = nhietDo' : 'tin["temp"] = nullptr', o ? 'tin["soil"] = doAmDat' : 'tin["soil"] = nullptr', 'guiTin(TOPIC_SENSOR'],
        out: ['mqtt', `${PRE}/sensor`, json], mv: ['mq2', 1, 'sensor'], v: { TOPIC_SENSOR: `"${PRE}/sensor"` } }),
    S('br', 'broker', 'Broker chuyển bản tin tới backend', '',
      { by: 'EMQX tự xử lý', hl: ['backend   tuoicay-hoang/+/#'], in: ['mqtt', 'Từ esp01', 'sensor'], out: ['mqtt', 'Đến backend', 'sensor'], mv: ['mq1', -1, 'sensor'] }),
    S('be', 'be_sensor', 'Backend kiểm tra lại rồi ghi vào RAM', 'Số không hợp lệ hoặc ngoài khoảng cho phép thì thành null, đồng thời bật cờ lỗi để web cảnh báo.',
      { by: "client.on('message')", hl: ['kiemTraSoDo(tin.temp', 'kiemTraSoDo(tin.hum', 'kiemTraSoDo(tin.soil', 'tb.soil = doAmDat', 'tb.tempErr', 'tb.soilErr'], in: ['mqtt', 'Payload', json], out: mem(`tb.temp = ${temp}, tb.soil = ${soil}`),
        v: { nhietDo: temp, doAmKK: hum, doAmDat: soil, 'tb.tempErr': String(!d), 'tb.soilErr': String(!o) } }),
    S('be', 'be_sensor', 'Đẩy số đo tới trang web', 'Đẩy xuống web trước rồi mới ghi database, nên database chậm cũng không làm web chậm.',
      { by: 'xuLySoDo()', hl: ['  guiThietBi(tb);'], out: ['ws', 'device', `{"deviceId":"esp01","temp":${temp},"soil":${soil},...}`], mv: ['http', -1, 'device (WebSocket)', 'ws'], set: { ui2: o ? 'Đất 32 % · bơm TẮT' : 'Đất -- · cảm biến lỗi' } }),
    S('db', 'db_sql', 'Lưu bản ghi kèm mã thiết bị và thời gian (R5)', 'Database tự điền thời gian vào cột recorded_at. Số lỗi lưu là NULL, và AVG() bỏ qua NULL nên không làm sai giá trị trung bình. ' + (o ? 'Sau đó backend xét tưới tự động (xem mục TT).' : 'Đất lỗi nên không tưới tự động theo số sai.'),
      { by: 'db.luuSoDo()', hl: ['INSERT INTO readings'], out: ['sql', 'Bản ghi readings', `esp01 | ${d ? 27.5 : 'NULL'} | ${d ? 70 : 'NULL'} | ${o ? 32 : 'NULL'} | 21:40:05`], mv: ['sql', 1, 'INSERT reading'],
        v: { $1: '"esp01"', $2: temp, $3: hum, $4: soil }, set: { db: `esp01 · ${o ? '32 %' : 'NULL'}` }, end: d && o ? 'ok' : 'err' }),
  ];
}

/* ---------------- NV8: Theo dõi dữ liệu thời gian thực ---------------- */
NVS.push({ id: 8, t: 'Theo dõi dữ liệu thời gian thực', g: 'Vận hành', actor: 'Người dùng', cond: 'Đã đăng nhập', req: ['R2', 'R3'],
  init: { btn: null, ui2: 'Dashboard' },
  sc: [
    { name: 'Bình thường', steps: () => nv8('ok') },
    { name: 'Token hết hạn', steps: () => nv8('exp') },
  ] });
function nv8(k) {
  const s = [
    S('ui', 'app_socket', 'Mở WebSocket kèm token', 'WebSocket là kết nối giữ mở hai chiều. Backend muốn gửi gì thì gửi ngay, trình duyệt không phải hỏi liên tục.',
      { by: 'vaoTrangChinh() sau khi đăng nhập', hl: ['io(DIA_CHI_BACKEND'], out: ['ws', 'Handshake', 'auth: { token: "9c41f0..." }'], mv: ['http', 1, 'WebSocket + token', 'ws'] }),
    S('be', 'be_io', 'Kiểm tra token của WebSocket', k === 'exp' ? 'Token quá 12 giờ nên timNguoiDung() trả null.' : 'Token hợp lệ, kết nối được nhận.',
      { by: 'Socket.IO', hl: ['io.use(', 'auth.timNguoiDung', k === 'exp' ? 'new Error(\'unauthorized\')' : '  next();'], out: mem('user = ' + (k === 'exp' ? 'null' : '{ role: "user" }')), v: { 'phien.hetHan < Date.now()': String(k === 'exp') } }),
  ];
  if (k === 'exp') {
    s.push(
      S('be', 'be_io', 'Từ chối kết nối: unauthorized', '', { by: 'Socket.IO', hl: ['new Error(\'unauthorized\')'], out: ['ws', 'connect_error', 'unauthorized'], mv: ['http', -1, 'unauthorized', 'ws'] }),
      S('ui', 'app_socket', 'Trang tự đăng xuất, về màn đăng nhập', 'Người dùng phải đăng nhập lại để có token mới.',
        { by: "socket.on('connect_error')", hl: ['loi.message === \'unauthorized\'', 'dangXuat('], set: { ui1: 'Chưa đăng nhập', ui2: 'Phiên đăng nhập đã hết hạn' }, end: 'err' }),
    );
    return s;
  }
  s.push(
    S('be', 'be_io', 'Gửi ngay trạng thái mọi thiết bị', 'Người dùng thấy dữ liệu ngay khi mở trang, không phải chờ bản tin kế tiếp.',
      { by: "io.on('connection')", hl: ['socket.emit(\'devices\', thietBi)'], out: ['ws', 'devices', '[{"deviceId":"esp01","online":true,"soil":45,"temp":27.5,...}]'], mv: ['http', -1, 'devices', 'ws'] }),
    S('ui', 'app_render', 'Vẽ Dashboard và cảnh báo (R3)', 'Huy hiệu online, ô số đo, khung cảnh báo nếu offline, mất số đo 30 giây hoặc cảm biến lỗi.',
      { by: "socket.on('devices') → veLaiTatCa()", hl: ['function veCanhBao', '!tb.online', 'function veSoDo', 'hienChu(\'soil\''], in: ['ws', 'devices', 'online: true, soil: 45'], out: ['', 'Màn hình', 'Thiết bị: online · Đất 45 %'], set: { ui2: 'Đất 45 % · online' } }),
    S('esp', 'esp_read', '5 giây sau, ESP32 gửi số đo mới', 'Lặp lại NV7: Arduino đo, ESP32 gửi JSON lên broker.',
      { by: 'loop()', hl: ['guiTin(TOPIC_SENSOR'], out: ['mqtt', `${PRE}/sensor`, '{"temp":27.6,"hum":69,"soil":44,...}'], mv: ['mq2', 1, 'sensor'], set: { soil: '44 %', dht: '27.6 °C · 69 %', lcd2: '27.6C D44% OFF' } }),
    S('br', 'broker', 'Broker chuyển tới backend', '', { by: 'EMQX tự xử lý', hl: ['backend   tuoicay-hoang/+/#'], mv: ['mq1', -1, 'sensor'] }),
    S('be', 'be_sensor', 'Backend đẩy ngay qua WebSocket rồi lưu', 'Không chờ ai hỏi: có bản tin là đẩy. Từ lúc ESP32 gửi tới lúc web đổi số thường dưới 1 giây, đạt R2 (≤ 2 giây).',
      { by: 'xuLySoDo()', hl: ['db.luuSoDo', '  guiThietBi(tb);'], out: ['ws', 'device', '{"soil":44,"temp":27.6,...}'], mv: ['http', -1, 'device', 'ws'] }),
    S('ui', 'app_socket', 'Ô số đo tự cập nhật', 'Trang không tải lại. Biểu đồ ở tab Analytics thì bấm "Xem" để cập nhật.',
      { by: "socket.on('device')", hl: ['socket.on(\'device\''], in: ['ws', 'device', 'soil: 44'], out: ['', 'Màn hình', 'Đất 44 % · 27,6 °C'], set: { ui2: 'Đất 44 % · online' }, end: 'ok' }),
  );
  return s;
}

/* ---------------- NV9: Bật/tắt bơm và nhận phản hồi ---------------- */
NVS.push({ id: 9, t: 'Bật/tắt bơm và nhận phản hồi', g: 'Vận hành', actor: 'Người dùng', cond: 'Đã đăng nhập', req: ['R4'],
  input: { id: 'cmd', label: 'Lệnh', opts: [['1', 'Bật bơm'], ['0', 'Tắt bơm']] },
  init: {},
  sc: [
    { name: 'Bình thường', steps: (v) => nv9(v, 'ok') },
    { name: 'Thiết bị offline', steps: (v) => nv9(v, 'off') },
    { name: 'Đang ở chế độ tự động', steps: (v) => nv9(v, 'auto') },
    { name: 'Token hết hạn', steps: (v) => nv9(v, 'tok') },
    { name: 'ESP32 mất điện sau khi nhận lệnh', steps: (v) => nv9(v, 'dead') },
    { name: 'Đứt dây I2C', steps: (v) => nv9(v, 'i2c') },
  ] });
function nv9init(v) { return v === '0' ? { btn: 'Tắt bơm', ui2: 'Đất 45 % · bơm CHẠY', pump: 'CHẠY', pumpOn: 1, ar: 'LOW (bơm chạy)', lcd1: 'Dang tuoi cay...', lcd2: 'Bom: DANG CHAY' } : {}; }
function nv9(v, k) {
  const on = v === '1', st = on ? 1 : 0, verb = on ? 'bật' : 'tắt', lv = on ? 'LOW' : 'HIGH', nut = on ? 'Bật bơm' : 'Tắt bơm';
  const json = `{"cmdId":"${CMD}","state":${st}}`;
  const tuChoi = (loi) => S('ui', 'app_pump', 'Web báo lỗi, mở lại nút', '', { by: 'catch', hl: ['dangChoBom = false;                           //', "hienThongBao('pumpMsg', loi.message, true)"], set: { btn: nut, ui2: 'Lỗi: ' + loi }, end: 'err' });
  const s = [
    S('ui', 'app_pump', `Bấm "${nut}", khóa nút`, 'Nút bị khóa ngay để không bấm được 2 lần. Bơm thật chưa có gì thay đổi.',
      { by: 'Trình duyệt, sự kiện click', hl: ["lay('pumpBtn').onclick", 'const muonBat', 'dangChoBom = true', "'Đã gửi lệnh"], in: ['', 'Sự kiện', 'click'], out: mem(`muonBat = ${on}`),
        v: { 'tb.pump': on ? 0 : 1, muonBat: String(on), dangChoBom: 'true' }, set: { btn: 'Đang gửi...', ui2: 'Đã gửi lệnh, chờ phản hồi' } }),
    S('ui', 'app_api', 'Gửi HTTPS kèm token tới backend', 'Trình duyệt chỉ nói chuyện với backend, không nối broker nên không cần biết tài khoản MQTT.',
      { by: "lay('pumpBtn').onclick", hl: ["'Bearer ' + token", 'JSON.stringify(duLieu)', 'await fetch(DIA_CHI_BACKEND'], out: ['http', 'HTTP request', `POST /api/devices/esp01/pump\nAuthorization: Bearer 9c41f0...\n{"on":${on}}`],
        mv: ['http', 1, `POST {"on":${on}}`], v: { duongDan: '"/api/devices/esp01/pump"' } }),
  ];
  if (k === 'tok') {
    s.push(
      S('be', 'be_guard', 'Token hết hạn: trả 401', 'Kiểm tra đăng nhập phải nằm ở backend, vì ai cũng có thể tự tạo yêu cầu mà không qua giao diện.',
        { by: 'Express, trước khi vào /pump', hl: ['phien.hetHan < Date.now()', 'status(401)'], out: ['http', 'HTTP response', '401 Chưa đăng nhập hoặc phiên đã hết hạn'], mv: ['http', -1, '401'], v: { 'phien.hetHan < Date.now()': 'true' } }),
      S('ui', 'app_api', 'Trang tự đăng xuất', '', { by: 'goiAPI()', hl: ['traLoi.status === 401', 'dangXuat('], set: { ui1: 'Chưa đăng nhập', ui2: 'Phiên đăng nhập đã hết hạn', btn: null }, end: 'err' }),
    );
    return s;
  }
  s.push(S('be', 'be_guard', 'Kiểm tra token', 'Tìm thẻ trong danh sách phienDangNhap: có thẻ, còn hạn, tài khoản còn hoạt động thì cho qua.',
    { by: 'Express, trước khi vào /pump', hl: ['async function yeuCauDangNhap', 'phienDangNhap.find', 'req.user = await timNguoiDung'], in: ['http', 'Header', 'Authorization: Bearer 9c41f0...'], out: mem('req.user = { id: 2, username: "hoang", role: "user" }'), v: { 'req.user.id': 2 } }));
  if (k === 'off' || k === 'auto') {
    const f = k === 'off';
    s.push(S('be', 'be_pump', f ? 'Thiết bị offline: trả 503' : 'Đang tự động: trả 409', f ? 'Gửi lệnh lúc này không ai nhận. Trả lỗi ngay thay vì để người dùng chờ 5 giây.' : 'Tưới tay và tưới tự động không chạy cùng lúc, để hai bên không tranh nhau điều khiển bơm.',
      { by: 'Express, sau yeuCauDangNhap()', hl: f ? ['if (!tb.online)', 'Thiết bị đang offline'] : ['if (tb.auto)', 'status(409)'], out: ['http', 'HTTP response', f ? '503 Thiết bị đang offline, lệnh sẽ không tới' : '409 Đang ở chế độ tự động'], mv: ['http', -1, f ? '503' : '409'], v: f ? { 'tb.online': 'false' } : { 'tb.auto': 'true' } }),
    tuChoi(f ? 'thiết bị offline' : 'đang tưới tự động'));
    return s;
  }
  s.push(
    S('be', 'be_pump', 'Kiểm tra thiết bị, gọi guiLenhBom()', 'Broker đã nối, thiết bị online, không ở chế độ tự động.',
      { by: 'Express, sau yeuCauDangNhap()', hl: ['if (!mqttDaNoi)', 'if (!tb.online)', 'if (tb.auto)', 'await guiLenhBom('], in: ['http', 'Nội dung', `{"on":${on}}`], out: mem(`trangThai = ${st}`), v: { mqttDaNoi: 'true', 'tb.online': 'true', 'tb.auto': 'false', trangThai: st } }),
    S('db', 'db_sql', 'Lưu lệnh với trạng thái pending', 'Lưu trước khi gửi, để khi phản hồi về thì database đã có lệnh đó mà cập nhật.',
      { by: 'db.themLenhBom()', hl: ['INSERT INTO pump_commands'], out: ['sql', 'Bản ghi pump_commands', `${CMD} | esp01 | hoang | ${st} | web | pending`], mv: ['sql', 1, 'INSERT pending'],
        v: { maLenh: `"${CMD}"`, trangThai: st, nguon: '"web"' }, set: { dbL: 'pump_commands', db: `${CMD} pending` } }),
    S('be', 'be_send', 'Gửi pump/set rồi hẹn giờ 5 giây', 'Lệnh được ghi vào danh sách lenhBomDangCho. Mã lệnh đi theo suốt đường đi để ghép đúng phản hồi. Backend không cần biết IP của ESP32, chỉ cần tên topic.',
      { by: 'guiLenhBom()', hl: ["const maLenh = taoMaLenh('p')", 'lenhBomDangCho.push', "guiMqtt(tb, 'pump/set'", 'setTimeout(hetGioLenhBom', 'client.publish(topic'], out: ['mqtt', `${PRE}/pump/set`, json], mv: ['mq1', 1, json],
        v: { maLenh: `"${CMD}"`, CHO_BOM: 5000, 'lenhBomDangCho.length': 1 }, set: { beL: 'Hẹn giờ 5 giây', be: 'đang chạy' } }),
    S('be', 'be_pump', 'Trả lời trình duyệt: đã gửi lệnh', 'Mới là "đã gửi", chưa phải "đã bơm". Nút vẫn khóa vì chưa ai xác nhận bơm đã đổi.',
      { by: 'Hàm xử lý /pump', hl: ['res.json({ cmdId: maLenh })'], out: ['http', 'HTTP response', `200 {"cmdId":"${CMD}"}`], mv: ['http', -1, '200 {"cmdId"}'], set: { ui2: 'Đang chờ thiết bị (≤ 5 s)' } }),
    S('br', 'broker', 'Broker chuyển lệnh tới esp01', 'Broker không hiểu nội dung, nó chỉ tra bảng đăng ký topic.',
      { by: 'EMQX tự xử lý', hl: ['esp01     tuoicay-hoang/esp01/pump/set'], in: ['mqtt', 'Từ backend', json], out: ['mqtt', 'Đến esp01', json], mv: ['mq2', 1, json] }),
  );
  if (k === 'dead') {
    s.push(
      S('esp', 'hw', 'ESP32 mất điện ngay lúc này', 'Lệnh tới nhưng không ai xử lý, không có pump/state gửi về.', { by: 'Sự cố', hl: [], set: { esp: 'mất điện', lcd1: '', lcd2: '' } }),
      S('be', 'be_send', 'Hết 5 giây, lệnh vẫn trong danh sách chờ: báo lỗi (R4)', 'hetGioLenhBom() tự chạy sau 5 giây. Lệnh còn trong lenhBomDangCho nghĩa là chưa có phản hồi.',
        { by: 'setTimeout 5 giây', hl: ['async function hetGioLenhBom', 'lenhBomDangCho.find', "'timeout', 'Quá 5 giây", "io.emit('pumpResult'"], out: ['ws', 'pumpResult', '{"ok":false,"error":"Quá 5 giây thiết bị không phản hồi"}'], mv: ['http', -1, 'pumpResult: lỗi', 'ws'], set: { be: 'hết giờ' } }),
      S('db', 'db_sql', 'Ghi timeout vào lịch sử', '', { by: 'db.ghiKetQuaLenhBom()', hl: ['UPDATE pump_commands SET status'], out: ['sql', 'UPDATE', `${CMD} → timeout`], mv: ['sql', 1, 'UPDATE timeout'], set: { db: `${CMD} timeout` } }),
      S('ui', 'app_pump', 'Web báo "Quá 5 giây thiết bị không phản hồi"', 'Nút mở lại theo trạng thái cũ. Khoảng 22 giây sau khi ESP32 im lặng, Last Will báo thiết bị offline (NV11).',
        { by: "socket.on('pumpResult')", hl: ["socket.on('pumpResult'", 'dangChoBom = false', "hienThongBao('pumpMsg', ketQua.error, true)"], in: ['ws', 'pumpResult', 'ok: false'], set: { btn: nut, ui2: 'Quá 5 giây thiết bị không phản hồi' }, end: 'err' }),
    );
    return s;
  }
  const hong = k === 'i2c', that = hong ? 1 - st : st;
  s.push(
    S('esp', 'esp_msg', 'ESP32 nhận và đọc JSON', 'Hàm này là callback: nhóm viết ra nhưng thư viện MQTT gọi nó khi có tin, nên loop() phải gọi mqtt.loop() thường xuyên.',
      { by: 'loop() → mqtt.loop()', hl: ['deserializeJson', 'String maLenh', 'tenTopic == TOPIC_PUMP_SET', on ? 'batBom()' : 'tatBom()'], in: ['mqtt', 'Payload', json], out: mem(`maLenh = "${CMD}", lenh = ${st}`), v: { maLenh: `"${CMD}"`, lenh: st } }),
    S('esp', 'esp_pump', hong ? `Gửi I2C thất bại cả ${on ? 3 : 30} lần` : 'Gửi 1 byte lệnh xuống Arduino qua I2C', hong ? 'Dây SDA bị tuột, endTransmission() trả lỗi. trangThaiBom giữ nguyên giá trị cũ.' : (on ? 'ESP32 ghi LCD trước khi bơm chạy, vì lúc bơm chạy dây I2C có thể bị nhiễu.' : 'Bơm đang chạy gây nhiễu nên lệnh tắt được thử tối đa 30 lần.'),
      { by: 'nhanTinMqtt()', hl: ['bool guiLenhI2C', 'Wire1.write(lenh)', 'endTransmission()'].concat(hong ? [on ? 'Khong gui duoc lenh BAT bom' : 'choTatBom = true'] : on ? ['if (guiLenhI2C(1))', 'trangThaiBom = 1'] : ['if (guiLenhI2C(0))', 'trangThaiBom = 0']),
        out: ['i2c', 'I2C ghi tới 0x08', `[${st}]`], mv: ['i2c', 1, hong ? `[${st}] ✗` : `[${st}]`], v: { 'endTransmission()': hong ? 'khác 0 (lỗi)' : 0, trangThaiBom: that },
        set: hong ? {} : (on ? { lcd1: 'Dang tuoi cay...', lcd2: 'Bom: DANG CHAY' } : {}) }),
  );
  if (!hong) s.push(
    S('ar', 'ar_setup', 'Arduino nhận lệnh trong hàm ngắt', 'Hàm ngắt chỉ ghi nhớ lệnh vào lenhMoi rồi thoát ngay. Việc đổi relay để loop() làm.',
      { by: 'Ngắt I2C (Wire.onReceive)', hl: ['void nhanLenh', 'Wire.read()', 'lenhMoi = lenh'], in: ['i2c', 'I2C', `[${st}]`], out: mem(`lenhMoi = ${st}`), v: { lenh: st, lenhMoi: st } }),
    S('ar', 'ar_loop', `Đổi chân D7 để ${verb} bơm`, on ? 'D7 xuống LOW, relay kích mức thấp nên tiếp điểm đóng, bơm có điện và đẩy nước lên chậu.' : 'D7 lên HIGH, relay hở, bơm mất điện.',
      { by: 'loop() → xuLyLenhBom()', hl: ['void xuLyLenhBom', 'byte lenh = lenhMoi', on ? 'MUC_BAT_BOM' : 'MUC_TAT_BOM', on ? 'soLieu[4] = 1' : 'soLieu[4] = 0'], out: ['gpio', 'Chân D7', lv], mv: ['relay', 1, `D7 = ${lv}`], v: { lenh: st, 'soLieu[4]': st },
        set: { ar: on ? 'LOW (bơm chạy)' : 'HIGH (bơm tắt)', pump: on ? 'CHẠY' : 'TẮT', pumpOn: st } }),
  );
  s.push(
    S('esp', 'esp_pump', 'Gửi pump/state cùng mã lệnh', hong ? 'ESP32 vẫn phản hồi đúng sự thật: bơm KHÔNG đổi.' : 'Phản hồi mang đúng mã lệnh và trạng thái bơm. Từ đây dữ liệu đi theo chiều ngược lại.',
      { by: 'nhanTinMqtt()', hl: ['void guiTrangThaiBom', 'tin["cmdId"]', 'tin["state"]', 'guiTin(TOPIC_PUMP_STATE'], out: ['mqtt', `${PRE}/pump/state`, `{"cmdId":"${CMD}","state":${that}}`], mv: ['mq2', -1, `state: ${that}`], v: { trangThaiBom: that } }),
    S('br', 'broker', 'Broker chuyển phản hồi tới backend', '', { by: 'EMQX tự xử lý', hl: ['backend   tuoicay-hoang/+/#'], mv: ['mq1', -1, 'pump/state'] }),
    S('be', 'be_state', hong ? 'Đúng mã lệnh nhưng sai trạng thái: thất bại' : 'Đúng mã lệnh, đúng trạng thái: thành công', (hong ? 'Thiết bị có trả lời nên không phải quá giờ, nhưng bơm không đổi. ' : 'Nhờ mã lệnh, backend biết phản hồi này thuộc lệnh nào dù nhiều người cùng bấm. ') + 'Lệnh được lấy khỏi danh sách chờ, nên khi đủ 5 giây hetGioLenhBom() không báo lỗi nữa.',
      { by: "client.on('message')", hl: ['lenhBomDangCho.find', 'lenhBomDangCho.filter', 'if (tin.state === lenh.trangThai)', hong ? "'failed'" : "baoKetQuaBom(lenh, 'ok'"], in: ['mqtt', 'Payload', `{"cmdId":"${CMD}","state":${that}}`], out: mem(`kết quả = ${hong ? 'failed' : 'ok'}`),
        v: { 'lenh.trangThai': st, 'tin.state': that, 'lenhBomDangCho.length': 0 }, set: { be: 'xong' } }),
    S('be', 'be_state', 'Báo kết quả cho trang web', 'baoKetQuaBom() gửi pumpResult, sau đó guiThietBi() gửi trạng thái mới của thiết bị.',
      { by: 'xuLyPhanHoiBom()', hl: ["io.emit('pumpResult'", '  guiThietBi(tb);'], out: ['ws', 'pumpResult', `{"cmdId":"${CMD}","ok":${!hong}}`], mv: ['http', -1, 'pumpResult + device', 'ws'] }),
    S('db', 'db_sql', 'Ghi kết quả vào lịch sử', '', { by: 'db.ghiKetQuaLenhBom()', hl: ['UPDATE pump_commands SET status'], out: ['sql', 'UPDATE', `${CMD} → ${hong ? 'failed' : 'ok'}`], mv: ['sql', 1, hong ? 'UPDATE failed' : 'UPDATE ok'], set: { db: `${CMD} ${hong ? 'failed' : 'ok'}` } }),
    S('ui', 'app_pump', hong ? 'Web báo lỗi: bơm không đổi trạng thái' : `Web báo "Thiết bị đã xác nhận", bơm ${on ? 'CHẠY' : 'TẮT'}`, hong ? 'Người dùng biết ngay để kiểm tra dây I2C.' : 'Chữ và nút chỉ đổi khi thiết bị xác nhận (R4).',
      { by: "socket.on('pumpResult')", hl: ["socket.on('pumpResult'", 'dangChoBom = false', hong ? "hienThongBao('pumpMsg', ketQua.error, true)" : 'Thiết bị đã xác nhận', 'function veMayBom'], in: ['ws', 'pumpResult', `ok: ${!hong}`],
        set: hong ? { btn: nut, ui2: 'Lỗi: bơm không đổi trạng thái' } : { btn: on ? 'Tắt bơm' : 'Bật bơm', ui2: `Đã xác nhận · bơm ${on ? 'CHẠY' : 'TẮT'}` }, end: hong ? 'err' : 'ok' }),
  );
  return s;
}

/* ---------------- NV10: Xem lịch sử và thống kê ---------------- */
NVS.push({ id: 10, t: 'Xem lịch sử và thống kê', g: 'Vận hành', actor: 'Người dùng', cond: 'Đã đăng nhập, đã có dữ liệu từ NV7', req: ['R6'],
  init: { btn: null, ui2: 'Tab Analytics', dbL: 'readings', db: '17 280 bản ghi/ngày' },
  sc: [
    { name: '24 giờ qua', steps: () => nv10('ok') },
    { name: 'Khoảng tự chọn sai', steps: () => nv10('bad') },
  ] });
function nv10(k) {
  const s = [
    S('ui', 'app_history', k === 'ok' ? 'Chọn "24 giờ qua", gửi yêu cầu' : 'Chọn "Từ" sau "Đến"', 'Thời điểm gửi dạng mili giây để không lệch múi giờ.',
      { by: 'Đổi ô Khoảng thời gian', hl: ['lay(\'range\').value) * 60000', '/history?from='], out: ['http', 'HTTP request', k === 'ok' ? 'GET /api/devices/esp01/history\n?from=1797700800000&to=1797787200000' : 'GET .../history?from=1797787200000&to=1797700800000'],
        mv: ['http', 1, 'GET /history'], set: { ui2: 'Đang tải...' } }),
    S('be', 'be_hist', k === 'ok' ? 'Kiểm tra khoảng thời gian, giới hạn 31 ngày' : 'Từ sau Đến: trả 400', '',
      { by: 'Express, sau yeuCauDangNhap()', hl: ['const den = Number', 'if (tu >= den)', k === 'ok' ? '31 * 24 * 3600000' : 'status(400)'], out: k === 'ok' ? mem('tu, den hợp lệ (24 giờ)') : ['http', 'HTTP response', '400 Thời điểm bắt đầu phải trước thời điểm kết thúc'],
        mv: k === 'ok' ? null : ['http', -1, '400'], v: { 'den - tu': k === 'ok' ? 86400000 : -86400000 } }),
  ];
  if (k === 'bad') { s.push(S('ui', 'app_history', 'Web báo lỗi khoảng thời gian', '', { by: 'taiLichSu()', hl: ['alert(loi.message)'], set: { ui2: 'Lỗi: khoảng thời gian sai' }, end: 'err' })); return s; }
  s.push(
    S('db', 'db_hist', 'Gộp số đo thành khoảng 300 điểm', '24 giờ có khoảng 17 000 bản ghi. Backend gộp theo khoảng 288 giây và lấy trung bình, biểu đồ vẫn mượt mà không phải gửi hết.',
      { by: 'db.laySoDoVeBieuDo()', hl: ['SELECT (floor(', 'AVG(soil)::float AS soil', 'GROUP BY 1'], out: ['sql', 'Kết quả', '300 dòng: ts | temp | hum | soil'], mv: ['sql', 1, 'SELECT ... GROUP BY'], v: { soGiay: 288 } }),
    S('db', 'db_hist', 'Tính thấp nhất, cao nhất, trung bình (R6)', 'AVG() bỏ qua NULL nên số đo lỗi không làm sai trung bình.',
      { by: 'db.layThongKe()', hl: ['MIN(soil)', 'COUNT(*)::int AS count'], out: ['sql', 'Kết quả', 'soil: 28 / 61 / 41 · temp: 24,1 / 31,8 / 27,6'], mv: ['sql', -1, 'stats'], v: { soilMin: 28, soilMax: 61, soilAvg: 41 } }),
    S('be', 'be_hist', 'Trả điểm biểu đồ, thống kê và lịch sử lệnh', '',
      { by: 'Hàm xử lý /history', hl: ['  res.json({'], out: ['http', 'HTTP response', '{"points":[...300],"stats":{...},"commands":[...20]}'], mv: ['http', -1, '200 dữ liệu'] }),
    S('ui', 'app_history', 'Vẽ biểu đồ và bảng thống kê', 'Ba đường: độ ẩm đất, nhiệt độ, độ ẩm không khí.',
      { by: 'taiLichSu()', hl: ['veBieuDo(', 'soilMinV', 'veLichSuBom('], in: ['http', 'Dữ liệu', '300 điểm'], set: { ui2: 'Đất 28–61 %, TB 41 %' }, end: 'ok' }),
  );
  return s;
}

/* ---------------- NV11: Phát hiện thiết bị offline ---------------- */
NVS.push({ id: 11, t: 'Phát hiện thiết bị offline', g: 'Xử lý sự cố', actor: 'Hệ thống', cond: 'Thiết bị đang hoạt động bình thường', req: ['R3'],
  init: { btn: 'Bật bơm', beL: 'Giám sát 5 giây', be: 'đang chạy', dbL: 'devices', db: 'esp01 · online' },
  sc: [
    { name: 'ESP32 mất điện', steps: () => nv11('power') },
    { name: 'Mất dây I2C, vẫn online', steps: () => nv11('i2c') },
  ] });
function nv11(k) {
  if (k === 'power') return [
    S('esp', 'hw', 'ESP32 mất điện đột ngột', 'Không kịp gửi gì. Broker chỉ thấy esp01 ngừng gửi gói keepalive.', { by: 'Sự cố', hl: [], set: { esp: 'mất điện', lcd1: '', lcd2: '' } }),
    S('br', 'broker', 'Quá 22 giây: broker phát Last Will', 'Keepalive 15 giây × 1,5 = 22 giây không nghe thấy gì, broker phát bản tin "offline" đã đăng ký từ NV2 và giữ lại (retained).',
      { by: 'EMQX tự xử lý', hl: ['3. Giữ bản tin retained', 'Last Will của esp01', 'keepalive 15 giây'], out: ['mqtt', `${PRE}/status`, '"offline" (retained)'], mv: ['mq1', -1, 'status: offline'], v: { 'im lặng': '22,5 giây' }, set: { br: 'backend' } }),
    S('be', 'be_msg', 'Backend ghi offline', '',
      { by: "client.on('message')", hl: ['loaiTin === \'status\'', 'chuoi === \'online\'', 'db.luuTrangThaiMang'], in: ['mqtt', 'Payload', '"offline"'], out: ['sql', 'UPDATE devices', "status = 'offline'"], mv: ['sql', 1, 'UPDATE offline'], set: { db: 'esp01 · offline' } }),
    S('be', 'be_io', 'Đẩy trạng thái mới tới trình duyệt', '', { by: 'guiThietBi()', hl: ['io.emit(\'device\', tb)'], out: ['ws', 'device', '{"deviceId":"esp01","online":false}'], mv: ['http', -1, 'device: offline', 'ws'] }),
    S('ui', 'app_render', 'Web báo OFFLINE, khóa nút bơm (R3)', 'Người dùng biết ngay lệnh bơm sẽ không tới, thay vì bấm rồi chờ.',
      { by: "socket.on('device') → veLaiTatCa()", hl: ['đang OFFLINE', 'disabled = !tb.online'], set: { ui2: 'Thiết bị esp01 đang OFFLINE', btn: 'Bật bơm (khóa)' }, end: 'ok' }),
  ];
  return [
    S('esp', 'esp_read', 'Đọc I2C lỗi 3 lần liên tiếp', 'Dây SDA tuột. ESP32 vẫn nối broker nên broker không phát Last Will, nhưng không còn số đo để gửi.',
      { by: 'loop(), mỗi 1 giây', hl: ['if (soByte != 5)', 'soLanLoiI2C >= 3'], mv: ['i2c', -1, '✗ không phản hồi'], v: { soLanLoiI2C: 3, arduinoTot: 'false' }, set: { lcd2: 'Mat ket noi I2C' } }),
    S('esp', 'esp_read', 'Không gửi số liệu cũ lên broker', 'Gửi lại số cũ sẽ làm backend tưởng đất vẫn như vậy. Thà không gửi.', { by: 'loop()', hl: ['if (!arduinoTot ||'], v: { arduinoTot: 'false' } }),
    S('be', 'be_watch', 'Quá 30 giây không có số đo: bật cờ noData', 'Bộ hẹn giờ 5 giây của backend phát hiện thiết bị online mà im lặng quá 30 giây.',
      { by: 'setInterval 5 giây', hl: ['KHONG_CO_SO_DO', 'tb.noData = true', 'guiThietBi(tb)'], out: ['ws', 'device', '{"online":true,"noData":true}'], mv: ['http', -1, 'device: noData', 'ws'], v: { 'Date.now() - lanCuoi': 31200 } }),
    S('ui', 'app_render', 'Web cảnh báo "Đã hơn 30 giây không nhận được số đo"', 'Thiết bị vẫn online nhưng người dùng biết số đang hiện là số cũ.',
      { by: 'veCanhBao()', hl: ['if (tb.noData)'], set: { ui2: 'Cảnh báo: 30 giây không có số đo' }, end: 'ok' }),
  ];
}

/* ---------------- NV12: Tự kết nối lại Wi-Fi và broker ---------------- */
NVS.push({ id: 12, t: 'Tự kết nối lại Wi-Fi và broker', g: 'Xử lý sự cố', actor: 'Hệ thống', cond: 'Bơm đang bật, thiết bị đang online', req: ['R9'],
  init: { btn: 'Tắt bơm', ui2: 'Bơm CHẠY', pump: 'CHẠY', pumpOn: 1, ar: 'LOW (bơm chạy)', lcd1: 'Dang tuoi cay...', lcd2: 'Bom: DANG CHAY' },
  sc: [
    { name: 'Mất Wi-Fi 40 giây', steps: () => nv12('wifi') },
    { name: 'Chỉ mất broker', steps: () => nv12('broker') },
  ] });
function nv12(k) {
  if (k === 'broker') return [
    S('esp', 'esp_loop', 'Kết nối broker bị ngắt, Wi-Fi vẫn còn', 'Ví dụ broker khởi động lại. mqtt.connected() trả false.', { by: 'loop()', hl: ['!mqtt.connected()'], v: { 'mqtt.connected()': 'false' }, set: { esp: 'mất broker', lcd1: 'MQTT: offline' } }),
    S('esp', 'esp_loop', '3 giây thử lại một lần (R9)', 'Không thử liên tục để không làm treo loop() và không dội broker.', { by: 'loop()', hl: ['millis() - lanThuMqtt >= THU_LAI_MQTT', 'noiMqtt()'], v: { lanThuMqtt: '+3000 ms' } }),
    S('esp', 'esp_conn', 'Nối lại được, báo online và trạng thái bơm', '', { by: 'loop()', hl: ['mqtt.connect(', 'publish(TOPIC_STATUS, "online"', 'guiTrangThaiBom("")'], out: ['mqtt', `${PRE}/status`, '"online"'], mv: ['mq2', 1, 'online'], set: { esp: 'online · Redmi', lcd1: 'MQTT: online' }, end: 'ok' }),
  ];
  return [
    S('esp', 'esp_net', 'Mất Wi-Fi giữa lúc bơm đang chạy', 'Lệnh tắt bơm từ web sẽ không tới được.', { by: 'loop()', hl: ['lucMatWifi = millis()'], v: { 'WiFi.status()': 'WL_DISCONNECTED' }, set: { esp: 'mất Wi-Fi', ui2: 'Bơm CHẠY · đang mất mạng' } }),
    S('br', 'broker', 'Sau 22 giây, broker báo offline', '', { by: 'EMQX tự xử lý', hl: ['Last Will của esp01'], mv: ['mq1', -1, 'status: offline'], set: { ui2: 'Thiết bị OFFLINE', br: 'backend' } }),
    S('esp', 'esp_net', 'ESP32 thử lại Wi-Fi mỗi 10 giây', '', { by: 'loop()', hl: ['lanThuWifi >= THU_LAI_WIFI', 'WiFi.begin('], v: { 'đã thử': '10 s, 20 s, 30 s' } }),
    S('ar', 'ar_loop', 'Arduino tự tắt bơm sau 60 giây', 'Lớp bảo vệ cuối nằm ngay trên Arduino, không phụ thuộc mạng: bơm không thể chạy mãi làm ngập chậu.',
      { by: 'loop()', hl: ['lucBatBom >= BOM_TOI_DA', '  tatBom();'], out: ['gpio', 'Chân D7', 'HIGH'], mv: ['relay', 1, 'D7 = HIGH'], v: { 'millis() - lucBatBom': 60003 }, set: { ar: 'HIGH (bơm tắt)', pump: 'TẮT', pumpOn: 0, lcd1: 'WiFi: mat song', lcd2: '27.5C D58% OFF' } }),
    S('esp', 'esp_net', 'Wi-Fi có lại, nối broker', 'Router bật lại sau 40 giây, chưa tới 60 giây nên ESP32 không mở AP.', { by: 'loop()', hl: ['WiFi.status() == WL_CONNECTED'], set: { esp: 'Wi-Fi OK · Redmi' } }),
    S('esp', 'esp_read', 'Thấy bơm đã tắt: gửi pump/state với cmdId rỗng', 'Byte bơm đọc từ Arduino khác trangThaiBom đang nhớ, nên ESP32 báo lên để web và CSDL biết sự thật.',
      { by: 'docArduino()', hl: ['bom != trangThaiBom', 'guiTrangThaiBom("")'], out: ['mqtt', `${PRE}/pump/state`, '{"cmdId":"","state":0}'], mv: ['mq2', -1, 'pump/state: 0'], set: { esp: 'online · Redmi', lcd1: 'MQTT: online' } }),
    S('be', 'be_state', 'Backend ghi lịch sử nguồn "thiết bị"', 'Mã lệnh rỗng nghĩa là không do lệnh nào. Lịch sử ghi "Thiết bị tự đổi".',
      { by: "client.on('message')", hl: ['tin.cmdId === \'\'', '\'device\', \'ok\''], mv: ['sql', 1, 'INSERT device'], set: { dbL: 'pump_commands', db: 'd81c… device ok' } }),
    S('ui', 'app_render', 'Web hiện online, bơm TẮT', '', { by: "socket.on('device')", hl: ['function veSoDo', 'function veMayBom'], mv: ['http', -1, 'device', 'ws'], set: { ui2: 'Đất 58 % · bơm TẮT', btn: 'Bật bơm' }, end: 'ok' }),
  ];
}

/* ---------------- NV13: Xử lý cảm biến lỗi ---------------- */
NVS.push({ id: 13, t: 'Xử lý cảm biến lỗi', g: 'Xử lý sự cố', actor: 'Hệ thống', cond: 'Thiết bị đang online', req: ['R1'],
  init: { btn: null, dbL: 'readings' },
  sc: [
    { name: 'DHT11 lỗi', steps: () => nv13('dht') },
    { name: 'Cảm biến đất lỗi', steps: () => nv13('soil') },
  ] });
function nv13(k) {
  const d = k === 'dht';
  const khung = d ? '[255, 255, 255, 45, 0]' : '[27, 5, 70, 255, 0]';
  return [
    S(d ? 'dht' : 'soil', 'hw', d ? 'Dây DATA của DHT11 bị lỏng' : 'Dây AO của cảm biến đất bị đứt', '', { by: 'Sự cố', hl: [d ? 'trả về NaN' : 'Đứt dây AO'], mv: [d ? 'dht' : 'soil', 1, d ? 'NaN' : 'A0 trôi'], set: d ? { dht: 'NaN (lỗi)' } : { soil: 'đứt dây' } }),
    S('ar', 'ar_loop', d ? 'isnan() phát hiện lỗi: ghi 255' : 'Số đọc sát 1023: ghi 255', 'Arduino không gửi số sai. Số 255 báo cho ESP32 biết cảm biến này đang lỗi.',
      { by: 'loop() → docCamBien()', hl: d ? ['if (!isnan(nhietDo)', 'byte phanNguyen = LOI', 'soLieu[0]'] : ['soDoc > 1020', 'return LOI', 'soLieu[3]'], out: mem('soLieu = ' + khung), v: d ? { nhietDo: 'NaN', phanNguyen: 255 } : { soDoc: 1023, doAmDat: 255 } }),
    S('esp', 'esp_read', 'ESP32 gửi null cho số bị lỗi', 'Số còn lại vẫn được gửi bình thường, nên hỏng một cảm biến không làm mất cả hệ thống.',
      { by: 'loop() → docArduino(), guiSoDo()', hl: d ? ['dhtTot = (phanNguyen != LOI)', 'tin["temp"] = nullptr', 'guiTin(TOPIC_SENSOR'] : ['datTot = (dat != LOI)', 'tin["soil"] = nullptr', 'guiTin(TOPIC_SENSOR'], in: ['i2c', 'I2C, 5 byte', khung], out: ['mqtt', `${PRE}/sensor`, d ? '{"temp":null,"hum":null,"soil":45,...}' : '{"temp":27.5,"hum":70,"soil":null,...}'],
        mv: ['mq2', 1, 'sensor (có null)'], set: { lcd2: d ? 'Loi DHT D45%' : '27.5C Dat:Loi' } }),
    S('be', 'be_sensor', 'Backend bật cờ lỗi, đẩy xuống web', d ? 'Độ ẩm đất vẫn được lưu và vẫn dùng để tưới tự động.' : 'kiemTraTuoiTuDong() thoát ngay khi độ ẩm đất là null, nên không tưới theo số sai.',
      { by: "client.on('message')", hl: [d ? 'tb.tempErr = (nhietDo === null)' : 'tb.soilErr = (doAmDat === null)', '  guiThietBi(tb);'], out: ['ws', 'device', d ? '{"temp":null,"tempErr":true,...}' : '{"soil":null,"soilErr":true,...}'], mv: ['http', -1, 'device', 'ws'], v: d ? { nhietDo: 'null', 'tb.tempErr': 'true' } : { doAmDat: 'null', 'tb.soilErr': 'true' } }),
    S('ui', 'app_render', d ? 'Web cảnh báo DHT11 lỗi, ô nhiệt độ hiện "--"' : 'Web cảnh báo cảm biến đất lỗi, ô độ ẩm đất hiện "--"', 'Không giữ số cũ trên màn hình, vì số cũ dễ làm người dùng tưởng cảm biến vẫn chạy.',
      { by: "socket.on('device') → veLaiTatCa()", hl: [d ? 'if (tb.tempErr)' : 'if (tb.soilErr)', d ? "hienChu('temp'" : "hienChu('soil'"], set: { ui2: d ? 'Cảnh báo: DHT11 lỗi' : 'Cảnh báo: cảm biến đất lỗi' } }),
    S('db', 'db_sql', 'Lưu NULL vào database', 'Khi thống kê, NULL được bỏ qua.', { by: 'db.luuSoDo()', hl: ['INSERT INTO readings'], mv: ['sql', 1, d ? 'INSERT temp NULL' : 'INSERT soil NULL'], set: { db: d ? 'temp = NULL' : 'soil = NULL' }, end: 'ok' }),
  ];
}

/* ---------------- Tưới tự động (chức năng riêng của đề tài) ---------------- */
NVS.push({ id: 14, code: 'TT', t: 'Tưới tự động theo ngưỡng', g: 'Chức năng riêng của đề tài', actor: 'Hệ thống', cond: 'Bật chế độ tự động, ngưỡng 35 %, bơm 5 giây', req: [],
  init: { btn: null, ui2: 'Tự động · ngưỡng 35 %', beL: 'Tưới tự động', be: 'chờ số đo', soil: '32 %', lcd2: '27.5C D32% OFF' },
  sc: [
    { name: 'Đất khô', steps: () => nvTT('dry') },
    { name: 'Vừa tưới, đang chờ ngấm', steps: () => nvTT('soak') },
  ] });
function nvTT(k) {
  const s = [
    S('be', 'be_sensor', 'Nhận số đo: đất 32 %', 'Mỗi bản tin sensor có độ ẩm đất hợp lệ gọi kiemTraTuoiTuDong() một lần.', { by: 'xuLySoDo()', hl: ['kiemTraTuoiTuDong(tb)'], in: ['mqtt', 'sensor', '{"soil":32,...}'], mv: ['mq1', -1, 'sensor: 32 %'] }),
  ];
  if (k === 'soak') {
    s.push(S('be', 'be_auto', 'Vừa tưới 40 giây trước: chờ ngấm', 'Nước cần vài chục giây mới thấm tới đầu dò. Tưới tiếp ngay sẽ làm úng cây, nên chờ đủ 60 giây rồi đo lại.',
      { by: 'xuLySoDo()', hl: ['tb.soil >= tb.soilMin', 'Date.now() - tb.lucTuoiXong < CHO_NGAM'], v: { 'tb.soil': 32, 'tb.soilMin': 35, 'Date.now() - tb.lucTuoiXong': 40000 }, set: { be: 'chờ ngấm 20 s nữa' }, end: 'ok' }));
    return s;
  }
  s.push(
    S('be', 'be_auto', 'Đủ điều kiện: 32 % < 35 %, không đang tưới', 'Kiểm tra lần lượt: đang tự động, thiết bị online, bơm đang tắt, cảm biến không lỗi, đất dưới ngưỡng, đã qua thời gian chờ ngấm.',
      { by: 'xuLySoDo()', hl: ['if (!tb.auto', 'tb.dangTuoiTuDong) return', 'tb.soil >= tb.soilMin', 'CHO_NGAM', 'guiLenhBom(tb, 1, \'auto\''], v: { 'tb.soil': 32, 'tb.soilMin': 35, 'tb.dangTuoiTuDong': 'false' } }),
    S('be', 'be_send', 'Gửi lệnh bật bơm nguồn "auto"', 'Dùng chung guiLenhBom() với bơm tay, nên cũng có mã lệnh và báo lỗi sau 5 giây.',
      { by: 'kiemTraTuoiTuDong()', hl: ['const maLenh = taoMaLenh(\'p\')', 'db.themLenhBom', 'guiMqtt(tb, \'pump/set\''], out: ['mqtt', `${PRE}/pump/set`, '{"cmdId":"pa71e","state":1}'], mv: ['mq1', 1, 'pump/set: 1'], set: { dbL: 'pump_commands', db: 'pa71e auto pending', be: 'tưới 5 giây' } }),
    S('esp', 'esp_pump', 'ESP32 ghi lệnh xuống Arduino', '', { by: 'nhanTinMqtt()', hl: ['if (guiLenhI2C(1))'], mv: ['i2c', 1, '[1]'], set: { lcd1: 'Dang tuoi cay...', lcd2: 'Bom: DANG CHAY' } }),
    S('ar', 'ar_loop', 'Relay đóng, bơm chạy', '', { by: 'loop()', hl: ['MUC_BAT_BOM', 'MUC_BAT_BOM'], mv: ['relay', 1, 'D7 = LOW'], set: { ar: 'LOW (bơm chạy)', pump: 'CHẠY', pumpOn: 1, ui2: 'Đang tưới tự động' } }),
    S('be', 'be_auto', 'Đủ waterSec = 5 giây: gửi lệnh tắt', 'Ghi lại thời điểm kết thúc để tính thời gian chờ ngấm cho lần sau.',
      { by: 'setTimeout waterSec', hl: ['guiLenhBom(tb, 0, \'auto\'', 'tb.lucTuoiXong = Date.now()'], mv: ['mq1', 1, 'pump/set: 0'], set: { be: 'chờ ngấm 60 s' } }),
    S('ar', 'ar_loop', 'Relay hở, bơm tắt', 'Mỗi đợt chỉ bơm 5 giây. Nếu 60 giây sau đất vẫn dưới 35 %, hệ thống tưới đợt tiếp theo.',
      { by: 'loop()', hl: ['MUC_TAT_BOM'], mv: ['relay', 1, 'D7 = HIGH'], set: { ar: 'HIGH (bơm tắt)', pump: 'TẮT', pumpOn: 0, lcd1: 'MQTT: online', lcd2: '27.5C D41% OFF', soil: '41 %', ui2: 'Tự động · vừa tưới' }, end: 'ok' }),
  );
  return s;
}
