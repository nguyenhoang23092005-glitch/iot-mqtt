// server.js - Backend của hệ thống tưới cây
//
// Backend đứng giữa thiết bị và trang web:
//   ESP32  <-- MQTT -->  backend  <-- HTTP, WebSocket -->  trang web
//                           |
//                       PostgreSQL (Supabase)
//
// File này gồm các phần:
//   1. Cấu hình và biến toàn cục
//   2. API HTTP: trang web gửi yêu cầu lên (đăng nhập, bật bơm, xem lịch sử...)
//   3. WebSocket: backend đẩy dữ liệu mới xuống trang web
//   4. MQTT: nhận tin từ ESP32
//   5. Gửi lệnh bơm, đổi WiFi, tưới tự động
//   6. Các việc làm định kỳ và khởi động
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const { Server } = require('socket.io');
const mqtt = require('mqtt');
const db = require('./db');
const auth = require('./auth');

// ==================== 1. CẤU HÌNH VÀ BIẾN TOÀN CỤC ====================

// process.env là biến môi trường, đặt trên Render để không lộ mật khẩu trong code
const PORT = process.env.PORT || 3000;
const MQTT_URL = process.env.MQTT_URL || 'mqtts://p5033cc0.ala.asia-southeast1.emqxsl.com:8883';
const TIEN_TO = process.env.TOPIC_PREFIX || 'tuoicay-hoang';   // phải giống tiền tố topic trong ESP32
const CORS_ORIGIN = process.env.CORS_ORIGIN || '*';            // địa chỉ trang web được phép gọi backend

// Các khoảng thời gian (mili giây)
const CHO_BOM = 5000;            // chờ phản hồi lệnh bơm tối đa 5 giây
const CHO_WIFI = 90000;          // chờ kết quả đổi WiFi tối đa 90 giây
const KHONG_CO_SO_DO = 30000;    // 30 giây không có số đo thì cảnh báo
const CHO_NGAM = 60000;          // tưới tự động: bơm xong chờ 60 giây cho nước ngấm

let thietBi = [];                // danh sách thiết bị, mỗi phần tử tạo bởi hàm taoThietBi()
let lenhBomDangCho = [];         // lệnh bơm chưa có phản hồi: { maLenh, idThietBi, trangThai }
let lenhWifiDangCho = [];        // lệnh đổi WiFi chưa có kết quả: { maLenh, idThietBi }
let mqttDaNoi = false;

// Tạo một thiết bị trong RAM từ một dòng của bảng devices.
// Tên các trường là tiếng Anh vì trang web dùng đúng các tên này.
function taoThietBi(dong) {
  return {
    // Phần lưu trong database
    deviceId: dong.device_id,
    name: dong.name,
    wifiSsid: dong.wifi_ssid,
    auto: dong.auto_mode,             // có bật tưới tự động không
    soilMin: dong.soil_min,           // đất khô hơn mức này thì tưới
    waterSec: dong.water_sec,         // mỗi lần tưới bao nhiêu giây
    pump: dong.pump_state,            // 1 = bơm chạy, 0 = tắt, null = chưa biết
    // Phần chỉ có trong RAM, cập nhật khi có tin từ ESP32
    online: false,
    temp: null,
    hum: null,
    soil: null,
    lastData: null,                   // thời điểm nhận số đo gần nhất
    tempErr: false,                   // DHT11 đang lỗi
    soilErr: false,                   // cảm biến đất đang lỗi
    noData: false,                    // online nhưng 30 giây không có số đo
    wifiPending: false,               // đang chờ kết quả đổi WiFi
    lucOnline: 0,                     // thời điểm online
    dangTuoiTuDong: false,
    lucTuoiXong: 0,                   // thời điểm tưới tự động xong lần gần nhất
  };
}

function timThietBi(id) {
  return thietBi.find((tb) => tb.deviceId === id);     // không có thì là undefined
}

// Tạo mã lệnh ngẫu nhiên, ví dụ "p3f9a1c2b"
function taoMaLenh(chuDau) {
  return chuDau + crypto.randomBytes(4).toString('hex');
}

// ==================== 2. API HTTP ====================
const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: CORS_ORIGIN } });

app.use(cors({ origin: CORS_ORIGIN }));                 // cho phép trang trên Vercel gọi sang Render
app.use(express.json());                                // tự đổi nội dung JSON gửi lên thành req.body
app.use(express.static(path.join(__dirname, '..', 'frontend')));   // chạy trên máy: mở http://localhost:3000

app.get('/health', (req, res) => {
  res.send('ok');
});

// ---------- Đăng nhập ----------
app.post('/api/login', async (req, res) => {
  const ten = String(req.body.username || '').trim();
  const matKhau = String(req.body.password || '');
  const user = await db.timTaiKhoanTheoTen(ten);

  if (!user || !auth.kiemTraMatKhau(matKhau, user.password_hash)) {
    return res.status(401).json({ error: 'Sai tên đăng nhập hoặc mật khẩu' });
  }
  if (!user.active) {
    return res.status(401).json({ error: 'Tài khoản đã bị khoá' });
  }

  res.json({
    token: auth.taoToken(user.id),
    user: { id: user.id, username: user.username, role: user.role },
  });
});

// Từ dòng này trở xuống, mọi đường dẫn /api đều phải đăng nhập
app.use('/api', auth.yeuCauDangNhap);

app.get('/api/me', (req, res) => {
  res.json(req.user);
});

// Mọi đường dẫn có :idThietBi đều qua đây trước: tìm thiết bị, không có thì báo lỗi 404
app.param('idThietBi', (req, res, next) => {
  req.thietBi = timThietBi(req.params.idThietBi);
  if (!req.thietBi) {
    return res.status(404).json({ error: 'Không có thiết bị này' });
  }
  next();
});

// ---------- Khai báo và xoá thiết bị (quản trị viên) ----------
app.post('/api/devices', auth.yeuCauQuanTri, async (req, res) => {
  const id = String(req.body.deviceId || '').trim();
  const ten = String(req.body.name || '').trim() || id;   // không nhập tên thì lấy mã làm tên

  if (!/^[A-Za-z0-9_-]{1,32}$/.test(id)) {
    return res.status(400).json({ error: 'Mã thiết bị chỉ gồm chữ, số, - và _, tối đa 32 ký tự' });
  }
  if (timThietBi(id)) {
    return res.status(409).json({ error: 'Mã thiết bị đã tồn tại' });
  }
  await db.themThietBi(id, ten);
  await napDanhSachThietBi();
  guiTatCaThietBi();
  res.json(timThietBi(id));
});

app.delete('/api/devices/:idThietBi', auth.yeuCauQuanTri, async (req, res) => {
  const id = req.thietBi.deviceId;
  await db.xoaThietBi(id);
  thietBi = thietBi.filter((tb) => tb.deviceId !== id);
  guiTatCaThietBi();
  res.json({ ok: true });
});

// ---------- Bật, tắt bơm ----------
app.post('/api/devices/:idThietBi/pump', async (req, res) => {
  const tb = req.thietBi;
  if (!mqttDaNoi) {
    return res.status(503).json({ error: 'Backend chưa nối được MQTT broker' });
  }
  if (!tb.online) {
    return res.status(503).json({ error: 'Thiết bị đang offline, lệnh sẽ không tới' });
  }
  if (tb.auto) {
    return res.status(409).json({ error: 'Đang ở chế độ tự động, hãy tắt chế độ tự động trước' });
  }

  let trangThai = 0;
  if (req.body.on) {
    trangThai = 1;
  }
  const maLenh = await guiLenhBom(tb, trangThai, 'web', req.user.id);
  res.json({ cmdId: maLenh });          // mới là "đã gửi lệnh", kết quả thật gửi sau qua WebSocket
});

// ---------- Cài đặt tưới tự động ----------
app.post('/api/devices/:idThietBi/settings', async (req, res) => {
  const tb = req.thietBi;
  const tuDong = Boolean(req.body.auto);
  const nguongDat = Number(req.body.soilMin);
  const soGiay = Number(req.body.waterSec);

  if (!Number.isInteger(nguongDat) || nguongDat < 5 || nguongDat > 90) {
    return res.status(400).json({ error: 'Ngưỡng độ ẩm phải là số nguyên từ 5 đến 90 %' });
  }
  if (!Number.isInteger(soGiay) || soGiay < 1 || soGiay > 30) {
    return res.status(400).json({ error: 'Thời gian bơm mỗi lần phải là số nguyên từ 1 đến 30 giây' });
  }

  await db.luuCaiDatTuoi(tb.deviceId, tuDong, nguongDat, soGiay);
  tb.auto = tuDong;
  tb.soilMin = nguongDat;
  tb.waterSec = soGiay;

  if (!tuDong && tb.dangTuoiTuDong) {   // tắt chế độ tự động giữa lúc đang tưới thì dừng bơm luôn
    await dungTuoiTuDong(tb);
  }
  guiThietBi(tb);
  await kiemTraTuoiTuDong(tb);
  res.json(tb);
});

// ---------- Đổi WiFi từ xa (quản trị viên) ----------
app.post('/api/devices/:idThietBi/wifi', auth.yeuCauQuanTri, async (req, res) => {
  const tb = req.thietBi;
  const tenWifi = String(req.body.ssid || '').trim();
  const matKhau = String(req.body.pass || '');

  if (tenWifi.length < 1 || tenWifi.length > 32) {
    return res.status(400).json({ error: 'Tên WiFi từ 1 đến 32 ký tự' });
  }
  if (matKhau !== '' && (matKhau.length < 8 || matKhau.length > 63)) {
    return res.status(400).json({ error: 'Mật khẩu WiFi từ 8 đến 63 ký tự (hoặc để trống nếu mạng mở)' });
  }
  if (!mqttDaNoi || !tb.online) {
    return res.status(503).json({ error: 'Thiết bị đang offline' });
  }
  if (tb.wifiPending) {
    return res.status(409).json({ error: 'Đang có một yêu cầu đổi WiFi chưa xong' });
  }
  const maLenh = await guiLenhWifi(tb, tenWifi, matKhau, req.user.id);
  res.json({ cmdId: maLenh });
});

// ---------- Lịch sử và thống kê ----------
app.get('/api/devices/:idThietBi/history', async (req, res) => {
  const id = req.thietBi.deviceId;
  const den = Number(req.query.to) || Date.now();
  const tu = Number(req.query.from) || den - 3600000;    // không chọn thì lấy 1 giờ gần nhất

  if (tu >= den) {
    return res.status(400).json({ error: 'Thời điểm bắt đầu phải trước thời điểm kết thúc' });
  }
  if (den - tu > 31 * 24 * 3600000) {
    return res.status(400).json({ error: 'Chỉ xem được tối đa 31 ngày' });
  }

  // Biểu đồ khoảng 300 điểm. Ví dụ xem 24 giờ = 86400 giây thì mỗi điểm là trung bình của 288 giây
  const soGiayMoiDiem = Math.max(5, Math.floor((den - tu) / 1000 / 300));
  const ngayTu = new Date(tu);
  const ngayDen = new Date(den);

  res.json({
    points: await db.laySoDoVeBieuDo(id, ngayTu, ngayDen, soGiayMoiDiem),
    stats: await db.layThongKe(id, ngayTu, ngayDen),
    commands: await db.lichSuBom(id),
  });
});

// ---------- Tài khoản (quản trị viên) ----------
app.get('/api/users', auth.yeuCauQuanTri, async (req, res) => {
  res.json(await db.danhSachTaiKhoan());
});

app.post('/api/users', auth.yeuCauQuanTri, async (req, res) => {
  const ten = String(req.body.username || '').trim();
  const matKhau = String(req.body.password || '');
  let quyen = 'user';
  if (req.body.role === 'admin') {
    quyen = 'admin';
  }

  if (!/^[A-Za-z0-9_.-]{3,32}$/.test(ten)) {
    return res.status(400).json({ error: 'Tên đăng nhập 3–32 ký tự, không dấu, không khoảng trắng' });
  }
  if (matKhau.length < 6) {
    return res.status(400).json({ error: 'Mật khẩu ít nhất 6 ký tự' });
  }
  if (await db.timTaiKhoanTheoTen(ten)) {
    return res.status(409).json({ error: 'Tên đăng nhập đã có' });
  }
  await db.themTaiKhoan(ten, auth.bamMatKhau(matKhau), quyen);
  res.json(await db.danhSachTaiKhoan());
});

// Mỗi lần gọi chỉ sửa một thứ: quyền (role), khoá/mở (active) hoặc mật khẩu (password)
app.patch('/api/users/:id', auth.yeuCauQuanTri, async (req, res) => {
  const danhSach = await db.danhSachTaiKhoan();
  const user = danhSach.find((u) => u.id === Number(req.params.id));
  if (!user) {
    return res.status(404).json({ error: 'Không có tài khoản này' });
  }

  // Không cho hạ quyền hoặc khoá quản trị viên cuối cùng, vì sau đó không ai quản lý được nữa
  const soQuanTri = danhSach.filter((u) => u.role === 'admin' && u.active).length;
  const laQuanTriCuoi = user.role === 'admin' && user.active && soQuanTri === 1;
  if (laQuanTriCuoi && (req.body.role === 'user' || req.body.active === false)) {
    return res.status(400).json({ error: 'Phải còn ít nhất một quản trị viên đang hoạt động' });
  }

  if (req.body.role === 'admin' || req.body.role === 'user') {
    await db.doiQuyen(user.id, req.body.role);
  }
  if (req.body.active === true || req.body.active === false) {
    await db.khoaHoacMoTaiKhoan(user.id, req.body.active);
  }
  if (req.body.password) {
    if (String(req.body.password).length < 6) {
      return res.status(400).json({ error: 'Mật khẩu ít nhất 6 ký tự' });
    }
    await db.doiMatKhau(user.id, auth.bamMatKhau(String(req.body.password)));
  }
  res.json(await db.danhSachTaiKhoan());
});

// Lỗi bất ngờ trong các API phía trên (ví dụ mất kết nối database) thì chạy vào đây
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'Lỗi máy chủ: ' + err.message });
});

// ==================== 3. WEBSOCKET: ĐẨY DỮ LIỆU XUỐNG TRANG WEB ====================
// HTTP thì trang web phải hỏi mới có trả lời. WebSocket giữ kết nối mở, nên backend gửi xuống lúc nào cũng được.

// Trước khi cho nối: kiểm tra đã đăng nhập chưa
io.use(async (socket, next) => {
  const user = await auth.timNguoiDung(socket.handshake.auth.token);
  if (!user) {
    return next(new Error('unauthorized'));
  }
  next();
});

// Có trang web vừa nối vào: gửi ngay toàn bộ trạng thái hiện tại
io.on('connection', (socket) => {
  socket.emit('backend', { mqtt: mqttDaNoi });
  socket.emit('devices', thietBi);
});

function guiThietBi(tb) {
  io.emit('device', tb);                // io.emit = gửi cho mọi trang web đang mở
}

function guiTatCaThietBi() {
  io.emit('devices', thietBi);
}

// ==================== 4. MQTT: NHẬN TIN TỪ ESP32 ====================
const client = mqtt.connect(MQTT_URL, {
  username: process.env.MQTT_USER,
  password: process.env.MQTT_PASS,
  clientId: taoMaLenh('backend-'),      // tên client không được trùng với client khác
  reconnectPeriod: 3000,                // mất kết nối thì 3 giây tự nối lại
});

client.on('connect', () => {
  console.log('Đã nối MQTT broker');
  mqttDaNoi = true;
  // Dấu + là một cấp bất kỳ (mã thiết bị), dấu # là mọi cấp phía sau.
  // Nhờ vậy một dòng này nhận được mọi loại tin của mọi thiết bị.
  client.subscribe(TIEN_TO + '/+/#', { qos: 1 });
  io.emit('backend', { mqtt: true });
});

client.on('close', () => {
  if (!mqttDaNoi) {
    return;                             // đang thử nối lại, đã báo rồi
  }
  mqttDaNoi = false;
  // Mất broker thì không biết thiết bị còn chạy không, coi như offline.
  // Nối lại được thì broker gửi lại tin "online" đã giữ (retained), thiết bị tự về online.
  thietBi.forEach((tb) => { tb.online = false; });
  io.emit('backend', { mqtt: false });
  guiTatCaThietBi();
});

client.on('error', (err) => {
  console.error('Lỗi MQTT:', err.message);
});

// Hàm này tự chạy mỗi khi có tin tới. Ví dụ topic = "tuoicay-hoang/esp01/pump/state"
client.on('message', async (topic, noiDung) => {
  const phan = topic.split('/');        // ["tuoicay-hoang", "esp01", "pump", "state"]
  const tb = timThietBi(phan[1]);
  const loaiTin = phan.slice(2).join('/');               // "pump/state"
  const chuoi = noiDung.toString();
  if (!tb) {
    return;                             // thiết bị chưa khai báo trên web thì bỏ qua
  }

  try {
    if (loaiTin === 'status') {
      await xuLyOnlineOffline(tb, chuoi);
    } else if (loaiTin === 'sensor') {
      await xuLySoDo(tb, JSON.parse(chuoi));
    } else if (loaiTin === 'pump/state') {
      await xuLyPhanHoiBom(tb, JSON.parse(chuoi));
    } else if (loaiTin === 'wifi/result') {
      await xuLyKetQuaWifi(tb, JSON.parse(chuoi));
    }
    // Còn pump/set và wifi/set là lệnh do chính backend gửi, không cần xử lý
  } catch (err) {
    console.error('Lỗi xử lý tin', topic, err.message);  // ví dụ JSON hỏng: báo lỗi rồi chạy tiếp
  }
});

// Tin "online" do ESP32 gửi khi nối được broker. Tin "offline" do broker gửi thay khi ESP32 mất kết nối.
async function xuLyOnlineOffline(tb, chuoi) {
  tb.online = (chuoi === 'online');
  tb.lucOnline = Date.now();
  tb.noData = false;
  guiThietBi(tb);
  await db.luuTrangThaiMang(tb.deviceId, chuoi);
}

// Kiểm tra số đo: phải là số và nằm trong khoảng cho phép. Sai thì trả về null (coi như cảm biến lỗi)
function kiemTraSoDo(giaTri, nhoNhat, lonNhat) {
  if (typeof giaTri !== 'number' || giaTri < nhoNhat || giaTri > lonNhat) {
    return null;
  }
  return giaTri;
}

// Số đo, ví dụ tin = { temp: 27.5, hum: 70, soil: 45, pump: 0, ssid: "Redmi" }
async function xuLySoDo(tb, tin) {
  const nhietDo = kiemTraSoDo(tin.temp, 0, 60);
  const doAmKK = kiemTraSoDo(tin.hum, 5, 100);
  const doAmDat = kiemTraSoDo(tin.soil, 0, 100);

  // 1. Cập nhật trong RAM
  tb.temp = nhietDo;
  tb.hum = doAmKK;
  tb.soil = doAmDat;
  tb.tempErr = (nhietDo === null);
  tb.soilErr = (doAmDat === null);
  tb.pump = tin.pump;
  tb.wifiSsid = tin.ssid;
  tb.lastData = Date.now();
  tb.noData = false;
  tb.online = true;                     // có số đo tức là thiết bị đang chạy

  // 2. Đẩy xuống trang web để cập nhật các ô số
  guiThietBi(tb);

  // 3. Lưu vào database
  await db.luuSoDo(tb.deviceId, nhietDo, doAmKK, doAmDat);
  await db.luuTrangThaiBom(tb.deviceId, tb.pump);
  await db.luuTenWifi(tb.deviceId, tb.wifiSsid);

  // 4. Đất khô quá thì tưới (nếu đang bật chế độ tự động)
  await kiemTraTuoiTuDong(tb);
}

// Phản hồi lệnh bơm, ví dụ tin = { cmdId: "p3f9a1c2b", state: 1 }
async function xuLyPhanHoiBom(tb, tin) {
  const bomTruocDo = tb.pump;
  tb.pump = tin.state;

  const lenh = lenhBomDangCho.find((l) => l.maLenh === tin.cmdId);
  if (lenh) {
    // Đây là phản hồi của một lệnh đang chờ
    lenhBomDangCho = lenhBomDangCho.filter((l) => l.maLenh !== tin.cmdId);
    if (tin.state === lenh.trangThai) {
      await baoKetQuaBom(lenh, 'ok', null);
    } else {
      await baoKetQuaBom(lenh, 'failed', 'Thiết bị đã nhận lệnh nhưng bơm không đổi trạng thái (lỗi I2C hoặc relay)');
    }
  } else if (tin.cmdId === '' && bomTruocDo !== null && bomTruocDo !== tin.state) {
    // Bơm tự đổi trạng thái, không do lệnh nào (Arduino tự tắt sau 60 giây): chỉ ghi vào lịch sử
    await db.themLenhBom(taoMaLenh('d'), tb.deviceId, null, tin.state, 'device', 'ok');
  }
  guiThietBi(tb);
  await db.luuTrangThaiBom(tb.deviceId, tin.state);
}

// Kết quả đổi WiFi, ví dụ tin = { cmdId: "w7c21e0b", ok: true, ssid: "Lab2", reason: "" }
async function xuLyKetQuaWifi(tb, tin) {
  const lenh = lenhWifiDangCho.find((l) => l.maLenh === tin.cmdId);
  if (!lenh) {
    return;
  }
  if (tin.ok) {
    tb.wifiSsid = tin.ssid;
    await db.luuTenWifi(tb.deviceId, tin.ssid);
    await baoKetQuaWifi(lenh, 'ok', '', tin.ssid);
  } else {
    await baoKetQuaWifi(lenh, 'failed', tin.reason, tin.ssid);
  }
}

// ==================== 5. GỬI LỆNH XUỐNG ESP32 ====================

function guiMqtt(tb, loaiTin, tin) {
  const topic = TIEN_TO + '/' + tb.deviceId + '/' + loaiTin;
  // qos 1: broker phải xác nhận đã nhận. retain false: broker không giữ lại lệnh,
  // để ESP32 khởi động lại không nhận lại lệnh cũ rồi tự bật bơm
  client.publish(topic, JSON.stringify(tin), { qos: 1, retain: false });
}

// ---------- Lệnh bơm ----------
// nguon: 'web' = người bấm nút, 'auto' = tưới tự động
async function guiLenhBom(tb, trangThai, nguon, idNguoiDung) {
  const maLenh = taoMaLenh('p');
  await db.themLenhBom(maLenh, tb.deviceId, idNguoiDung, trangThai, nguon, 'pending');
  lenhBomDangCho.push({ maLenh: maLenh, idThietBi: tb.deviceId, trangThai: trangThai });
  guiMqtt(tb, 'pump/set', { cmdId: maLenh, state: trangThai });
  setTimeout(hetGioLenhBom, CHO_BOM, maLenh);           // 5 giây sau chạy hetGioLenhBom(maLenh)
  return maLenh;
}

// Chạy sau khi gửi lệnh 5 giây. Lệnh vẫn còn trong danh sách chờ nghĩa là chưa có phản hồi
async function hetGioLenhBom(maLenh) {
  const lenh = lenhBomDangCho.find((l) => l.maLenh === maLenh);
  if (!lenh) {
    return;                             // đã có phản hồi rồi
  }
  lenhBomDangCho = lenhBomDangCho.filter((l) => l.maLenh !== maLenh);
  await baoKetQuaBom(lenh, 'timeout', 'Quá 5 giây thiết bị không phản hồi');
}

// Báo cho trang web và ghi vào database. ketQua: 'ok', 'failed' hoặc 'timeout'
async function baoKetQuaBom(lenh, ketQua, loi) {
  io.emit('pumpResult', { deviceId: lenh.idThietBi, cmdId: lenh.maLenh, ok: ketQua === 'ok', error: loi });
  await db.ghiKetQuaLenhBom(lenh.maLenh, ketQua);
}

// ---------- Lệnh đổi WiFi ----------
async function guiLenhWifi(tb, tenWifi, matKhau, idNguoiDung) {
  const maLenh = taoMaLenh('w');
  await db.themYeuCauWifi(maLenh, tb.deviceId, idNguoiDung, tenWifi);    // không lưu mật khẩu
  lenhWifiDangCho.push({ maLenh: maLenh, idThietBi: tb.deviceId });
  tb.wifiPending = true;
  guiThietBi(tb);
  guiMqtt(tb, 'wifi/set', { cmdId: maLenh, ssid: tenWifi, pass: matKhau });
  setTimeout(hetGioLenhWifi, CHO_WIFI, maLenh);
  return maLenh;
}

async function hetGioLenhWifi(maLenh) {
  const lenh = lenhWifiDangCho.find((l) => l.maLenh === maLenh);
  if (lenh) {
    await baoKetQuaWifi(lenh, 'timeout', 'Quá 90 giây không nhận được kết quả', '');
  }
}

async function baoKetQuaWifi(lenh, ketQua, lyDo, tenWifi) {
  lenhWifiDangCho = lenhWifiDangCho.filter((l) => l.maLenh !== lenh.maLenh);
  io.emit('wifiResult', { deviceId: lenh.idThietBi, cmdId: lenh.maLenh, ok: ketQua === 'ok', reason: lyDo, ssid: tenWifi });
  const tb = timThietBi(lenh.idThietBi);
  if (tb) {
    tb.wifiPending = false;
    guiThietBi(tb);
  }
  await db.ghiKetQuaWifi(lenh.maLenh, ketQua, lyDo);
}

// ---------- Tưới tự động ----------
// Đất khô -> bơm vài giây -> tắt -> chờ 60 giây cho nước ngấm -> đo lại, còn khô thì tưới tiếp.
// Hàm này được gọi mỗi khi có số đo mới (5 giây một lần).
async function kiemTraTuoiTuDong(tb) {
  if (!tb.auto || !tb.online) return;                            // không bật tự động hoặc thiết bị offline
  if (tb.pump !== 0 || tb.dangTuoiTuDong) return;                // đang bơm rồi
  if (tb.soil === null) return;                                  // cảm biến lỗi: không tưới theo số sai
  if (tb.soil >= tb.soilMin) return;                             // đất còn đủ ẩm
  if (Date.now() - tb.lucTuoiXong < CHO_NGAM) return;            // vừa tưới xong, chờ nước ngấm

  tb.dangTuoiTuDong = true;
  setTimeout(dungTuoiTuDong, tb.waterSec * 1000, tb);            // hẹn giờ tắt bơm
  await guiLenhBom(tb, 1, 'auto', null);
}

async function dungTuoiTuDong(tb) {
  if (!tb.dangTuoiTuDong) {
    return;                             // đã dừng trước đó rồi
  }
  tb.dangTuoiTuDong = false;
  tb.lucTuoiXong = Date.now();
  await guiLenhBom(tb, 0, 'auto', null);
}

// ==================== 6. VIỆC ĐỊNH KỲ VÀ KHỞI ĐỘNG ====================

// Mỗi 5 giây kiểm tra: thiết bị online mà quá 30 giây không có số đo thì cảnh báo trên web
function kiemTraMatSoDo() {
  thietBi.forEach((tb) => {
    const lanCuoi = Math.max(tb.lastData, tb.lucOnline);
    if (tb.online && !tb.noData && Date.now() - lanCuoi > KHONG_CO_SO_DO) {
      tb.noData = true;
      guiThietBi(tb);
    }
  });
}

// Đọc bảng devices, thêm vào RAM những thiết bị chưa có
async function napDanhSachThietBi() {
  const cacDong = await db.danhSachThietBi();
  cacDong.forEach((dong) => {
    if (!timThietBi(dong.device_id)) {
      thietBi.push(taoThietBi(dong));
    }
  });
}

async function khoiDong() {
  await db.taoBang();                   // 1. tạo bảng nếu chưa có
  await auth.taoQuanTriDauTien();       // 2. tạo tài khoản admin nếu chưa có
  await napDanhSachThietBi();           // 3. nạp danh sách thiết bị vào RAM
  setInterval(kiemTraMatSoDo, 5000);
  server.listen(PORT, () => {           // 4. bắt đầu nhận yêu cầu từ trang web
    console.log('Backend chạy ở cổng ' + PORT + ', có ' + thietBi.length + ' thiết bị');
  });
}

// Lỗi trong các việc hẹn giờ (ví dụ database mất kết nối một lúc): in ra rồi chạy tiếp, không để backend tắt
process.on('unhandledRejection', (err) => {
  console.error('Lỗi:', err.message);
});

khoiDong().catch((err) => {
  console.error('Không khởi động được:', err.message);
  process.exit(1);
});
