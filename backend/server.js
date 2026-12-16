// server.js - Backend hệ thống tưới cây: nghe MQTT, lưu SQLite, phục vụ HTTP API, đẩy dữ liệu qua WebSocket
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const cors = require('cors');
const { Server } = require('socket.io');
const mqtt = require('mqtt');
const db = require('./db');

// ---------- Cấu hình (đọc từ biến môi trường, có giá trị mặc định để chạy thử trên máy) ----------
const PORT = process.env.PORT || 3000;
const MQTT_URL = process.env.MQTT_URL || 'mqtt://broker.hivemq.com:1883';
const ROOT = process.env.TOPIC_ROOT || 'iot-lanhhoang-2309/esp32';         // phải giống TOPIC_ROOT trong ESP32
const CORS_ORIGIN = process.env.CORS_ORIGIN || '*';                // khi deploy: địa chỉ trang Vercel
const T = {
  temp: `${ROOT}/nhietdo`,
  soil: `${ROOT}/doamdat`,
  pump: `${ROOT}/bom`,
  pumpSet: `${ROOT}/bom/set`,
  status: `${ROOT}/status`,
};
const SOAK_MS = 60_000;   // tưới tự động: sau mỗi lần bơm, chờ 60 giây cho nước ngấm rồi mới đo lại

// Trạng thái mới nhất, giữ trong RAM để trả lời nhanh, không phải hỏi database
const state = { temp: null, soil: null, soilAt: null, pump: null, online: false, mqtt: false };
let settings = db.getSettings();
let lastCmd = { source: 'device', at: 0 };   // lệnh gần nhất, để biết lần đổi trạng thái bơm kế tiếp do ai
let lastWaterEnd = 0;                        // lúc lần tưới tự động gần nhất kết thúc
let autoStopTimer = null;                    // hẹn giờ tắt bơm của lần tưới tự động

// ---------- 1. HTTP (Express) và WebSocket (Socket.IO) dùng chung một cổng ----------
const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: CORS_ORIGIN } });

app.use(cors({ origin: CORS_ORIGIN }));
app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'frontend')));   // chạy trên máy: mở http://localhost:3000

app.get('/health', (req, res) => res.send('ok'));                  // để Render và dịch vụ ping kiểm tra

app.get('/api/state', (req, res) => res.json({ ...state, settings }));

app.get('/api/history', (req, res) => {
  const minutes = Math.min(Math.max(Number(req.query.minutes) || 60, 1), 7 * 24 * 60);
  res.json({ ...db.history(minutes), pumpEvents: db.pumpEvents(20) });
});

app.post('/api/pump', (req, res) => {
  if (!state.mqtt) return res.status(503).json({ error: 'Backend chưa nối được MQTT broker' });
  if (!state.online) return res.status(503).json({ error: 'ESP32 đang offline, lệnh sẽ không tới' });
  if (settings.auto) return res.status(409).json({ error: 'Đang ở chế độ tự động, hãy tắt chế độ tự động trước' });
  sendPump(req.body?.on ? 1 : 0, 'web');   // bơm tay: Arduino vẫn tự tắt sau 60 giây nếu quên tắt
  res.json({ ok: true });                  // mới là "đã gửi lệnh"; trạng thái thật sẽ về qua WebSocket
});

app.post('/api/settings', (req, res) => {
  const body = req.body || {};
  const soilMin = Number(body.soilMin);
  const waterSec = Number(body.waterSec);
  if (!Number.isFinite(soilMin) || soilMin < 5 || soilMin > 90) {
    return res.status(400).json({ error: 'Ngưỡng độ ẩm phải từ 5 đến 90 %' });
  }
  if (!Number.isFinite(waterSec) || waterSec < 1 || waterSec > 30) {
    return res.status(400).json({ error: 'Thời gian bơm mỗi lần phải từ 1 đến 30 giây' });
  }
  settings = db.saveSettings(Boolean(body.auto), soilMin, waterSec);
  io.emit('settings', settings);
  if (!settings.auto && autoStopTimer) {   // tắt chế độ tự động giữa lúc đang tưới: dừng bơm luôn
    clearTimeout(autoStopTimer);
    autoStopTimer = null;
    sendPump(0, 'auto');
  }
  if (state.soil !== null) autoControl(state.soil);   // áp dụng ngay, không chờ lần đo kế tiếp
  res.json(settings);
});

io.on('connection', (socket) => {
  socket.emit('state', { ...state, settings });   // trình duyệt vừa mở: gửi ngay toàn bộ trạng thái
});

// ---------- 2. MQTT: backend là một client của broker, giống ESP32 ----------
const client = mqtt.connect(MQTT_URL, {
  clientId: 'backend-' + Math.random().toString(16).slice(2, 10),   // ID ngẫu nhiên, không trùng ESP32
  reconnectPeriod: 3000,                                             // rớt kết nối: 3 giây thử lại
});

client.on('connect', () => {
  state.mqtt = true;
  client.subscribe(`${ROOT}/#`, { qos: 1 });   // nhận mọi topic dưới ROOT
  console.log('Đã nối MQTT broker', MQTT_URL, '- nghe', `${ROOT}/#`);
  io.emit('state', { ...state, settings });
});
client.on('close', () => {
  if (!state.mqtt) return;   // đang thử nối lại và đã báo rồi
  state.mqtt = false;
  io.emit('state', { ...state, settings });
});
client.on('error', (err) => console.error('Lỗi MQTT:', err.message));

client.on('message', (topic, payload, packet) => {
  const msg = payload.toString().trim();
  const now = Date.now();

  if (topic === T.temp) {
    const t = Number.parseFloat(msg);
    if (!Number.isFinite(t) || t < -40 || t > 125) return;   // bỏ dữ liệu rác
    state.temp = t;
    db.addTemp(now, t);
    io.emit('temp', { ts: now, temp: t });
  } else if (topic === T.soil) {
    const s = Number.parseInt(msg, 10);
    if (!Number.isInteger(s) || s < 0 || s > 100) return;
    state.soil = s;
    state.soilAt = now;
    db.addSoil(now, s);
    io.emit('soil', { ts: now, soil: s });
    autoControl(s);
  } else if (topic === T.pump) {
    const on = msg === '1' ? 1 : 0;
    // Tin retained (broker gửi lại khi backend vừa nối) và lần đầu biết trạng thái không phải "vừa bật/tắt"
    if (!packet.retain && state.pump !== null && on !== state.pump) {
      const source = now - lastCmd.at < 5000 ? lastCmd.source : 'device';
      db.addPumpEvent(now, on, source);
    }
    state.pump = on;
    io.emit('pump', on);
  } else if (topic === T.status) {
    state.online = msg === 'online';
    io.emit('online', state.online);
  }
  // T.pumpSet cũng khớp ROOT/# (là lệnh của chính backend) -> bỏ qua
});

function sendPump(on, source) {
  client.publish(T.pumpSet, on ? '1' : '0', { qos: 1 });   // không retained: lệnh cũ không được chạy lại
  lastCmd = { source, at: Date.now() };
}

// ---------- 3. Tưới tự động kiểu "bơm ngắn rồi chờ ngấm" ----------
// Đất khô hơn ngưỡng -> bơm waterSec giây -> tắt -> chờ SOAK_MS cho nước ngấm tới cảm biến -> đo lại.
// Không bơm liên tục tới khi đủ ẩm, vì nước cần thời gian mới tới đầu dò: bơm liên tục sẽ làm ngập chậu.
function autoControl(soil) {
  if (!settings.auto || !state.online || state.pump !== 0 || autoStopTimer) return;
  if (soil >= settings.soilMin) return;                    // đất còn đủ ẩm
  if (Date.now() - lastWaterEnd < SOAK_MS) return;         // vừa tưới xong, đang chờ ngấm
  sendPump(1, 'auto');
  autoStopTimer = setTimeout(() => {
    sendPump(0, 'auto');
    autoStopTimer = null;
    lastWaterEnd = Date.now();
  }, settings.waterSec * 1000);
}

// Mỗi giờ xóa số đo cũ hơn 7 ngày để file database không phình mãi
setInterval(() => db.deleteOlderThan(7), 3_600_000);

server.listen(PORT, () => console.log(`Backend chạy ở cổng ${PORT}`));
