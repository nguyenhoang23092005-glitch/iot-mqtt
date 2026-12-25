// db.js - Mọi câu lệnh SQL đọc và ghi database PostgreSQL (Supabase)
// Mỗi hàm ở đây chỉ chạy một câu SQL. Các file khác muốn dùng database thì gọi các hàm này.
const { Pool } = require('pg');

if (!process.env.DATABASE_URL) {
  console.error('Thiếu biến môi trường DATABASE_URL (chuỗi kết nối tới Supabase)');
  process.exit(1);
}

// Supabase bắt buộc kết nối có mã hoá (ssl). Database chạy trên máy mình thì không cần.
let ssl = { rejectUnauthorized: false };
if (process.env.DATABASE_URL.includes('localhost')) {
  ssl = false;
}
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: ssl });

// Kết nối đang rảnh bị Supabase ngắt: chỉ in ra, lần sau pool tự mở kết nối mới
pool.on('error', (err) => {
  console.error('Lỗi kết nối database:', err.message);
});

// Chạy một câu SQL, trả về mảng các dòng kết quả.
// $1, $2... trong câu SQL được thay bằng giá trị trong mảng thamSo. Làm vậy (thay vì ghép chuỗi)
// thì người dùng không chèn được câu SQL lạ vào (chống SQL injection).
async function chaySQL(cauLenh, thamSo) {
  const ketQua = await pool.query(cauLenh, thamSo);
  return ketQua.rows;
}

// ==================== TẠO BẢNG ====================
// IF NOT EXISTS: bảng có rồi thì bỏ qua, nên chạy lại nhiều lần không mất dữ liệu
async function taoBang() {
  // Tài khoản. password_hash là mật khẩu đã băm, không lưu mật khẩu gốc
  await chaySQL(`CREATE TABLE IF NOT EXISTS users (
    id            SERIAL PRIMARY KEY,
    username      TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    role          TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'user')),
    active        BOOLEAN NOT NULL DEFAULT TRUE,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);

  // Thiết bị và cấu hình tưới tự động của nó
  await chaySQL(`CREATE TABLE IF NOT EXISTS devices (
    device_id  TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    status     TEXT NOT NULL DEFAULT 'offline',
    pump_state SMALLINT,
    wifi_ssid  TEXT,
    last_seen  TIMESTAMPTZ,
    auto_mode  BOOLEAN NOT NULL DEFAULT FALSE,
    soil_min   SMALLINT NOT NULL DEFAULT 35,
    water_sec  SMALLINT NOT NULL DEFAULT 5
  )`);

  // Số đo. Giá trị NULL nghĩa là cảm biến lỗi lúc đo
  await chaySQL(`CREATE TABLE IF NOT EXISTS readings (
    id          BIGSERIAL PRIMARY KEY,
    device_id   TEXT NOT NULL REFERENCES devices ON DELETE CASCADE,
    temp        REAL,
    hum         REAL,
    soil        SMALLINT,
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await chaySQL('CREATE INDEX IF NOT EXISTS idx_readings_dev_time ON readings (device_id, recorded_at)');

  // Lịch sử lệnh bơm. source: web / auto / device. status: pending / ok / failed / timeout
  await chaySQL(`CREATE TABLE IF NOT EXISTS pump_commands (
    cmd_id     TEXT PRIMARY KEY,
    device_id  TEXT NOT NULL REFERENCES devices ON DELETE CASCADE,
    user_id    INTEGER REFERENCES users ON DELETE SET NULL,
    state      SMALLINT NOT NULL,
    source     TEXT NOT NULL,
    status     TEXT NOT NULL DEFAULT 'pending',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    done_at    TIMESTAMPTZ
  )`);

  // Các lần đổi WiFi. KHÔNG lưu mật khẩu WiFi
  await chaySQL(`CREATE TABLE IF NOT EXISTS wifi_requests (
    cmd_id     TEXT PRIMARY KEY,
    device_id  TEXT NOT NULL REFERENCES devices ON DELETE CASCADE,
    user_id    INTEGER REFERENCES users ON DELETE SET NULL,
    ssid       TEXT NOT NULL,
    status     TEXT NOT NULL DEFAULT 'pending',
    reason     TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    done_at    TIMESTAMPTZ
  )`);
}

// ==================== TÀI KHOẢN ====================
async function timTaiKhoanTheoTen(ten) {
  const dong = await chaySQL('SELECT * FROM users WHERE username = $1', [ten]);
  return dong[0];                              // không tìm thấy thì là undefined
}

async function timTaiKhoanTheoId(id) {
  const dong = await chaySQL('SELECT * FROM users WHERE id = $1', [id]);
  return dong[0];
}

async function danhSachTaiKhoan() {
  return chaySQL('SELECT id, username, role, active FROM users ORDER BY id');
}

async function themTaiKhoan(ten, matKhauBam, quyen) {
  await chaySQL('INSERT INTO users (username, password_hash, role) VALUES ($1, $2, $3)', [ten, matKhauBam, quyen]);
}

async function doiQuyen(id, quyen) {
  await chaySQL('UPDATE users SET role = $2 WHERE id = $1', [id, quyen]);
}

async function khoaHoacMoTaiKhoan(id, hoatDong) {
  await chaySQL('UPDATE users SET active = $2 WHERE id = $1', [id, hoatDong]);
}

async function doiMatKhau(id, matKhauBam) {
  await chaySQL('UPDATE users SET password_hash = $2 WHERE id = $1', [id, matKhauBam]);
}

// ==================== THIẾT BỊ ====================
async function danhSachThietBi() {
  return chaySQL('SELECT * FROM devices ORDER BY device_id');
}

async function themThietBi(id, ten) {
  await chaySQL('INSERT INTO devices (device_id, name) VALUES ($1, $2)', [id, ten]);
}

async function xoaThietBi(id) {
  await chaySQL('DELETE FROM devices WHERE device_id = $1', [id]);
}

async function luuTrangThaiMang(id, trangThai) {
  await chaySQL('UPDATE devices SET status = $2, last_seen = now() WHERE device_id = $1', [id, trangThai]);
}

async function luuTrangThaiBom(id, bom) {
  await chaySQL('UPDATE devices SET pump_state = $2, last_seen = now() WHERE device_id = $1', [id, bom]);
}

async function luuTenWifi(id, tenWifi) {
  await chaySQL('UPDATE devices SET wifi_ssid = $2 WHERE device_id = $1', [id, tenWifi]);
}

async function luuCaiDatTuoi(id, tuDong, nguongDat, soGiay) {
  await chaySQL('UPDATE devices SET auto_mode = $2, soil_min = $3, water_sec = $4 WHERE device_id = $1',
    [id, tuDong, nguongDat, soGiay]);
}

// ==================== SỐ ĐO ====================
async function luuSoDo(id, nhietDo, doAmKK, doAmDat) {
  await chaySQL('INSERT INTO readings (device_id, temp, hum, soil) VALUES ($1, $2, $3, $4)',
    [id, nhietDo, doAmKK, doAmDat]);
}

// Số đo để vẽ biểu đồ. Một ngày có khoảng 17 000 số đo, vẽ hết thì quá nhiều.
// Nên chia khoảng thời gian thành các đoạn dài soGiay giây, mỗi đoạn lấy trung bình thành một điểm.
//   epoch       = số giây tính từ năm 1970
//   floor(a/b)*b = làm tròn xuống, để các số đo trong cùng một đoạn có cùng giá trị ts rồi gộp lại (GROUP BY)
async function laySoDoVeBieuDo(id, tu, den, soGiay) {
  return chaySQL(`
    SELECT (floor(extract(epoch FROM recorded_at) / $4::int) * $4::int * 1000)::float AS ts,
           AVG(temp)::float AS temp, AVG(hum)::float AS hum, AVG(soil)::float AS soil
    FROM readings
    WHERE device_id = $1 AND recorded_at BETWEEN $2 AND $3
    GROUP BY 1 ORDER BY 1`, [id, tu, den, soGiay]);
}

// Thấp nhất, cao nhất, trung bình. MIN, MAX, AVG tự bỏ qua giá trị NULL (cảm biến lỗi)
async function layThongKe(id, tu, den) {
  const dong = await chaySQL(`
    SELECT COUNT(*)::int AS count,
      MIN(soil) AS "soilMin", MAX(soil) AS "soilMax", AVG(soil)::float AS "soilAvg",
      MIN(temp) AS "tempMin", MAX(temp) AS "tempMax", AVG(temp)::float AS "tempAvg",
      MIN(hum)  AS "humMin",  MAX(hum)  AS "humMax",  AVG(hum)::float  AS "humAvg"
    FROM readings
    WHERE device_id = $1 AND recorded_at BETWEEN $2 AND $3`, [id, tu, den]);
  return dong[0];
}

// ==================== LỆNH BƠM ====================
async function themLenhBom(maLenh, idThietBi, idNguoiDung, trangThai, nguon, ketQua) {
  await chaySQL('INSERT INTO pump_commands (cmd_id, device_id, user_id, state, source, status) VALUES ($1, $2, $3, $4, $5, $6)',
    [maLenh, idThietBi, idNguoiDung, trangThai, nguon, ketQua]);
}

async function ghiKetQuaLenhBom(maLenh, ketQua) {
  await chaySQL('UPDATE pump_commands SET status = $2, done_at = now() WHERE cmd_id = $1', [maLenh, ketQua]);
}

// LEFT JOIN để lấy thêm tên người bấm. Lệnh tự động không có người bấm thì tên là NULL
async function lichSuBom(idThietBi) {
  return chaySQL(`
    SELECT c.state, c.source, c.status, c.created_at AS "createdAt", u.username
    FROM pump_commands c LEFT JOIN users u ON u.id = c.user_id
    WHERE c.device_id = $1 ORDER BY c.created_at DESC LIMIT 20`, [idThietBi]);
}

// ==================== ĐỔI WIFI ====================
async function themYeuCauWifi(maLenh, idThietBi, idNguoiDung, tenWifi) {
  await chaySQL('INSERT INTO wifi_requests (cmd_id, device_id, user_id, ssid) VALUES ($1, $2, $3, $4)',
    [maLenh, idThietBi, idNguoiDung, tenWifi]);
}

async function ghiKetQuaWifi(maLenh, ketQua, lyDo) {
  await chaySQL('UPDATE wifi_requests SET status = $2, reason = $3, done_at = now() WHERE cmd_id = $1',
    [maLenh, ketQua, lyDo]);
}

module.exports = {
  taoBang,
  timTaiKhoanTheoTen, timTaiKhoanTheoId, danhSachTaiKhoan, themTaiKhoan, doiQuyen, khoaHoacMoTaiKhoan, doiMatKhau,
  danhSachThietBi, themThietBi, xoaThietBi, luuTrangThaiMang, luuTrangThaiBom, luuTenWifi, luuCaiDatTuoi,
  luuSoDo, laySoDoVeBieuDo, layThongKe,
  themLenhBom, ghiKetQuaLenhBom, lichSuBom,
  themYeuCauWifi, ghiKetQuaWifi,
};
