// app.js - Chạy trên trình duyệt: HTTP để đọc/gửi, WebSocket (Socket.IO) để nhận dữ liệu mới ngay
const API = window.BACKEND_URL || '';                 // "" = cùng địa chỉ với trang web
const $ = (id) => document.getElementById(id);
const fmtTime = (ts) => new Date(ts).toLocaleTimeString('vi-VN');
const SOURCE = { web: 'Web', auto: 'Tự động', device: 'Thiết bị' };

let pumpOn = null;      // trạng thái bơm thật do ESP32 báo
let online = false;     // ESP32 có đang nối broker không
let autoMode = false;
let soilMin = 35;       // ngưỡng khô, để tô màu thanh độ ẩm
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
  if (s.soil !== null) showSoil(s.soil, s.soilAt);
  if (s.temp !== null) showTemp(s.temp);
  showOnline(s.online && s.mqtt);
  showPump(s.pump);
  showSettings(s.settings);
});
socket.on('soil', (d) => { showSoil(d.soil, d.ts); addChartPoint(d.ts, null, d.soil); });
socket.on('temp', (d) => { showTemp(d.temp); addChartPoint(d.ts, d.temp, null); });
socket.on('pump', (on) => showPump(on));
socket.on('online', (on) => showOnline(on));
socket.on('settings', (s) => showSettings(s));

// ---------- Dashboard ----------
function showSoil(s, ts) {
  $('soil').textContent = s;
  $('soilBar').style.width = s + '%';
  $('soilBar').className = s < soilMin ? 'dry' : '';          // dưới ngưỡng: thanh màu cam
  $('soilAt').textContent = 'Cập nhật lúc ' + fmtTime(ts);
}

function showTemp(t) {
  $('temp').textContent = t.toFixed(1);
}

function showPump(on) {
  pumpOn = on;
  $('pumpText').textContent = on === null ? '--' : on ? 'Đang BƠM' : 'Đang TẮT';
  $('pumpText').className = 'big ' + (on ? 'on' : '');
  $('pumpMsg').textContent = '';
  updatePumpButton();
}

function showOnline(on) {
  online = on;
  setBadge('deviceBadge', on, on ? 'ESP32: online' : 'ESP32: offline');
  updatePumpButton();
}

function updatePumpButton() {
  $('pumpBtn').disabled = !online || pumpOn === null || autoMode;
  $('pumpBtn').textContent = pumpOn ? 'Tắt bơm' : 'Bật bơm';
  $('autoNote').hidden = !autoMode;
}

$('pumpBtn').onclick = async () => {
  $('pumpBtn').disabled = true;                       // chống bấm liên tục
  $('pumpMsg').textContent = 'Đã gửi lệnh, chờ ESP32 xác nhận...';
  try {
    await api('/api/pump', { on: !pumpOn });
  } catch (err) {
    $('pumpMsg').textContent = err.message;
  }
  setTimeout(updatePumpButton, 3000);                 // ESP32 không trả lời trong 3 giây: mở lại nút
};

function setBadge(id, ok, text) {
  $(id).textContent = text;
  $(id).className = 'badge ' + (ok ? 'ok' : 'off');
}

// ---------- Setup ----------
function showSettings(s) {
  autoMode = s.auto;
  soilMin = s.soilMin;
  $('autoMode').checked = s.auto;
  $('soilMin').value = s.soilMin;
  $('waterSec').value = s.waterSec;
  updatePumpButton();
}

$('setupForm').onsubmit = async (e) => {
  e.preventDefault();                                 // không tải lại trang
  try {
    await api('/api/settings', {
      auto: $('autoMode').checked,
      soilMin: Number($('soilMin').value),
      waterSec: Number($('waterSec').value),
    });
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
    $('sMin').textContent = s.count ? s.soilMin + ' %' : '--';
    $('sMax').textContent = s.count ? s.soilMax + ' %' : '--';
    $('sAvg').textContent = s.count ? s.soilAvg + ' %' : '--';
    $('sWater').textContent = s.waterings;
    $('pumpEvents').innerHTML = data.pumpEvents.length
      ? data.pumpEvents.map((e) =>
          `<tr><td>${new Date(e.ts).toLocaleString('vi-VN')}</td><td>${e.state ? 'Chạy' : 'Tắt'}</td><td>${SOURCE[e.source] || e.source}</td></tr>`
        ).join('')
      : '<tr><td colspan="3" class="muted">Chưa có</td></tr>';
  } catch (err) {
    console.error(err);
  }
}

function drawChart(points) {
  const labels = points.map((p) => fmtTime(p.ts));
  const soil = points.map((p) => p.soil);
  const temp = points.map((p) => p.temp);
  if (chart) {                                        // đã có biểu đồ: chỉ thay dữ liệu
    chart.data.labels = labels;
    chart.data.datasets[0].data = soil;
    chart.data.datasets[1].data = temp;
    chart.update();
    return;
  }
  chart = new Chart($('chart'), {
    type: 'line',
    data: {
      labels,
      datasets: [
        { label: 'Độ ẩm đất (%)', data: soil, borderColor: '#16a34a', yAxisID: 'ySoil', pointRadius: 0, tension: 0.3, spanGaps: true },
        { label: 'Nhiệt độ (°C)', data: temp, borderColor: '#ea580c', yAxisID: 'yTemp', pointRadius: 0, tension: 0.3, spanGaps: true },
      ],
    },
    options: {
      animation: false,
      scales: {
        x: { ticks: { maxTicksLimit: 8 } },
        ySoil: { position: 'left', min: 0, max: 100, title: { display: true, text: 'Độ ẩm đất (%)' } },
        yTemp: { position: 'right', grid: { drawOnChartArea: false }, title: { display: true, text: 'Nhiệt độ (°C)' } },
      },
    },
  });
}

function addChartPoint(ts, temp, soil) {              // điểm mới từ WebSocket: thêm vào cuối biểu đồ
  if (!chart || !$('analytics').classList.contains('active')) return;
  chart.data.labels.push(fmtTime(ts));
  chart.data.datasets[0].data.push(soil);
  chart.data.datasets[1].data.push(temp);
  chart.update();
}
