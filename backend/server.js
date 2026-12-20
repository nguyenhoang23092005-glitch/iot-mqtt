// server.js - Backend hệ thống tưới cây: nghe MQTT (TLS), lưu PostgreSQL, HTTP API có đăng nhập, đẩy dữ liệu qua WebSocket
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const express = require('express');
const cors = require('cors');
const { Server } = require('socket.io');
const mqtt = require('mqtt');
const db = require('./db');
const auth = require('./auth');

// ---------- Cấu hình (đọc từ biến môi trường) ----------
const PORT = process.env.PORT || 3000;
const MQTT_URL = process.env.MQTT_URL || 'mqtts://p5033cc0.ala.asia-southeast1.emqxsl.com:8883';   // mqtts = MQTT qua TLS
const PREFIX = process.env.TOPIC_PREFIX || 'tuoicay-hoang';     // phải giống TOPIC_PREFIX trong ESP32
const CORS_ORIGIN = process.env.CORS_ORIGIN || '*';             // khi deploy: địa chỉ trang Vercel

// Các mốc thời gian theo đặc tả
const PUMP_TIMEOUT_MS = 5_000;     // R4: chờ phản hồi lệnh bơm
const WIFI_TIMEOUT_MS = 90_000;    // R7: chờ kết quả đổi WiFi
const NO_DATA_MS = 30_000;         // R3: không có số đo 30 giây thì cảnh báo
const SOAK_MS = 60_000;            // tưới tự động: sau mỗi lần bơm, chờ 60 giây cho nước ngấm

// ---------- Trạng thái trong RAM ----------
const devices = new Map();         // deviceId -> dòng trong bảng devices (tên, cấu hình tưới...)
const live = new Map();            // deviceId -> { online, temp, hum, soil, pump, lastData, tempErr, soilErr, noData }
const pendingPump = new Map();     // cmdId -> { deviceId, state, timer }
const pendingWifi = new Map();     // cmdId -> { deviceId, timer }
const autoRun = new Map();         // deviceId -> { stopTimer, lastWaterEnd }
let mqttOk = false;

const newId = (prefix) => prefix + crypto.randomBytes(4).toString('hex');
const topic = (deviceId, name) => `${PREFIX}/${deviceId}/${name}`;

function liveOf(id) {
  if (!live.has(id)) {
    live.set(id, { online: false, onlineAt: 0, temp: null, hum: null, soil: null, pump: null,
      lastData: null, tempErr: false, soilErr: false, noData: false });
  }
  return live.get(id);
}

// Thông tin một thiết bị gửi cho trình duyệt: cấu hình trong database + số đo mới nhất
function view(id) {
  const d = devices.get(id);
  const l = liveOf(id);
  return {
    deviceId: id, name: d.name, wifiSsid: d.wifiSsid, auto: d.auto, soilMin: d.soilMin, waterSec: d.waterSec,
    online: l.online && mqttOk, temp: l.temp, hum: l.hum, soil: l.soil, pump: l.pump ?? d.pumpState,
    lastData: l.lastData, tempErr: l.tempErr, soilErr: l.soilErr, noData: l.noData,
    pumpPending: [...pendingPump.values()].some((p) => p.deviceId === id),
    wifiPending: [...pendingWifi.values()].some((p) => p.deviceId === id),
  };
}
const allViews = () => [...devices.keys()].map(view);

// ---------- 1. HTTP (Express) và WebSocket (Socket.IO) dùng chung một cổng ----------
const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: CORS_ORIGIN } });
const emitDevice = (id) => devices.has(id) && io.emit('device', view(id));
const emitAll = () => io.emit('devices', allViews());

app.use(cors({ origin: CORS_ORIGIN }));
app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'frontend')));   // chạy trên máy: mở http://localhost:3000

app.get('/health', (req, res) => res.send('ok'));                  // để Render và dịch vụ ping kiểm tra

// --- Đăng nhập (NV6). Sai 5 lần liên tiếp thì khoá địa chỉ IP đó 1 phút ---
const loginFails = new Map();   // ip -> { count, until }
app.post('/api/login', async (req, res) => {
  const ip = req.ip;
  const f = loginFails.get(ip);
  if (f && f.until > Date.now()) return res.status(429).json({ error: 'Sai quá nhiều lần, thử lại sau 1 phút' });

  const { username, password } = req.body || {};
  const user = username && (await db.findUserByName(String(username).trim()));
  if (!user || !password || !auth.checkPassword(String(password), user.password_hash) || !user.active) {
    const count = (f?.count || 0) + 1;
    loginFails.set(ip, { count, until: count >= 5 ? Date.now() + 60_000 : 0 });
    return res.status(401).json({ error: user && !user.active ? 'Tài khoản đã bị khoá' : 'Sai tên đăng nhập hoặc mật khẩu' });
  }
  loginFails.delete(ip);
  res.json({ token: auth.makeToken(user), user: { id: user.id, username: user.username, role: user.role } });
});

// Mọi đường /api phía dưới đều phải đăng nhập
app.use('/api', auth.requireLogin);
app.get('/api/me', (req, res) => res.json(req.user));

// --- Thiết bị ---
app.get('/api/devices', (req, res) => res.json(allViews()));

function deviceOr404(req, res) {
  const id = req.params.id;
  if (!devices.has(id)) {
    res.status(404).json({ error: 'Không có thiết bị này' });
    return null;
  }
  return id;
}

// NV1: khai báo thiết bị (quản trị viên)
app.post('/api/devices', auth.requireAdmin, async (req, res) => {
  const id = String(req.body?.deviceId || '').trim();
  const name = String(req.body?.name || '').trim() || id;
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(id)) {
    return res.status(400).json({ error: 'Mã thiết bị chỉ gồm chữ, số, - và _, tối đa 32 ký tự' });
  }
  if (devices.has(id)) return res.status(409).json({ error: 'Mã thiết bị đã tồn tại' });
  await db.addDevice(id, name);
  devices.set(id, await db.getDevice(id));
  emitAll();
  res.json(view(id));
});

app.delete('/api/devices/:id', auth.requireAdmin, async (req, res) => {
  const id = deviceOr404(req, res);
  if (!id) return;
  await db.deleteDevice(id);
  devices.delete(id);
  live.delete(id);
  emitAll();
  res.json({ ok: true });
});

// NV9: bật/tắt bơm (người dùng, quản trị viên)
app.post('/api/devices/:id/pump', async (req, res) => {
  const id = deviceOr404(req, res);
  if (!id) return;
  if (!mqttOk) return res.status(503).json({ error: 'Backend chưa nối được MQTT broker' });
  if (!liveOf(id).online) return res.status(503).json({ error: 'Thiết bị đang offline, lệnh sẽ không tới' });
  if (devices.get(id).auto) return res.status(409).json({ error: 'Đang ở chế độ tự động, hãy tắt chế độ tự động trước' });
  const cmdId = await sendPump(id, req.body?.on ? 1 : 0, 'web', req.user.id);
  res.json({ cmdId });   // mới là "đã gửi lệnh"; kết quả về qua WebSocket (sự kiện pumpResult)
});

// Cấu hình tưới tự động
app.post('/api/devices/:id/settings', async (req, res) => {
  const id = deviceOr404(req, res);
  if (!id) return;
  const body = req.body || {};
  const soilMin = Number(body.soilMin);
  const waterSec = Number(body.waterSec);
  if (!Number.isInteger(soilMin) || soilMin < 5 || soilMin > 90) {
    return res.status(400).json({ error: 'Ngưỡng độ ẩm phải là số nguyên từ 5 đến 90 %' });
  }
  if (!Number.isInteger(waterSec) || waterSec < 1 || waterSec > 30) {
    return res.status(400).json({ error: 'Thời gian bơm mỗi lần phải là số nguyên từ 1 đến 30 giây' });
  }
  await db.saveSettings(id, Boolean(body.auto), soilMin, waterSec);
  devices.set(id, await db.getDevice(id));
  const run = autoRun.get(id);
  if (!body.auto && run?.stopTimer) {        // tắt chế độ tự động giữa lúc đang tưới: dừng bơm luôn
    clearTimeout(run.stopTimer);
    run.stopTimer = null;
    await sendPump(id, 0, 'auto', req.user.id);
  }
  emitDevice(id);
  autoControl(id);                           // áp dụng ngay, không chờ lần đo kế tiếp
  res.json(view(id));
});

// NV4: đổi WiFi từ xa (quản trị viên). Mật khẩu chỉ đi qua MQTT (TLS), không lưu database.
app.post('/api/devices/:id/wifi', auth.requireAdmin, async (req, res) => {
  const id = deviceOr404(req, res);
  if (!id) return;
  const ssid = String(req.body?.ssid || '').trim();
  const pass = String(req.body?.pass || '');
  if (!ssid || ssid.length > 32) return res.status(400).json({ error: 'Tên WiFi từ 1 đến 32 ký tự' });
  if (pass && (pass.length < 8 || pass.length > 63)) return res.status(400).json({ error: 'Mật khẩu WiFi từ 8 đến 63 ký tự (hoặc để trống nếu mạng mở)' });
  if (!mqttOk || !liveOf(id).online) return res.status(503).json({ error: 'Thiết bị đang offline' });
  if ([...pendingWifi.values()].some((p) => p.deviceId === id)) {
    return res.status(409).json({ error: 'Đang có một yêu cầu đổi WiFi chưa xong' });
  }
  const cmdId = newId('w');
  await db.addWifiRequest(cmdId, id, req.user.id, ssid);
  const timer = setTimeout(() => finishWifi(cmdId, 'timeout', 'Quá 90 giây không nhận được kết quả'), WIFI_TIMEOUT_MS);
  pendingWifi.set(cmdId, { deviceId: id, timer });
  client.publish(topic(id, 'wifi/set'), JSON.stringify({ cmdId, ssid, pass }), { qos: 1, retain: false });
  emitDevice(id);
  res.json({ cmdId });
});

// NV10: lịch sử và thống kê theo khoảng thời gian
app.get('/api/devices/:id/history', async (req, res) => {
  const id = deviceOr404(req, res);
  if (!id) return;
  const to = Number(req.query.to) || Date.now();
  let from = Number(req.query.from) || to - 3_600_000;
  if (from >= to) return res.status(400).json({ error: 'Thời điểm bắt đầu phải trước thời điểm kết thúc' });
  from = Math.max(from, to - 31 * 86_400_000);   // tối đa 31 ngày
  const data = await db.history(id, from, to);
  res.json({ ...data, from, to, commands: await db.pumpCommands(id, 20), wifi: await db.wifiRequests(id, 10) });
});

// --- Tài khoản (NV5, quản trị viên) ---
app.get('/api/users', auth.requireAdmin, async (req, res) => res.json(await db.listUsers()));

app.post('/api/users', auth.requireAdmin, async (req, res) => {
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');
  const role = req.body?.role === 'admin' ? 'admin' : 'user';
  if (!/^[A-Za-z0-9_.-]{3,32}$/.test(username)) return res.status(400).json({ error: 'Tên đăng nhập 3–32 ký tự, không dấu, không khoảng trắng' });
  if (password.length < 6) return res.status(400).json({ error: 'Mật khẩu ít nhất 6 ký tự' });
  if (await db.findUserByName(username)) return res.status(409).json({ error: 'Tên đăng nhập đã có' });
  await db.addUser(username, auth.hashPassword(password), role);
  res.json(await db.listUsers());
});

app.patch('/api/users/:id', auth.requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const target = await db.findUserById(id);
  if (!target) return res.status(404).json({ error: 'Không có tài khoản này' });
  const body = req.body || {};
  const change = {};
  if (body.role !== undefined) change.role = body.role === 'admin' ? 'admin' : 'user';
  if (body.active !== undefined) change.active = Boolean(body.active);
  if (body.password !== undefined) {
    if (String(body.password).length < 6) return res.status(400).json({ error: 'Mật khẩu ít nhất 6 ký tự' });
    change.hash = auth.hashPassword(String(body.password));
  }
  // Không để hệ thống mất quản trị viên cuối cùng
  const losesAdmin = target.role === 'admin' && target.active && (change.role === 'user' || change.active === false);
  if (losesAdmin && (await db.countActiveAdmins()) <= 1) {
    return res.status(400).json({ error: 'Phải còn ít nhất một quản trị viên đang hoạt động' });
  }
  await db.updateUser(id, change);
  res.json(await db.listUsers());
});

app.use((err, req, res, next) => {   // lỗi bất ngờ (vd mất kết nối database)
  console.error(err);
  res.status(500).json({ error: 'Lỗi máy chủ: ' + err.message });
});

// WebSocket chỉ nhận trình duyệt đã đăng nhập
io.use(async (socket, next) => {
  try {
    socket.data.user = await auth.verifyToken(socket.handshake.auth?.token);
  } catch {
    socket.data.user = null;
  }
  if (!socket.data.user) return next(new Error('unauthorized'));
  next();
});
io.on('connection', (socket) => {
  socket.emit('backend', { mqtt: mqttOk });
  socket.emit('devices', allViews());   // trình duyệt vừa mở: gửi ngay toàn bộ trạng thái
});

// ---------- 2. MQTT: backend là một client của broker, có tài khoản, qua TLS ----------
const client = mqtt.connect(MQTT_URL, {
  username: process.env.MQTT_USER,
  password: process.env.MQTT_PASS,
  clientId: 'backend-' + crypto.randomBytes(4).toString('hex'),   // ID ngẫu nhiên, không trùng ESP32
  reconnectPeriod: 3000,                                           // R9: rớt kết nối thì 3 giây thử lại
});

client.on('connect', () => {
  mqttOk = true;
  client.subscribe(`${PREFIX}/+/#`, { qos: 1 });   // mọi thiết bị, mọi topic dưới PREFIX
  console.log('Đã nối MQTT broker', MQTT_URL, '- nghe', `${PREFIX}/+/#`);
  io.emit('backend', { mqtt: true });
  emitAll();
});
client.on('close', () => {
  if (!mqttOk) return;   // đang thử nối lại và đã báo rồi
  mqttOk = false;
  io.emit('backend', { mqtt: false });
  emitAll();
});
client.on('error', (err) => console.error('Lỗi MQTT:', err.message));

client.on('message', (t, payload) => {
  handleMessage(t, payload.toString()).catch((err) => console.error('Lỗi xử lý', t, err.message));
});

function parseJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}
const inRange = (v, min, max) => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;

async function handleMessage(t, msg) {
  if (!t.startsWith(PREFIX + '/')) return;
  const parts = t.slice(PREFIX.length + 1).split('/');   // [deviceId, tên topic...]
  const id = parts[0];
  const name = parts.slice(1).join('/');
  if (!devices.has(id)) return;          // thiết bị chưa được khai báo (NV1) -> bỏ qua
  const l = liveOf(id);

  if (name === 'status') {                // R3: "online" khi ESP32 nối, "offline" do Last Will hoặc trước khi đổi WiFi
    const online = msg === 'online';
    if (online === l.online) return;
    l.online = online;
    l.onlineAt = Date.now();
    l.noData = false;
    await db.setDeviceStatus(id, online ? 'online' : 'offline');
    emitDevice(id);
  } else if (name === 'sensor') {         // NV7: số đo mỗi 5 giây
    const d = parseJson(msg);
    if (!d) return;
    // R1, NV13: giá trị lỗi (null) hoặc ngoài khoảng đo của cảm biến thì không lưu
    const temp = inRange(d.temp, -5, 60) ? d.temp : null;
    const hum = inRange(d.hum, 5, 100) ? d.hum : null;
    const soil = inRange(d.soil, 0, 100) ? Math.round(d.soil) : null;
    l.tempErr = temp === null;
    l.soilErr = soil === null;
    if (temp !== null) { l.temp = temp; l.hum = hum; }
    if (soil !== null) l.soil = soil;
    if (d.pump === 0 || d.pump === 1) l.pump = d.pump;
    l.lastData = Date.now();
    l.noData = false;
    if (!l.online) { l.online = true; await db.setDeviceStatus(id, 'online'); }
    if (temp !== null || hum !== null || soil !== null) await db.addReading(id, temp, hum, soil);   // R5
    await db.touchDevice(id, l.pump, typeof d.ssid === 'string' ? d.ssid : null);
    if (typeof d.ssid === 'string') devices.get(id).wifiSsid = d.ssid;
    io.emit('reading', { deviceId: id, ts: l.lastData, temp, hum, soil });
    emitDevice(id);
    if (soil !== null) autoControl(id);
  } else if (name === 'pump/state') {     // R4: phản hồi trạng thái thật của bơm
    const d = parseJson(msg);
    if (!d || (d.state !== 0 && d.state !== 1)) return;
    const before = l.pump;
    l.pump = d.state;
    await db.setPumpState(id, d.state);
    const p = pendingPump.get(d.cmdId);
    if (p) {
      clearTimeout(p.timer);
      pendingPump.delete(d.cmdId);
      const ok = d.state === p.state;     // bơm đúng trạng thái được yêu cầu chưa
      await db.finishPumpCommand(d.cmdId, ok ? 'ok' : 'failed');
      io.emit('pumpResult', { deviceId: id, cmdId: d.cmdId, ok,
        error: ok ? null : 'Thiết bị đã nhận lệnh nhưng bơm không đổi trạng thái (lỗi I2C hoặc relay)' });
    } else if (!d.cmdId && before !== null && before !== d.state) {
      // Bơm tự đổi trạng thái, không do lệnh nào (vd Arduino tự tắt sau 60 giây): ghi lịch sử
      await db.addPumpCommand(newId('d'), id, null, d.state, 'device', 'ok');
    }
    emitDevice(id);
  } else if (name === 'wifi/result') {    // R7: kết quả đổi WiFi
    const d = parseJson(msg);
    if (!d || !pendingWifi.has(d.cmdId)) return;
    if (d.ok && typeof d.ssid === 'string') {
      await db.setWifiSsid(id, d.ssid);
      devices.get(id).wifiSsid = d.ssid;
    }
    await finishWifi(d.cmdId, d.ok ? 'ok' : 'failed', d.reason || null, d.ssid);
  }
  // pump/set và wifi/set cũng khớp PREFIX/+/# (là lệnh của chính backend) -> bỏ qua
}

// Gửi lệnh bơm có mã lệnh; quá 5 giây không có phản hồi thì báo lỗi (R4)
async function sendPump(id, state, source, userId = null) {
  const cmdId = newId('p');
  await db.addPumpCommand(cmdId, id, userId, state, source);
  const timer = setTimeout(async () => {
    pendingPump.delete(cmdId);
    await db.finishPumpCommand(cmdId, 'timeout').catch(() => {});
    io.emit('pumpResult', { deviceId: id, cmdId, ok: false, error: 'Quá 5 giây thiết bị không phản hồi' });
    emitDevice(id);
  }, PUMP_TIMEOUT_MS);
  pendingPump.set(cmdId, { deviceId: id, state, timer });
  client.publish(topic(id, 'pump/set'), JSON.stringify({ cmdId, state }), { qos: 1, retain: false });   // lệnh cũ không chạy lại
  emitDevice(id);
  return cmdId;
}

async function finishWifi(cmdId, status, reason, ssid) {
  const p = pendingWifi.get(cmdId);
  if (!p) return;
  clearTimeout(p.timer);
  pendingWifi.delete(cmdId);
  await db.finishWifiRequest(cmdId, status, reason).catch(() => {});
  io.emit('wifiResult', { deviceId: p.deviceId, cmdId, ok: status === 'ok', status, reason, ssid });
  emitDevice(p.deviceId);
}

// ---------- 3. Tưới tự động kiểu "bơm ngắn rồi chờ ngấm" ----------
// Đất khô hơn ngưỡng -> bơm waterSec giây -> tắt -> chờ 60 giây cho nước ngấm tới cảm biến -> đo lại.
function autoControl(id) {
  const d = devices.get(id);
  const l = liveOf(id);
  if (!d?.auto || !l.online || l.pump !== 0 || l.soil === null || l.soilErr) return;
  const r = autoRun.get(id) || { stopTimer: null, lastWaterEnd: 0 };
  autoRun.set(id, r);
  if (r.stopTimer) return;                            // đang trong một lần tưới
  if (l.soil >= d.soilMin) return;                    // đất còn đủ ẩm
  if (Date.now() - r.lastWaterEnd < SOAK_MS) return;  // vừa tưới xong, đang chờ ngấm
  sendPump(id, 1, 'auto').catch((e) => console.error(e.message));
  r.stopTimer = setTimeout(() => {
    sendPump(id, 0, 'auto').catch((e) => console.error(e.message));
    r.stopTimer = null;
    r.lastWaterEnd = Date.now();
  }, d.waterSec * 1000);
}

// ---------- 4. Giám sát (NV11): thiết bị online mà 30 giây không có số đo thì cảnh báo ----------
setInterval(() => {
  const now = Date.now();
  for (const id of devices.keys()) {
    const l = liveOf(id);
    const since = Math.max(l.lastData || 0, l.onlineAt || 0);
    const noData = l.online && now - since > NO_DATA_MS;
    if (noData !== l.noData) {
      l.noData = noData;
      emitDevice(id);
    }
  }
}, 5000);

// Mỗi giờ xoá số đo cũ hơn 30 ngày để database không phình mãi
setInterval(() => db.deleteReadingsOlderThan(30).catch((e) => console.error(e.message)), 3_600_000);

// ---------- Khởi động: tạo bảng, tạo quản trị viên đầu tiên, nạp danh sách thiết bị ----------
(async () => {
  await db.init();
  await auth.seedAdmin();
  for (const d of await db.listDevices()) devices.set(d.deviceId, d);
  server.listen(PORT, () => console.log(`Backend chạy ở cổng ${PORT}, ${devices.size} thiết bị đã khai báo`));
})().catch((err) => {
  console.error('Không khởi động được:', err);
  process.exit(1);
});
