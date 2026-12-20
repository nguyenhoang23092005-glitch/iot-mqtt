// app.js - Chạy trên trình duyệt: HTTP (có token đăng nhập) để đọc/gửi, WebSocket (Socket.IO) để nhận dữ liệu mới ngay
const API = window.BACKEND_URL || '';                 // "" = cùng địa chỉ với trang web
const $ = (id) => document.getElementById(id);
const fmtTime = (ts) => new Date(ts).toLocaleTimeString('vi-VN');
const fmtDateTime = (ts) => (ts ? new Date(ts).toLocaleString('vi-VN') : '--');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const SOURCE = { web: 'Web', auto: 'Tự động', device: 'Thiết bị tự đổi' };
const STATUS = { pending: 'Đang chờ', ok: 'Thành công', failed: 'Thất bại', timeout: 'Quá thời gian' };

// Lưu tạm trong trình duyệt; trình duyệt chặn bộ nhớ thì vẫn chạy, chỉ phải đăng nhập lại khi tải trang
const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* bỏ qua */ } },
  del: (k) => { try { localStorage.removeItem(k); } catch { /* bỏ qua */ } },
};

let token = store.get('token');
let me = null;                // { id, username, role }
let socket = null;
const devices = new Map();    // deviceId -> thông tin thiết bị do backend gửi
let currentId = store.get('device');
let backendMqtt = false;
let pumpCmdId = null;         // lệnh bơm đang chờ phản hồi
let wifiCmdId = null;
let chart = null;

const cur = () => devices.get(currentId);

// ================= Đăng nhập =================
$('loginForm').onsubmit = async (e) => {
  e.preventDefault();
  $('loginMsg').textContent = '';
  try {
    const data = await api('/api/login', { username: $('loginUser').value, password: $('loginPass').value });
    token = data.token;
    store.set('token', token);
    $('loginPass').value = '';
    start(data.user);
  } catch (err) {
    $('loginMsg').textContent = err.message;
  }
};

$('logoutBtn').onclick = () => logout();

function logout(message = '') {
  token = null;
  me = null;
  store.del('token');
  if (socket) socket.disconnect();
  socket = null;
  $('appView').hidden = true;
  $('loginView').hidden = false;
  $('loginMsg').textContent = message;
  resetView();
}

// Xoá mọi thứ của phiên trước: về tab Dashboard, xoá bảng quản trị, thông báo, biểu đồ.
// Không làm vậy thì người đăng nhập sau (vd tài khoản người dùng) thấy lại màn hình của admin.
function resetView() {
  document.body.classList.remove('is-admin');
  showTab('dashboard');
  devices.clear();
  pumpCmdId = null;
  wifiCmdId = null;
  for (const id of ['deviceTable', 'userTable', 'wifiHistory', 'pumpHistory', 'alerts', 'deviceSelect']) $(id).innerHTML = '';
  for (const id of ['pumpMsg', 'setupMsg', 'wifiMsg', 'deviceMsg', 'userMsg']) $(id).textContent = '';
  if (chart) { chart.destroy(); chart = null; }
}

function showTab(name) {
  document.querySelectorAll('nav button, .tab').forEach((el) => el.classList.remove('active'));
  document.querySelector(`nav button[data-tab="${name}"]`).classList.add('active');
  $(name).classList.add('active');
}

// ---------- HTTP: hàm gọi API dùng chung, tự gửi token ----------
async function api(path, body, method) {
  const options = { method: method || (body ? 'POST' : 'GET'), headers: {} };
  if (token) options.headers.Authorization = 'Bearer ' + token;
  if (body) {
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  const res = await fetch(API + path, options);
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/api/login') logout('Phiên đăng nhập đã hết hạn, hãy đăng nhập lại');
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

// Mở trang: còn token cũ thì thử dùng lại
if (token) api('/api/me').then(start).catch(() => logout());

function start(user) {
  me = user;
  $('loginView').hidden = true;
  $('appView').hidden = false;
  $('userInfo').textContent = `${user.username} (${user.role === 'admin' ? 'quản trị viên' : 'người dùng'})`;
  resetView();                                          // luôn mở ở Dashboard, không còn dữ liệu phiên trước
  document.body.classList.toggle('is-admin', user.role === 'admin');
  connectSocket();
}

// ================= WebSocket: backend đẩy dữ liệu xuống, trang tự cập nhật (R2) =================
function connectSocket() {
  socket = io(API || undefined, { auth: { token } });   // gửi token khi mở kết nối
  socket.on('connect', () => setBadge('backendBadge', true, 'Backend: đã nối'));
  socket.on('disconnect', () => { setBadge('backendBadge', false, 'Backend: mất kết nối'); renderAlerts(); });
  socket.on('connect_error', (err) => {
    if (err.message === 'unauthorized') logout('Phiên đăng nhập đã hết hạn, hãy đăng nhập lại');
    else setBadge('backendBadge', false, 'Backend: không nối được');
  });
  socket.on('backend', (b) => { backendMqtt = b.mqtt; renderAlerts(); });
  socket.on('devices', (list) => {
    devices.clear();
    list.forEach((d) => devices.set(d.deviceId, d));
    renderDeviceSelect();
    renderAll();
  });
  socket.on('device', (d) => {
    devices.set(d.deviceId, d);
    if (d.deviceId === currentId) renderAll();
    else renderAdminDevices();
  });
  socket.on('reading', (r) => { if (r.deviceId === currentId) addChartPoint(r); });
  socket.on('pumpResult', (r) => {
    if (r.cmdId !== pumpCmdId) return;
    pumpCmdId = null;
    showMsg('pumpMsg', r.ok ? 'Thiết bị đã xác nhận' : r.error, !r.ok);
    renderPump();
  });
  socket.on('wifiResult', (r) => {
    if (r.cmdId === wifiCmdId) wifiCmdId = null;
    if (r.deviceId !== currentId) return;
    showMsg('wifiMsg', r.ok ? `Đã chuyển sang mạng "${r.ssid}"` : `Không đổi được: ${r.reason || STATUS[r.status]}`, !r.ok);
    loadWifiHistory();
  });
}

// ================= Chọn thiết bị =================
function renderDeviceSelect() {
  if (!devices.has(currentId)) currentId = devices.keys().next().value ?? null;
  $('deviceSelect').innerHTML = [...devices.values()]
    .map((d) => `<option value="${esc(d.deviceId)}">${esc(d.name)} (${esc(d.deviceId)})</option>`).join('');
  $('deviceSelect').value = currentId ?? '';
  $('deviceSelect').hidden = devices.size === 0;
  $('noDevice').hidden = devices.size > 0;
}

$('deviceSelect').onchange = () => {
  currentId = $('deviceSelect').value;
  store.set('device', currentId);
  $('pumpMsg').textContent = '';
  $('wifiMsg').textContent = '';
  renderAll();
  if ($('analytics').classList.contains('active')) loadHistory();
};

function renderAll() {
  renderAlerts();
  renderDashboard();
  renderSetup();
  renderAdminDevices();
}

// ================= Cảnh báo (R3, NV11, NV13) =================
function renderAlerts() {
  const d = cur();
  const list = [];
  if (socket && !socket.connected) list.push('Mất kết nối tới backend, dữ liệu đang hiển thị có thể đã cũ');
  else if (!backendMqtt) list.push('Backend chưa nối được MQTT broker');
  if (d) {
    if (!d.online) list.push(`Thiết bị ${d.name} đang OFFLINE`);
    else if (d.noData) list.push('Đã hơn 30 giây không nhận được số đo từ thiết bị');
    if (d.online && d.lastData && d.tempErr) list.push('Cảm biến DHT11 (nhiệt độ, độ ẩm không khí) đang lỗi');
    if (d.online && d.lastData && d.soilErr) list.push('Cảm biến độ ẩm đất đang lỗi');
  }
  $('alerts').innerHTML = list.map((m) => `<div class="alert">${esc(m)}</div>`).join('');
  setBadge('deviceBadge', !!d?.online, d ? `Thiết bị: ${d.online ? 'online' : 'offline'}` : 'Chưa có thiết bị');
}

// ================= Dashboard =================
function renderDashboard() {
  const d = cur();
  const okTemp = d && !d.tempErr;                     // cảm biến đang lỗi: không hiện số cũ
  const okSoil = d && !d.soilErr;
  $('soil').textContent = okSoil ? d.soil ?? '--' : '--';
  $('soilBar').style.width = (d?.soil ?? 0) + '%';
  $('soilBar').className = d && d.soil !== null && d.soil < d.soilMin ? 'dry' : '';   // dưới ngưỡng: thanh màu cam
  $('soilAt').textContent = d?.lastData ? 'Cập nhật lúc ' + fmtTime(d.lastData) : 'Chưa có dữ liệu';
  $('temp').textContent = okTemp && d.temp !== null ? d.temp.toFixed(1) : '--';
  $('hum').textContent = okTemp ? d.hum ?? '--' : '--';
  renderPump();
}

function renderPump() {
  const d = cur();
  const on = d?.pump;
  $('pumpText').textContent = on === null || on === undefined ? '--' : on ? 'Đang BƠM' : 'Đang TẮT';
  $('pumpText').className = 'big ' + (on ? 'on' : '');
  $('pumpBtn').disabled = !d || !d.online || on === null || d.auto || !!pumpCmdId;
  $('pumpBtn').textContent = on ? 'Tắt bơm' : 'Bật bơm';
  $('autoNote').hidden = !d?.auto;
}

$('pumpBtn').onclick = async () => {
  const d = cur();
  $('pumpBtn').disabled = true;                       // chống bấm liên tục
  showMsg('pumpMsg', 'Đã gửi lệnh, chờ thiết bị phản hồi (tối đa 5 giây)...');
  try {
    const r = await api(`/api/devices/${encodeURIComponent(d.deviceId)}/pump`, { on: !d.pump });
    pumpCmdId = r.cmdId;                              // kết quả về qua sự kiện pumpResult
  } catch (err) {
    showMsg('pumpMsg', err.message, true);
  }
  renderPump();
};

function setBadge(id, ok, text) {
  $(id).textContent = text;
  $(id).className = 'badge ' + (ok ? 'ok' : 'off');
}

function showMsg(id, text, isError = false) {
  $(id).textContent = text;
  $(id).className = isError ? 'error' : 'muted';
}

// ================= Setup =================
function renderSetup() {
  const d = cur();
  if (!d || document.activeElement?.closest('#setupForm')) return;   // đang sửa thì không ghi đè
  $('autoMode').checked = d.auto;
  $('soilMin').value = d.soilMin;
  $('waterSec').value = d.waterSec;
}

$('setupForm').onsubmit = async (e) => {
  e.preventDefault();                                 // không tải lại trang
  try {
    await api(`/api/devices/${encodeURIComponent(currentId)}/settings`, {
      auto: $('autoMode').checked,
      soilMin: Number($('soilMin').value),
      waterSec: Number($('waterSec').value),
    });
    showMsg('setupMsg', 'Đã lưu');
  } catch (err) {
    showMsg('setupMsg', err.message, true);
  }
};

// ================= Chuyển tab =================
document.querySelectorAll('nav button').forEach((btn) => {
  btn.onclick = () => {
    showTab(btn.dataset.tab);
    if (btn.dataset.tab === 'analytics') loadHistory();
    if (btn.dataset.tab === 'admin') { loadUsers(); loadWifiHistory(); }
  };
});

// ================= Analytics (R6) =================
const toLocalInput = (ts) => new Date(ts - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 16);

$('range').onchange = () => {
  const custom = $('range').value === 'custom';
  $('customRange').hidden = !custom;
  if (custom && !$('fromTime').value) {
    $('toTime').value = toLocalInput(Date.now());
    $('fromTime').value = toLocalInput(Date.now() - 86_400_000);
  }
  if (!custom) loadHistory();
};
$('loadBtn').onclick = () => loadHistory();

function selectedRange() {
  if ($('range').value === 'custom') {
    return { from: new Date($('fromTime').value).getTime(), to: new Date($('toTime').value).getTime() };
  }
  const to = Date.now();
  return { from: to - Number($('range').value) * 60_000, to };
}

async function loadHistory() {
  if (!currentId) return;
  const { from, to } = selectedRange();
  if (!Number.isFinite(from) || !Number.isFinite(to)) return;
  try {
    const data = await api(`/api/devices/${encodeURIComponent(currentId)}/history?from=${from}&to=${to}`);
    drawChart(data.points, to - from > 86_400_000);
    const s = data.stats;
    const show = (v, digits = 0) => (v === null ? '--' : Number(v).toFixed(digits));
    for (const k of ['soil', 'hum']) {
      $(k + 'MinV').textContent = show(s[k + 'Min']);
      $(k + 'MaxV').textContent = show(s[k + 'Max']);
      $(k + 'AvgV').textContent = show(s[k + 'Avg']);
    }
    $('tempMinV').textContent = show(s.tempMin, 1);
    $('tempMaxV').textContent = show(s.tempMax, 1);
    $('tempAvgV').textContent = show(s.tempAvg, 1);
    $('countV').textContent = s.count;
    $('waterV').textContent = s.waterings;
    $('pumpHistory').innerHTML = data.commands.length
      ? data.commands.map((c) => `<tr><td>${fmtDateTime(c.createdAt)}</td><td>${c.state ? 'Bật' : 'Tắt'}</td>
          <td>${SOURCE[c.source] || esc(c.source)}</td><td>${esc(c.username || '-')}</td>
          <td class="st-${c.status}">${STATUS[c.status] || esc(c.status)}</td></tr>`).join('')
      : '<tr><td colspan="5" class="muted">Chưa có</td></tr>';
  } catch (err) {
    console.error(err);
  }
}

let chartLong = false;
function drawChart(points, long) {
  chartLong = long;
  const label = (ts) => (long ? new Date(ts).toLocaleString('vi-VN', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : fmtTime(ts));
  const labels = points.map((p) => label(p.ts));
  const sets = [points.map((p) => p.soil), points.map((p) => p.temp), points.map((p) => p.hum)];
  if (chart) {                                        // đã có biểu đồ: chỉ thay dữ liệu
    chart.data.labels = labels;
    sets.forEach((data, i) => { chart.data.datasets[i].data = data; });
    chart.update();
    return;
  }
  const line = (labelText, data, color, axis) => ({ label: labelText, data, borderColor: color, yAxisID: axis, pointRadius: 0, tension: 0.3, spanGaps: true });
  chart = new Chart($('chart'), {
    type: 'line',
    data: {
      labels,
      datasets: [
        line('Độ ẩm đất (%)', sets[0], '#16a34a', 'yPct'),
        line('Nhiệt độ (°C)', sets[1], '#ea580c', 'yTemp'),
        line('Độ ẩm không khí (%)', sets[2], '#2563eb', 'yPct'),
      ],
    },
    options: {
      animation: false,
      scales: {
        x: { ticks: { maxTicksLimit: 8 } },
        yPct: { position: 'left', min: 0, max: 100, title: { display: true, text: '%' } },
        yTemp: { position: 'right', grid: { drawOnChartArea: false }, title: { display: true, text: '°C' } },
      },
    },
  });
}

function addChartPoint(r) {                           // điểm mới từ WebSocket: thêm vào cuối biểu đồ
  if (!chart || chartLong || $('range').value === 'custom' || !$('analytics').classList.contains('active')) return;
  chart.data.labels.push(fmtTime(r.ts));
  chart.data.datasets[0].data.push(r.soil);
  chart.data.datasets[1].data.push(r.temp);
  chart.data.datasets[2].data.push(r.hum);
  chart.update();
}

// ================= Quản trị: thiết bị (NV1) =================
function renderAdminDevices() {
  if (me?.role !== 'admin') return;
  $('deviceTable').innerHTML = [...devices.values()].map((d) => `<tr>
      <td><code>${esc(d.deviceId)}</code></td><td>${esc(d.name)}</td>
      <td><span class="badge ${d.online ? 'ok' : 'off'}">${d.online ? 'online' : 'offline'}</span></td>
      <td>${esc(d.wifiSsid || '--')}</td><td>${fmtDateTime(d.lastData)}</td>
      <td><button class="link danger" data-del="${esc(d.deviceId)}">Xoá</button></td></tr>`).join('')
    || '<tr><td colspan="6" class="muted">Chưa có thiết bị</td></tr>';
  const d = cur();
  $('wifiDeviceName').textContent = d ? `${d.name} (${d.deviceId})` : '';
  $('wifiCurrent').textContent = d?.wifiSsid || '--';
  $('wifiBtn').disabled = !d || !d.online || d.wifiPending;
}

$('deviceTable').onclick = async (e) => {
  const id = e.target.dataset.del;
  if (!id || !confirm(`Xoá thiết bị ${id}? Toàn bộ số đo và lịch sử của thiết bị này sẽ bị xoá.`)) return;
  try {
    await api(`/api/devices/${encodeURIComponent(id)}`, null, 'DELETE');
  } catch (err) {
    showMsg('deviceMsg', err.message, true);
  }
};

$('deviceForm').onsubmit = async (e) => {
  e.preventDefault();
  try {
    const d = await api('/api/devices', { deviceId: $('newDeviceId').value, name: $('newDeviceName').value });
    $('newDeviceId').value = '';
    $('newDeviceName').value = '';
    showMsg('deviceMsg', `Đã khai báo ${d.deviceId}`);
    if (!currentId) { currentId = d.deviceId; store.set('device', currentId); }
  } catch (err) {
    showMsg('deviceMsg', err.message, true);
  }
};

// ================= Quản trị: đổi WiFi (NV4) =================
$('wifiForm').onsubmit = async (e) => {
  e.preventDefault();
  try {
    const r = await api(`/api/devices/${encodeURIComponent(currentId)}/wifi`, { ssid: $('wifiSsid').value, pass: $('wifiPass').value });
    wifiCmdId = r.cmdId;
    $('wifiPass').value = '';
    showMsg('wifiMsg', 'Đã gửi, thiết bị đang thử mạng mới (chờ tối đa 90 giây)...');
    loadWifiHistory();
  } catch (err) {
    showMsg('wifiMsg', err.message, true);
  }
};

async function loadWifiHistory() {
  if (me?.role !== 'admin' || !currentId) return;
  try {
    const data = await api(`/api/devices/${encodeURIComponent(currentId)}/history?from=${Date.now() - 60_000}`);
    $('wifiHistory').innerHTML = data.wifi.map((w) => `<tr><td>${fmtDateTime(w.createdAt)}</td><td>${esc(w.ssid)}</td>
        <td>${esc(w.username || '-')}</td><td class="st-${w.status}" title="${esc(w.reason || '')}">${STATUS[w.status] || esc(w.status)}</td></tr>`).join('')
      || '<tr><td colspan="4" class="muted">Chưa có</td></tr>';
  } catch (err) {
    console.error(err);
  }
}

// ================= Quản trị: tài khoản (NV5) =================
async function loadUsers() {
  if (me?.role !== 'admin') return;
  try {
    renderUsers(await api('/api/users'));
  } catch (err) {
    showMsg('userMsg', err.message, true);
  }
}

function renderUsers(users) {
  $('userTable').innerHTML = users.map((u) => `<tr data-id="${u.id}">
      <td>${esc(u.username)}${u.id === me.id ? ' (bạn)' : ''}</td>
      <td><select data-act="role"><option value="user" ${u.role === 'user' ? 'selected' : ''}>Người dùng</option>
          <option value="admin" ${u.role === 'admin' ? 'selected' : ''}>Quản trị viên</option></select></td>
      <td><input type="checkbox" data-act="active" ${u.active ? 'checked' : ''}></td>
      <td><button class="link" data-act="pass">Đặt lại mật khẩu</button></td></tr>`).join('');
}

async function updateUser(id, change) {
  try {
    renderUsers(await api(`/api/users/${id}`, change, 'PATCH'));
    showMsg('userMsg', 'Đã lưu');
  } catch (err) {
    showMsg('userMsg', err.message, true);
    loadUsers();                                      // trả lại giá trị cũ trên bảng
  }
}

$('userTable').onchange = (e) => {
  const id = e.target.closest('tr').dataset.id;
  if (e.target.dataset.act === 'role') updateUser(id, { role: e.target.value });
  if (e.target.dataset.act === 'active') updateUser(id, { active: e.target.checked });
};
$('userTable').onclick = (e) => {
  if (e.target.dataset.act !== 'pass') return;
  const password = prompt('Mật khẩu mới (ít nhất 6 ký tự):');
  if (password) updateUser(e.target.closest('tr').dataset.id, { password });
};

$('userForm').onsubmit = async (e) => {
  e.preventDefault();
  try {
    renderUsers(await api('/api/users', { username: $('newUser').value, password: $('newPass').value, role: $('newRole').value }));
    $('newUser').value = '';
    $('newPass').value = '';
    showMsg('userMsg', 'Đã thêm tài khoản');
  } catch (err) {
    showMsg('userMsg', err.message, true);
  }
};
