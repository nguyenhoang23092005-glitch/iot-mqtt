// db.js - Lưu dữ liệu vào PostgreSQL
// - Có biến DATABASE_URL (Supabase khi deploy): nối tới PostgreSQL thật, dữ liệu không mất khi Render khởi động lại.
// - Không có DATABASE_URL (chạy thử trên máy): dùng PGlite, một PostgreSQL chạy ngay trong Node.js,
//   dữ liệu nằm trong thư mục ./pgdata. Hai cách dùng cùng câu lệnh SQL.
let pool;
if (process.env.DATABASE_URL) {
  const { Pool } = require('pg');
  pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
} else {
  const { PGlite } = require('@electric-sql/pglite');
  pool = new PGlite(process.env.PGLITE_DIR || './pgdata');
}

const q = async (text, params = []) => (await pool.query(text, params)).rows;

// 5 bảng theo đặc tả (chạy lại nhiều lần không sao)
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS users (
    id            SERIAL PRIMARY KEY,
    username      TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,                       -- dạng "muối:băm" (scrypt), không lưu mật khẩu gốc
    role          TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'user')),
    active        BOOLEAN NOT NULL DEFAULT TRUE,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS devices (
    device_id  TEXT PRIMARY KEY,                       -- giống DEVICE_ID trong code ESP32, vd "esp01"
    name       TEXT NOT NULL,
    status     TEXT NOT NULL DEFAULT 'offline',        -- online / offline
    pump_state SMALLINT,                               -- 1 = bơm chạy, 0 = tắt, NULL = chưa biết
    wifi_ssid  TEXT,
    last_seen  TIMESTAMPTZ,
    auto_mode  BOOLEAN NOT NULL DEFAULT FALSE,         -- cấu hình tưới tự động của thiết bị này
    soil_min   SMALLINT NOT NULL DEFAULT 35,
    water_sec  SMALLINT NOT NULL DEFAULT 5
  );
  CREATE TABLE IF NOT EXISTS readings (
    id          BIGSERIAL PRIMARY KEY,
    device_id   TEXT NOT NULL REFERENCES devices ON DELETE CASCADE,
    temp        REAL,                                  -- NULL = cảm biến lỗi lúc đo
    hum         REAL,
    soil        SMALLINT,
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS idx_readings_dev_time ON readings (device_id, recorded_at);
  CREATE TABLE IF NOT EXISTS pump_commands (
    cmd_id     TEXT PRIMARY KEY,
    device_id  TEXT NOT NULL REFERENCES devices ON DELETE CASCADE,
    user_id    INTEGER REFERENCES users ON DELETE SET NULL,   -- NULL = lệnh của chế độ tự động/thiết bị
    state      SMALLINT NOT NULL,
    source     TEXT NOT NULL,                          -- web / auto / device
    status     TEXT NOT NULL DEFAULT 'pending',        -- pending / ok / failed / timeout
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    done_at    TIMESTAMPTZ
  );
  CREATE TABLE IF NOT EXISTS wifi_requests (
    cmd_id     TEXT PRIMARY KEY,
    device_id  TEXT NOT NULL REFERENCES devices ON DELETE CASCADE,
    user_id    INTEGER REFERENCES users ON DELETE SET NULL,
    ssid       TEXT NOT NULL,                          -- KHÔNG lưu mật khẩu WiFi
    status     TEXT NOT NULL DEFAULT 'pending',        -- pending / ok / failed / timeout
    reason     TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    done_at    TIMESTAMPTZ
  );
`;

async function init() {
  if (pool.exec) await pool.exec(SCHEMA);   // PGlite: chạy nhiều câu lệnh một lần
  else await pool.query(SCHEMA);            // pg: query không tham số cũng chạy được nhiều câu lệnh
}

const deviceCols = `device_id AS "deviceId", name, status, pump_state AS "pumpState", wifi_ssid AS "wifiSsid",
  last_seen AS "lastSeen", auto_mode AS "auto", soil_min AS "soilMin", water_sec AS "waterSec"`;

module.exports = {
  init,

  // ---------- Tài khoản ----------
  countUsers: async () => Number((await q('SELECT COUNT(*) AS n FROM users'))[0].n),
  findUserByName: async (username) => (await q('SELECT * FROM users WHERE username = $1', [username]))[0],
  findUserById: async (id) => (await q('SELECT * FROM users WHERE id = $1', [id]))[0],
  listUsers: () => q('SELECT id, username, role, active, created_at AS "createdAt" FROM users ORDER BY id'),
  addUser: async (username, hash, role) =>
    (await q('INSERT INTO users (username, password_hash, role) VALUES ($1, $2, $3) RETURNING id', [username, hash, role]))[0],
  updateUser: (id, { role, active, hash }) =>
    q(`UPDATE users SET role = COALESCE($2, role), active = COALESCE($3, active),
       password_hash = COALESCE($4, password_hash) WHERE id = $1`, [id, role ?? null, active ?? null, hash ?? null]),
  countActiveAdmins: async () =>
    Number((await q("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active"))[0].n),

  // ---------- Thiết bị (NV1) ----------
  listDevices: () => q(`SELECT ${deviceCols} FROM devices ORDER BY device_id`),
  getDevice: async (id) => (await q(`SELECT ${deviceCols} FROM devices WHERE device_id = $1`, [id]))[0],
  addDevice: (id, name) => q('INSERT INTO devices (device_id, name) VALUES ($1, $2)', [id, name]),
  deleteDevice: (id) => q('DELETE FROM devices WHERE device_id = $1', [id]),
  setDeviceStatus: (id, status) =>
    q('UPDATE devices SET status = $2, last_seen = now() WHERE device_id = $1', [id, status]),
  touchDevice: (id, pumpState, ssid) =>
    q('UPDATE devices SET last_seen = now(), pump_state = COALESCE($2, pump_state), wifi_ssid = COALESCE($3, wifi_ssid) WHERE device_id = $1',
      [id, pumpState ?? null, ssid ?? null]),
  setPumpState: (id, state) => q('UPDATE devices SET pump_state = $2, last_seen = now() WHERE device_id = $1', [id, state]),
  setWifiSsid: (id, ssid) => q('UPDATE devices SET wifi_ssid = $2 WHERE device_id = $1', [id, ssid]),
  saveSettings: (id, auto, soilMin, waterSec) =>
    q('UPDATE devices SET auto_mode = $2, soil_min = $3, water_sec = $4 WHERE device_id = $1', [id, auto, soilMin, waterSec]),

  // ---------- Số đo (NV7, R5) ----------
  addReading: (id, temp, hum, soil) =>
    q('INSERT INTO readings (device_id, temp, hum, soil) VALUES ($1, $2, $3, $4)', [id, temp, hum, soil]),

  // R6: thống kê và các điểm biểu đồ trong khoảng [from, to] (mili giây)
  async history(id, from, to) {
    const bucket = Math.max(5, Math.floor((to - from) / 1000 / 300));   // tối đa khoảng 300 điểm, tính bằng giây
    const range = [id, new Date(from), new Date(to)];
    const points = await q(`
      SELECT floor(extract(epoch FROM recorded_at) / $4) * $4 * 1000 AS ts,
             ROUND(AVG(temp)::numeric, 1) AS temp, ROUND(AVG(hum)::numeric) AS hum, ROUND(AVG(soil)::numeric) AS soil
      FROM readings WHERE device_id = $1 AND recorded_at BETWEEN $2 AND $3
      GROUP BY 1 ORDER BY 1`, [...range, bucket]);
    const [stats] = await q(`
      SELECT COUNT(*) AS count,
        MIN(temp) AS "tempMin", MAX(temp) AS "tempMax", ROUND(AVG(temp)::numeric, 1) AS "tempAvg",
        MIN(hum)  AS "humMin",  MAX(hum)  AS "humMax",  ROUND(AVG(hum)::numeric)     AS "humAvg",
        MIN(soil) AS "soilMin", MAX(soil) AS "soilMax", ROUND(AVG(soil)::numeric)    AS "soilAvg",
        (SELECT COUNT(*) FROM pump_commands WHERE device_id = $1 AND state = 1 AND status = 'ok'
           AND created_at BETWEEN $2 AND $3) AS waterings
      FROM readings WHERE device_id = $1 AND recorded_at BETWEEN $2 AND $3`, range);
    const num = (v) => (v === null || v === undefined ? null : Number(v));   // pg trả số lớn/numeric dạng chuỗi
    return {
      points: points.map((p) => ({ ts: num(p.ts), temp: num(p.temp), hum: num(p.hum), soil: num(p.soil) })),
      stats: Object.fromEntries(Object.entries(stats).map(([k, v]) => [k, num(v)])),
    };
  },
  deleteReadingsOlderThan: (days) => q(`DELETE FROM readings WHERE recorded_at < now() - make_interval(days => $1)`, [days]),

  // ---------- Lệnh bơm (NV9, R4) ----------
  addPumpCommand: (cmdId, id, userId, state, source, status = 'pending') =>
    q(`INSERT INTO pump_commands (cmd_id, device_id, user_id, state, source, status, done_at)
       VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $6 = 'pending' THEN NULL ELSE now() END)`,
      [cmdId, id, userId, state, source, status]),
  finishPumpCommand: (cmdId, status) =>
    q("UPDATE pump_commands SET status = $2, done_at = now() WHERE cmd_id = $1 AND status = 'pending'", [cmdId, status]),
  pumpCommands: (id, limit) =>
    q(`SELECT c.cmd_id AS "cmdId", c.state, c.source, c.status, c.created_at AS "createdAt", u.username
       FROM pump_commands c LEFT JOIN users u ON u.id = c.user_id
       WHERE c.device_id = $1 ORDER BY c.created_at DESC LIMIT $2`, [id, limit]),

  // ---------- Đổi WiFi (NV4, R7) ----------
  addWifiRequest: (cmdId, id, userId, ssid) =>
    q('INSERT INTO wifi_requests (cmd_id, device_id, user_id, ssid) VALUES ($1, $2, $3, $4)', [cmdId, id, userId, ssid]),
  finishWifiRequest: (cmdId, status, reason) =>
    q("UPDATE wifi_requests SET status = $2, reason = $3, done_at = now() WHERE cmd_id = $1 AND status = 'pending'",
      [cmdId, status, reason ?? null]),
  wifiRequests: (id, limit) =>
    q(`SELECT w.cmd_id AS "cmdId", w.ssid, w.status, w.reason, w.created_at AS "createdAt", u.username
       FROM wifi_requests w LEFT JOIN users u ON u.id = w.user_id
       WHERE w.device_id = $1 ORDER BY w.created_at DESC LIMIT $2`, [id, limit]),
};
