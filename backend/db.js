// db.js - Lưu dữ liệu vào SQLite (cả cơ sở dữ liệu nằm trong một file tuoicay.db)
const { DatabaseSync } = require('node:sqlite');   // có sẵn trong Node.js 22.13 trở lên

const db = new DatabaseSync(process.env.DB_FILE || 'tuoicay.db');

// Tạo bảng nếu chưa có (chạy lại nhiều lần không sao)
db.exec(`
  CREATE TABLE IF NOT EXISTS readings (
    id   INTEGER PRIMARY KEY AUTOINCREMENT,
    ts   INTEGER NOT NULL,              -- thời điểm nhận, mili giây kể từ 1/1/1970
    temp REAL,                          -- nhiệt độ °C (NULL nếu dòng này là độ ẩm đất)
    soil INTEGER                        -- độ ẩm đất % (NULL nếu dòng này là nhiệt độ)
  );
  CREATE INDEX IF NOT EXISTS idx_readings_ts ON readings (ts);

  CREATE TABLE IF NOT EXISTS pump_events (
    id     INTEGER PRIMARY KEY AUTOINCREMENT,
    ts     INTEGER NOT NULL,
    state  INTEGER NOT NULL,            -- 1 = bơm chạy, 0 = bơm tắt
    source TEXT    NOT NULL             -- 'web', 'auto' hoặc 'device'
  );

  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  INSERT OR IGNORE INTO settings (key, value) VALUES ('auto', '0'), ('soilMin', '35'), ('waterSec', '5');
`);

// Câu lệnh chuẩn bị sẵn (prepared statement): nhanh hơn và chống SQL injection
const sql = {
  addTemp: db.prepare('INSERT INTO readings (ts, temp) VALUES (?, ?)'),
  addSoil: db.prepare('INSERT INTO readings (ts, soil) VALUES (?, ?)'),
  // Gom các điểm vào từng "ô thời gian" rồi lấy trung bình; AVG tự bỏ qua giá trị NULL
  history: db.prepare(`
    SELECT ts - ts % :bucket AS slot, ROUND(AVG(temp), 1) AS temp, ROUND(AVG(soil)) AS soil
    FROM readings WHERE ts >= :since
    GROUP BY slot ORDER BY slot`),
  stats: db.prepare(`
    SELECT COUNT(soil) AS count,
           MIN(soil) AS soilMin, MAX(soil) AS soilMax, ROUND(AVG(soil)) AS soilAvg,
           ROUND(AVG(temp), 1) AS tempAvg
    FROM readings WHERE ts >= ?`),
  addPump: db.prepare('INSERT INTO pump_events (ts, state, source) VALUES (?, ?, ?)'),
  pumpEvents: db.prepare('SELECT ts, state, source FROM pump_events ORDER BY ts DESC LIMIT ?'),
  waterCount: db.prepare('SELECT COUNT(*) AS n FROM pump_events WHERE state = 1 AND ts >= ?'),
  getSettings: db.prepare('SELECT key, value FROM settings'),
  setSetting: db.prepare('UPDATE settings SET value = ? WHERE key = ?'),
  deleteOld: db.prepare('DELETE FROM readings WHERE ts < ?'),
};

module.exports = {
  addTemp: (ts, temp) => sql.addTemp.run(ts, temp),
  addSoil: (ts, soil) => sql.addSoil.run(ts, soil),

  history(minutes) {
    const since = Date.now() - minutes * 60_000;
    const bucket = Math.max(5_000, Math.floor((minutes * 60_000) / 300));   // tối đa khoảng 300 điểm
    const points = sql.history.all({ bucket, since }).map((r) => ({ ts: r.slot, temp: r.temp, soil: r.soil }));
    const stats = { ...sql.stats.get(since), waterings: sql.waterCount.get(since).n };
    return { points, stats };
  },

  addPumpEvent: (ts, state, source) => sql.addPump.run(ts, state, source),
  pumpEvents: (limit) => sql.pumpEvents.all(limit),

  getSettings() {
    const rows = Object.fromEntries(sql.getSettings.all().map((r) => [r.key, r.value]));
    return { auto: rows.auto === '1', soilMin: Number(rows.soilMin), waterSec: Number(rows.waterSec) };
  },
  saveSettings(auto, soilMin, waterSec) {
    sql.setSetting.run(auto ? '1' : '0', 'auto');
    sql.setSetting.run(String(soilMin), 'soilMin');
    sql.setSetting.run(String(waterSec), 'waterSec');
    return module.exports.getSettings();
  },

  deleteOlderThan: (days) => sql.deleteOld.run(Date.now() - days * 86_400_000),
};
