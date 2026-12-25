// app.js - Chạy trên trình duyệt
//
// Trang web nói chuyện với backend bằng 2 cách:
//   - HTTP (hàm goiAPI): khi trang muốn gửi hoặc hỏi gì đó, ví dụ đăng nhập, bật bơm, xem lịch sử
//   - WebSocket (hàm moWebSocket): backend tự đẩy số đo mới xuống, trang không cần tải lại
//
// Trang web KHÔNG nói chuyện trực tiếp với ESP32 và không biết gì về MQTT.

const DIA_CHI_BACKEND = window.BACKEND_URL;       // đặt trong config.js

// ---------- Biến toàn cục ----------
let token = localStorage.getItem('token');        // thẻ đăng nhập, lưu trong trình duyệt để tải lại trang không phải đăng nhập lại
let nguoiDung = null;                             // { id, username, role }
let socket = null;                                // kết nối WebSocket
let danhSach = [];                                // danh sách thiết bị do backend gửi
let maDangChon = localStorage.getItem('device');  // mã thiết bị đang xem
let mqttDaNoi = false;                            // backend đã nối được broker chưa
let dangChoBom = false;                           // vừa bấm nút bơm, đang chờ thiết bị phản hồi
let bieuDo = null;

// ==================== CÁC HÀM NHỎ DÙNG CHUNG ====================

// Lấy một phần tử trên trang theo id
function lay(id) {
  return document.getElementById(id);
}

function hienChu(id, chu) {
  lay(id).textContent = chu;
}

// Hiện thông báo: chữ xám là bình thường, chữ đỏ là lỗi
function hienThongBao(id, chu, laLoi) {
  hienChu(id, chu);
  if (laLoi) {
    lay(id).className = 'error';
  } else {
    lay(id).className = 'muted';
  }
}

// Nhãn trạng thái: xanh là tốt, đỏ là không tốt
function hienNhan(id, tot, chu) {
  hienChu(id, chu);
  if (tot) {
    lay(id).className = 'badge ok';
  } else {
    lay(id).className = 'badge off';
  }
}

function doiGio(thoiDiem) {
  if (!thoiDiem) return '--';
  return new Date(thoiDiem).toLocaleString('vi-VN');
}

// Đổi số thành chữ. Không có số (cảm biến lỗi) thì hiện "--"
function doiSo(so, soChuSoLe) {
  if (so === null) return '--';
  return so.toFixed(soChuSoLe);
}

// Thay các ký tự đặc biệt của HTML, để tên do người dùng nhập không chèn được mã lạ vào trang
function anToan(chu) {
  return String(chu)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

// Thiết bị đang xem, chưa có thì là undefined
function thietBiDangChon() {
  return danhSach.find((tb) => tb.deviceId === maDangChon);
}

// Gửi yêu cầu HTTP tới backend, kèm token. Backend báo lỗi thì ném lỗi để nơi gọi hiện ra.
// Ví dụ: await goiAPI('POST', '/api/devices/esp01/pump', { on: true })
async function goiAPI(phuongThuc, duongDan, duLieu) {
  const tuyChon = {
    method: phuongThuc,
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
  };
  if (duLieu) {
    tuyChon.body = JSON.stringify(duLieu);
  }
  const traLoi = await fetch(DIA_CHI_BACKEND + duongDan, tuyChon);
  const ketQua = await traLoi.json();

  if (traLoi.status === 401 && nguoiDung) {       // đang dùng mà thẻ hết hạn
    dangXuat('Phiên đăng nhập đã hết hạn, hãy đăng nhập lại');
  }
  if (!traLoi.ok) {
    throw new Error(ketQua.error);
  }
  return ketQua;
}

// ==================== ĐĂNG NHẬP, ĐĂNG XUẤT ====================

lay('loginForm').onsubmit = async (e) => {
  e.preventDefault();                             // không cho trình duyệt tải lại trang
  hienChu('loginMsg', '');
  try {
    const ketQua = await goiAPI('POST', '/api/login', {
      username: lay('loginUser').value,
      password: lay('loginPass').value,
    });
    token = ketQua.token;
    localStorage.setItem('token', token);
    lay('loginPass').value = '';
    vaoTrangChinh(ketQua.user);
  } catch (loi) {
    hienChu('loginMsg', loi.message);
  }
};

lay('logoutBtn').onclick = () => {
  dangXuat('');
};

function vaoTrangChinh(user) {
  nguoiDung = user;
  xoaManHinhCu();
  lay('loginView').hidden = true;
  lay('appView').hidden = false;
  if (user.role === 'admin') {
    hienChu('userInfo', user.username + ' (quản trị viên)');
    document.body.classList.add('is-admin');      // style.css chỉ hiện tab Quản trị khi có lớp này
  } else {
    hienChu('userInfo', user.username + ' (người dùng)');
  }
  moWebSocket();
}

function dangXuat(thongBao) {
  token = null;
  nguoiDung = null;
  localStorage.removeItem('token');
  if (socket) {
    socket.disconnect();
    socket = null;
  }
  xoaManHinhCu();
  lay('appView').hidden = true;
  lay('loginView').hidden = false;
  hienChu('loginMsg', thongBao);
}

// Xoá dữ liệu của người đăng nhập trước, để người sau không nhìn thấy
function xoaManHinhCu() {
  document.body.classList.remove('is-admin');
  moTab('dashboard');
  danhSach = [];
  dangChoBom = false;
  ['deviceTable', 'userTable', 'pumpHistory', 'alerts', 'deviceSelect',
    'pumpMsg', 'setupMsg', 'wifiMsg', 'deviceMsg', 'userMsg'].forEach((id) => {
    lay(id).innerHTML = '';
  });
  if (bieuDo) {
    bieuDo.destroy();
    bieuDo = null;
  }
}

// ==================== WEBSOCKET: NHẬN DỮ LIỆU MỚI TỪ BACKEND ====================

function moWebSocket() {
  // io() là hàm của thư viện Socket.IO. Địa chỉ rỗng thì nối về chính nơi đang mở trang
  socket = io(DIA_CHI_BACKEND || undefined, { auth: { token: token } });

  socket.on('connect', () => {
    hienNhan('backendBadge', true, 'Backend: đã nối');
  });
  socket.on('disconnect', () => {
    hienNhan('backendBadge', false, 'Backend: mất kết nối');
  });
  socket.on('connect_error', (loi) => {
    if (loi.message === 'unauthorized') {
      dangXuat('Phiên đăng nhập đã hết hạn, hãy đăng nhập lại');
    } else {
      hienNhan('backendBadge', false, 'Backend: không nối được');
    }
  });

  // Backend báo tình trạng kết nối với MQTT broker
  socket.on('backend', (tin) => {
    mqttDaNoi = tin.mqtt;
    veCanhBao();
  });

  // Toàn bộ danh sách thiết bị (lúc vừa mở trang, hoặc khi thêm bớt thiết bị)
  socket.on('devices', (ds) => {
    danhSach = ds;
    dangChoBom = false;
    veDanhSachChon();
    veLaiTatCa();
  });

  // Một thiết bị có thông tin mới (số đo, trạng thái bơm, online/offline)
  socket.on('device', (moi) => {
    danhSach = danhSach.map((cu) => {             // thay thiết bị cũ bằng bản mới
      if (cu.deviceId === moi.deviceId) return moi;
      return cu;
    });
    veLaiTatCa();
  });

  // Kết quả lệnh bơm: thành công, thất bại, hoặc quá 5 giây
  socket.on('pumpResult', (ketQua) => {
    if (!dangChoBom || ketQua.deviceId !== maDangChon) {
      return;                                     // trang này không bấm nút thì không cần thông báo
    }
    dangChoBom = false;
    if (ketQua.ok) {
      hienThongBao('pumpMsg', 'Thiết bị đã xác nhận', false);
    } else {
      hienThongBao('pumpMsg', ketQua.error, true);
    }
    veMayBom();
  });

  // Kết quả đổi WiFi
  socket.on('wifiResult', (ketQua) => {
    if (ketQua.deviceId !== maDangChon || nguoiDung.role !== 'admin') {
      return;
    }
    if (ketQua.ok) {
      hienThongBao('wifiMsg', 'Đã chuyển sang mạng ' + ketQua.ssid, false);
    } else {
      hienThongBao('wifiMsg', 'Không đổi được: ' + ketQua.reason, true);
    }
  });
}

// ==================== CHỌN THIẾT BỊ ====================

function veDanhSachChon() {
  if (!thietBiDangChon() && danhSach.length > 0) {
    maDangChon = danhSach[0].deviceId;            // chưa chọn thì lấy thiết bị đầu tiên
  }
  let html = '';
  danhSach.forEach((tb) => {
    html += '<option value="' + tb.deviceId + '">' + anToan(tb.name) + ' (' + tb.deviceId + ')</option>';
  });
  lay('deviceSelect').innerHTML = html;
  lay('deviceSelect').value = maDangChon;
  lay('deviceSelect').hidden = (danhSach.length === 0);
  lay('noDevice').hidden = (danhSach.length > 0);
}

lay('deviceSelect').onchange = () => {
  maDangChon = lay('deviceSelect').value;
  localStorage.setItem('device', maDangChon);
  dangChoBom = false;
  hienChu('pumpMsg', '');
  hienChu('wifiMsg', '');
  veLaiTatCa();
  if (lay('analytics').classList.contains('active')) {
    taiLichSu();
  }
};

function veLaiTatCa() {
  veCanhBao();
  veSoDo();
  veMayBom();
  veCaiDat();
  if (nguoiDung.role === 'admin') {
    veBangThietBi();
  }
}

// ==================== CẢNH BÁO ====================

function veCanhBao() {
  const tb = thietBiDangChon();
  let html = '';
  function them(chu) {
    html += '<div class="alert">' + anToan(chu) + '</div>';
  }

  if (!mqttDaNoi) {
    them('Backend chưa nối được MQTT broker');
  }
  if (!tb) {
    hienNhan('deviceBadge', false, 'Chưa có thiết bị');
  } else if (!tb.online) {
    hienNhan('deviceBadge', false, 'Thiết bị: offline');
    them('Thiết bị ' + tb.name + ' đang OFFLINE');
  } else {
    hienNhan('deviceBadge', true, 'Thiết bị: online');
    if (tb.noData) them('Đã hơn 30 giây không nhận được số đo từ thiết bị');
    if (tb.tempErr) them('Cảm biến DHT11 (nhiệt độ, độ ẩm không khí) đang lỗi');
    if (tb.soilErr) them('Cảm biến độ ẩm đất đang lỗi');
  }
  lay('alerts').innerHTML = html;
}

// ==================== TAB DASHBOARD ====================

function veSoDo() {
  const tb = thietBiDangChon();
  if (!tb) {
    return;
  }
  hienChu('soil', doiSo(tb.soil, 0));
  hienChu('temp', doiSo(tb.temp, 1));
  hienChu('hum', doiSo(tb.hum, 0));

  // Thanh ngang dài theo phần trăm. Khô hơn ngưỡng thì đổi màu cam (lớp "dry" trong style.css)
  lay('soilBar').style.width = tb.soil + '%';
  if (tb.soil !== null && tb.soil < tb.soilMin) {
    lay('soilBar').className = 'dry';
  } else {
    lay('soilBar').className = '';
  }
  if (tb.lastData) {
    hienChu('soilAt', 'Cập nhật lúc ' + doiGio(tb.lastData));
  } else {
    hienChu('soilAt', 'Chưa có dữ liệu');
  }
}

function veMayBom() {
  const tb = thietBiDangChon();
  if (!tb) {
    lay('pumpBtn').disabled = true;
    return;
  }
  if (tb.pump === 1) {
    hienChu('pumpText', 'Đang BƠM');
    lay('pumpText').className = 'big on';
    hienChu('pumpBtn', 'Tắt bơm');
  } else if (tb.pump === 0) {
    hienChu('pumpText', 'Đang TẮT');
    lay('pumpText').className = 'big';
    hienChu('pumpBtn', 'Bật bơm');
  } else {
    hienChu('pumpText', '--');                    // chưa biết bơm đang thế nào
  }
  // Khoá nút khi: offline, chưa biết trạng thái, đang tưới tự động, hoặc đang chờ phản hồi lệnh trước
  lay('pumpBtn').disabled = !tb.online || tb.pump === null || tb.auto || dangChoBom;
  lay('autoNote').hidden = !tb.auto;
}

lay('pumpBtn').onclick = async () => {
  const tb = thietBiDangChon();
  const muonBat = (tb.pump === 0);                // bơm đang tắt thì bấm là bật, và ngược lại
  dangChoBom = true;
  veMayBom();                                     // khoá nút ngay để không bấm được 2 lần
  hienThongBao('pumpMsg', 'Đã gửi lệnh, chờ thiết bị phản hồi (tối đa 5 giây)...', false);
  try {
    await goiAPI('POST', '/api/devices/' + tb.deviceId + '/pump', { on: muonBat });
    // Tới đây mới là "đã gửi lệnh". Kết quả thật về sau, qua WebSocket (tin pumpResult)
  } catch (loi) {
    dangChoBom = false;                           // backend từ chối (ví dụ thiết bị offline)
    hienThongBao('pumpMsg', loi.message, true);
    veMayBom();
  }
};

// ==================== TAB SETUP: TƯỚI TỰ ĐỘNG ====================

function veCaiDat() {
  const tb = thietBiDangChon();
  // Người dùng đang gõ trong form thì không ghi đè
  if (!tb || lay('setupForm').contains(document.activeElement)) {
    return;
  }
  lay('autoMode').checked = tb.auto;
  lay('soilMin').value = tb.soilMin;
  lay('waterSec').value = tb.waterSec;
}

lay('setupForm').onsubmit = async (e) => {
  e.preventDefault();
  try {
    await goiAPI('POST', '/api/devices/' + maDangChon + '/settings', {
      auto: lay('autoMode').checked,
      soilMin: Number(lay('soilMin').value),
      waterSec: Number(lay('waterSec').value),
    });
    hienThongBao('setupMsg', 'Đã lưu', false);
  } catch (loi) {
    hienThongBao('setupMsg', loi.message, true);
  }
};

// ==================== CHUYỂN TAB ====================

function moTab(ten) {
  document.querySelectorAll('nav button').forEach((nut) => {
    nut.classList.toggle('active', nut.dataset.tab === ten);
  });
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.classList.toggle('active', tab.id === ten);
  });
}

document.querySelectorAll('nav button').forEach((nut) => {
  nut.onclick = () => {
    moTab(nut.dataset.tab);
    if (nut.dataset.tab === 'analytics') {
      taiLichSu();
    }
    if (nut.dataset.tab === 'admin') {
      taiTaiKhoan();
    }
  };
});

// ==================== TAB ANALYTICS: BIỂU ĐỒ VÀ THỐNG KÊ ====================

lay('range').onchange = () => {
  const tuChon = (lay('range').value === 'custom');
  lay('customRange').hidden = !tuChon;
  if (!tuChon) {
    taiLichSu();
  }
};

lay('loadBtn').onclick = () => {
  taiLichSu();
};

async function taiLichSu() {
  if (!maDangChon) {
    return;
  }
  // Khoảng thời gian cần xem, tính bằng mili giây
  let den = Date.now();
  let tu = den - Number(lay('range').value) * 60000;     // ô chọn tính bằng phút
  if (lay('range').value === 'custom') {
    tu = new Date(lay('fromTime').value).getTime();
    den = new Date(lay('toTime').value).getTime();
    if (!tu || !den) {
      alert('Hãy chọn đủ thời điểm bắt đầu và kết thúc');
      return;
    }
  }

  try {
    const kq = await goiAPI('GET', '/api/devices/' + maDangChon + '/history?from=' + tu + '&to=' + den);
    veBieuDo(kq.points);
    veThongKe(kq.stats);
    veLichSuBom(kq.commands);
  } catch (loi) {
    alert(loi.message);
  }
}

function veThongKe(tk) {
  hienChu('soilMinV', doiSo(tk.soilMin, 0));
  hienChu('soilMaxV', doiSo(tk.soilMax, 0));
  hienChu('soilAvgV', doiSo(tk.soilAvg, 0));
  hienChu('tempMinV', doiSo(tk.tempMin, 1));
  hienChu('tempMaxV', doiSo(tk.tempMax, 1));
  hienChu('tempAvgV', doiSo(tk.tempAvg, 1));
  hienChu('humMinV', doiSo(tk.humMin, 0));
  hienChu('humMaxV', doiSo(tk.humMax, 0));
  hienChu('humAvgV', doiSo(tk.humAvg, 0));
  hienChu('countV', tk.count);
}

const TEN_NGUON = { web: 'Web', auto: 'Tự động', device: 'Thiết bị tự đổi' };
const TEN_KET_QUA = { pending: 'Đang chờ', ok: 'Thành công', failed: 'Thất bại', timeout: 'Quá thời gian' };

function veLichSuBom(cacLenh) {
  let html = '';
  cacLenh.forEach((lenh) => {
    let viec = 'Tắt';
    if (lenh.state === 1) viec = 'Bật';
    html += '<tr><td>' + doiGio(lenh.createdAt) + '</td><td>' + viec + '</td>'
      + '<td>' + TEN_NGUON[lenh.source] + '</td><td>' + anToan(lenh.username || '-') + '</td>'
      + '<td class="st-' + lenh.status + '">' + TEN_KET_QUA[lenh.status] + '</td></tr>';
  });
  lay('pumpHistory').innerHTML = html;
}

// Vẽ biểu đồ bằng thư viện Chart.js: 3 đường, trục trái là %, trục phải là °C
function veBieuDo(cacDiem) {
  if (bieuDo) {
    bieuDo.destroy();                             // xoá biểu đồ cũ rồi vẽ lại
  }
  bieuDo = new Chart(lay('chart'), {
    type: 'line',
    data: {
      labels: cacDiem.map((d) => doiGio(d.ts)),
      datasets: [
        { label: 'Độ ẩm đất (%)', data: cacDiem.map((d) => d.soil), borderColor: '#16a34a', yAxisID: 'phanTram', pointRadius: 0 },
        { label: 'Nhiệt độ (°C)', data: cacDiem.map((d) => d.temp), borderColor: '#ea580c', yAxisID: 'nhietDo', pointRadius: 0 },
        { label: 'Độ ẩm không khí (%)', data: cacDiem.map((d) => d.hum), borderColor: '#2563eb', yAxisID: 'phanTram', pointRadius: 0 },
      ],
    },
    options: {
      animation: false,
      scales: {
        x: { ticks: { maxTicksLimit: 8 } },
        phanTram: { position: 'left', min: 0, max: 100 },
        nhietDo: { position: 'right' },
      },
    },
  });
}

// ==================== TAB QUẢN TRỊ: THIẾT BỊ ====================

function veBangThietBi() {
  let html = '';
  danhSach.forEach((tb) => {
    let nhan = '<span class="badge off">offline</span>';
    if (tb.online) nhan = '<span class="badge ok">online</span>';
    html += '<tr><td>' + tb.deviceId + '</td><td>' + anToan(tb.name) + '</td><td>' + nhan + '</td>'
      + '<td>' + anToan(tb.wifiSsid || '--') + '</td><td>' + doiGio(tb.lastData) + '</td>'
      + '<td><button class="link danger" onclick="xoaThietBi(\'' + tb.deviceId + '\')">Xoá</button></td></tr>';
  });
  lay('deviceTable').innerHTML = html;

  const tb = thietBiDangChon();
  if (tb) {
    hienChu('wifiDeviceName', tb.name + ' (' + tb.deviceId + ')');
    hienChu('wifiCurrent', tb.wifiSsid || '--');
  }
  lay('wifiBtn').disabled = !tb || !tb.online || tb.wifiPending;
}

async function xoaThietBi(id) {
  if (!confirm('Xoá thiết bị ' + id + '? Toàn bộ số đo và lịch sử của thiết bị này sẽ bị xoá.')) {
    return;
  }
  try {
    await goiAPI('DELETE', '/api/devices/' + id);
  } catch (loi) {
    hienThongBao('deviceMsg', loi.message, true);
  }
}

lay('deviceForm').onsubmit = async (e) => {
  e.preventDefault();
  try {
    await goiAPI('POST', '/api/devices', { deviceId: lay('newDeviceId').value, name: lay('newDeviceName').value });
    lay('deviceForm').reset();                    // xoá trắng các ô nhập
    hienThongBao('deviceMsg', 'Đã khai báo thiết bị', false);
  } catch (loi) {
    hienThongBao('deviceMsg', loi.message, true);
  }
};

// ==================== TAB QUẢN TRỊ: ĐỔI WIFI ====================

lay('wifiForm').onsubmit = async (e) => {
  e.preventDefault();
  try {
    await goiAPI('POST', '/api/devices/' + maDangChon + '/wifi', { ssid: lay('wifiSsid').value, pass: lay('wifiPass').value });
    lay('wifiPass').value = '';
    hienThongBao('wifiMsg', 'Đã gửi, thiết bị đang thử mạng mới (chờ tối đa 90 giây)...', false);
  } catch (loi) {
    hienThongBao('wifiMsg', loi.message, true);
  }
};

// ==================== TAB QUẢN TRỊ: TÀI KHOẢN ====================

async function taiTaiKhoan() {
  try {
    veBangTaiKhoan(await goiAPI('GET', '/api/users'));
  } catch (loi) {
    hienThongBao('userMsg', loi.message, true);
  }
}

function veBangTaiKhoan(cacTaiKhoan) {
  let html = '';
  cacTaiKhoan.forEach((u) => {
    let chonAdmin = '';
    let danhDau = '';
    if (u.role === 'admin') chonAdmin = 'selected';
    if (u.active) danhDau = 'checked';
    html += '<tr><td>' + anToan(u.username) + '</td>'
      + '<td><select onchange="suaTaiKhoan(' + u.id + ', { role: this.value })">'
      + '<option value="user">Người dùng</option><option value="admin" ' + chonAdmin + '>Quản trị viên</option></select></td>'
      + '<td><input type="checkbox" ' + danhDau + ' onchange="suaTaiKhoan(' + u.id + ', { active: this.checked })"></td>'
      + '<td><button class="link" onclick="datLaiMatKhau(' + u.id + ')">Đặt lại mật khẩu</button></td></tr>';
  });
  lay('userTable').innerHTML = html;
}

// thayDoi là một trong: { role: ... }, { active: ... }, { password: ... }
async function suaTaiKhoan(id, thayDoi) {
  try {
    veBangTaiKhoan(await goiAPI('PATCH', '/api/users/' + id, thayDoi));
    hienThongBao('userMsg', 'Đã lưu', false);
  } catch (loi) {
    await taiTaiKhoan();                          // vẽ lại bảng theo giá trị cũ
    hienThongBao('userMsg', loi.message, true);
  }
}

function datLaiMatKhau(id) {
  const matKhau = prompt('Mật khẩu mới (ít nhất 6 ký tự):');
  if (matKhau) {
    suaTaiKhoan(id, { password: matKhau });
  }
}

lay('userForm').onsubmit = async (e) => {
  e.preventDefault();
  try {
    veBangTaiKhoan(await goiAPI('POST', '/api/users', {
      username: lay('newUser').value,
      password: lay('newPass').value,
      role: lay('newRole').value,
    }));
    lay('userForm').reset();
    hienThongBao('userMsg', 'Đã thêm tài khoản', false);
  } catch (loi) {
    hienThongBao('userMsg', loi.message, true);
  }
};

// ==================== KHI VỪA MỞ TRANG ====================
// Còn token cũ thì hỏi backend xem còn dùng được không, được thì vào thẳng trang chính
async function moTrang() {
  if (!token) {
    return;
  }
  try {
    vaoTrangChinh(await goiAPI('GET', '/api/me'));
  } catch (loi) {
    dangXuat('');
  }
}
moTrang();
