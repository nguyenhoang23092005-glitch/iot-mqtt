// app.js - Chạy trên trình duyệt: HTTP để đọc/gửi, WebSocket (Socket.IO) để nhận dữ liệu mới ngay
const API = window.BACKEND_URL || '';                 // "" = cùng địa chỉ với trang web
const $ = (id) => document.getElementById(id);
const fmtTime = (ts) => new Date(ts).toLocaleTimeString('vi-VN');
const SOURCE = { web: 'Web', auto: 'Tự động', device: 'Thiết bị' };

let ledOn = null;       // trạng thái đèn thật do ESP32 báo
let online = false;     // ESP32 có đang nối broker không
let autoMode = false;
let chart = null;

// ---------- Chuyển tab ----------
document.querySelectorAll('nav button').forEach((btn) => {
  btn.onclick = () => {
    document.querySelectorAll('nav button, .tab').forEach((el) => el.classList.remove('active'));
    btn.classList.add('active');
    $(btn.dataset.tab).classList.add('active');
    if (btn.dataset.tab === 'analytics') loadHistory();
  };
});

// ---------- HTTP: hàm gọi API dùng chung ----------
async function api(path, body) {
  const options = body
    ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
    : {};
  const res = await fetch(API + path, options);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

// ---------- WebSocket: backend đẩy dữ liệu xuống, trang tự cập nhật ----------
const socket = io(API || undefined);                  // undefined = nối về chính trang đang mở

socket.on('connect', () => setBadge('backendBadge', true, 'Backend: đã nối'));
socket.on('disconnect', () => setBadge('backendBadge', false, 'Backend: mất kết nối'));
socket.on('state', (s) => {                           // toàn bộ trạng thái, nhận khi vừa nối
  if (s.temp !== null) showTemp(s.temp, s.tempAt);
  showOnline(s.online && s.mqtt);
  showLed(s.led);
  showSettings(s.settings);
});
socket.on('temp', (d) => { showTemp(d.temp, d.ts); addChartPoint(d); });
socket.on('led', (on) => showLed(on));
socket.on('online', (on) => showOnline(on));
socket.on('settings', (s) => showSettings(s));

// ---------- Dashboard ----------
function showTemp(t, ts) {
  $('temp').textContent = t.toFixed(1);
  $('tempAt').textContent = 'Cập nhật lúc ' + fmtTime(ts);
}

function showLed(on) {
  ledOn = on;
  $('ledText').textContent = on === null ? '--' : on ? 'Đang BẬT' : 'Đang TẮT';
  $('ledText').className = 'big ' + (on ? 'on' : '');
  $('ledMsg').textContent = '';
  updateLedButton();
}

function showOnline(on) {
  online = on;
  setBadge('deviceBadge', on, on ? 'ESP32: online' : 'ESP32: offline');
  updateLedButton();
}

function updateLedButton() {
  $('ledBtn').disabled = !online || ledOn === null || autoMode;
  $('ledBtn').textContent = ledOn ? 'Tắt đèn' : 'Bật đèn';
  $('autoNote').hidden = !autoMode;
}

$('ledBtn').onclick = async () => {
  $('ledBtn').disabled = true;                        // chống bấm liên tục
  $('ledMsg').textContent = 'Đã gửi lệnh, chờ ESP32 xác nhận...';
  try {
    await api('/api/led', { on: !ledOn });
  } catch (err) {
    $('ledMsg').textContent = err.message;
  }
  setTimeout(updateLedButton, 3000);                  // ESP32 không trả lời trong 3 giây: mở lại nút
};

function setBadge(id, ok, text) {
  $(id).textContent = text;
  $(id).className = 'badge ' + (ok ? 'ok' : 'off');
}

// ---------- Setup ----------
function showSettings(s) {
  autoMode = s.auto;
  $('autoMode').checked = s.auto;
  $('threshold').value = s.threshold;
  updateLedButton();
}

$('setupForm').onsubmit = async (e) => {
  e.preventDefault();                                 // không tải lại trang
  try {
    await api('/api/settings', { auto: $('autoMode').checked, threshold: Number($('threshold').value) });
    $('setupMsg').textContent = 'Đã lưu';
  } catch (err) {
    $('setupMsg').textContent = err.message;
  }
};

// ---------- Analytics ----------
$('range').onchange = loadHistory;

async function loadHistory() {
  try {
    const data = await api('/api/history?minutes=' + $('range').value);
    drawChart(data.points);
    const s = data.stats;
    $('sMin').textContent = s.count ? s.min.toFixed(1) + ' °C' : '--';
    $('sMax').textContent = s.count ? s.max.toFixed(1) + ' °C' : '--';
    $('sAvg').textContent = s.count ? s.avg.toFixed(1) + ' °C' : '--';
    $('sCount').textContent = s.count;
    $('ledEvents').innerHTML = data.ledEvents.length
      ? data.ledEvents.map((e) =>
          `<tr><td>${new Date(e.ts).toLocaleString('vi-VN')}</td><td>${e.state ? 'Bật' : 'Tắt'}</td><td>${SOURCE[e.source] || e.source}</td></tr>`
        ).join('')
      : '<tr><td colspan="3" class="muted">Chưa có</td></tr>';
  } catch (err) {
    console.error(err);
  }
}

function drawChart(points) {
  const labels = points.map((p) => fmtTime(p.ts));
  const values = points.map((p) => p.temp);
  if (chart) {                                        // đã có biểu đồ: chỉ thay dữ liệu
    chart.data.labels = labels;
    chart.data.datasets[0].data = values;
    chart.update();
    return;
  }
  chart = new Chart($('chart'), {
    type: 'line',
    data: { labels, datasets: [{ label: 'Nhiệt độ (°C)', data: values, borderColor: '#2563eb', pointRadius: 0, tension: 0.3 }] },
    options: { animation: false, plugins: { legend: { display: false } }, scales: { x: { ticks: { maxTicksLimit: 8 } } } },
  });
}

function addChartPoint(d) {                           // điểm mới từ WebSocket: thêm vào cuối biểu đồ
  if (!chart || !$('analytics').classList.contains('active')) return;
  chart.data.labels.push(fmtTime(d.ts));
  chart.data.datasets[0].data.push(d.temp);
  chart.update();
}
