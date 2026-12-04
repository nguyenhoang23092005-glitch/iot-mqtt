// server.js - Backend: nghe MQTT, lưu SQLite, phục vụ HTTP API và đẩy dữ liệu qua WebSocket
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
  led: `${ROOT}/led`,
  ledSet: `${ROOT}/led/set`,
  status: `${ROOT}/status`,
};
const HYSTERESIS = 0.5;   // chế độ tự động: bật khi >= ngưỡng, tắt khi <= ngưỡng - 0,5 °C

// Trạng thái mới nhất, giữ trong RAM để trả lời nhanh, không phải hỏi database
const state = { temp: null, tempAt: null, led: null, online: false, mqtt: false };
let settings = db.getSettings();
let lastCmd = { source: 'device', at: 0 };   // lệnh gần nhất, để biết lần đổi đèn kế tiếp do ai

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
  res.json({ ...db.history(minutes), ledEvents: db.ledEvents(20) });
});

app.post('/api/led', (req, res) => {
  if (!state.mqtt) return res.status(503).json({ error: 'Backend chưa nối được MQTT broker' });
  if (!state.online) return res.status(503).json({ error: 'ESP32 đang offline, lệnh sẽ không tới' });
  if (settings.auto) return res.status(409).json({ error: 'Đang ở chế độ tự động, hãy tắt chế độ tự động trước' });
  sendLed(req.body?.on ? 1 : 0, 'web');   // ?. : thiếu nội dung JSON thì coi như tắt, không lỗi
  res.json({ ok: true });   // mới là "đã gửi lệnh"; trạng thái thật sẽ về qua WebSocket
});

app.post('/api/settings', (req, res) => {
  const body = req.body || {};
  const threshold = Number(body.threshold);
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 60) {
    return res.status(400).json({ error: 'Ngưỡng phải là số từ 0 đến 60 °C' });
  }
  settings = db.saveSettings(Boolean(body.auto), threshold);
  io.emit('settings', settings);
  if (state.temp !== null) autoControl(state.temp);   // áp dụng ngay, không chờ lần đo kế tiếp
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
  client.subscribe(`${ROOT}/#`, { qos: 1 });   // nhận mọi topic dưới ROOT: nhietdo, led, status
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
    state.tempAt = now;
    db.addReading(now, t);
    io.emit('temp', { ts: now, temp: t });
    autoControl(t);
  } else if (topic === T.led) {
    const on = msg === '1' ? 1 : 0;
    // Tin retained là tin cũ broker gửi lại khi backend vừa nối; state.led === null là lần đầu biết
    // trạng thái. Hai trường hợp này không phải "vừa bật/tắt" nên không ghi thành sự kiện.
    if (!packet.retain && state.led !== null && on !== state.led) {
      const source = now - lastCmd.at < 5000 ? lastCmd.source : 'device';
      db.addLedEvent(now, on, source);
    }
    state.led = on;
    io.emit('led', on);
  } else if (topic === T.status) {
    state.online = msg === 'online';
    io.emit('online', state.online);
  }
  // T.ledSet cũng khớp ROOT/# (là lệnh của chính backend) -> bỏ qua
});

function sendLed(on, source) {
  client.publish(T.ledSet, on ? '1' : '0', { qos: 1 });   // không retained: lệnh cũ không được chạy lại
  lastCmd = { source, at: Date.now() };
}

// ---------- 3. Chế độ tự động (logic đặt ở backend, ESP32 chỉ làm theo lệnh) ----------
function autoControl(t) {
  if (!settings.auto || !state.online || state.led === null) return;
  if (t >= settings.threshold && state.led === 0) sendLed(1, 'auto');
  else if (t <= settings.threshold - HYSTERESIS && state.led === 1) sendLed(0, 'auto');
}

// Mỗi giờ xóa số đo cũ hơn 7 ngày để file database không phình mãi
setInterval(() => db.deleteOlderThan(7), 3_600_000);

server.listen(PORT, () => console.log(`Backend chạy ở cổng ${PORT}`));
