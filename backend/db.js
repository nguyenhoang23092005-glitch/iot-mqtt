// db.js - Lưu dữ liệu vào SQLite (cả cơ sở dữ liệu nằm trong một file data.db)
const { DatabaseSync } = require('node:sqlite');   // có sẵn trong Node.js 22.13 trở lên

const db = new DatabaseSync(process.env.DB_FILE || 'data.db');

// Tạo bảng nếu chưa có (chạy lại nhiều lần không sao)
db.exec(`
  CREATE TABLE IF NOT EXISTS readings (
    id   INTEGER PRIMARY KEY AUTOINCREMENT,
    ts   INTEGER NOT NULL,              -- thời điểm nhận, mili giây kể từ 1/1/1970
    temp REAL    NOT NULL               -- nhiệt độ °C
  );
  CREATE INDEX IF NOT EXISTS idx_readings_ts ON readings (ts);

  CREATE TABLE IF NOT EXISTS led_events (
    id     INTEGER PRIMARY KEY AUTOINCREMENT,
    ts     INTEGER NOT NULL,
    state  INTEGER NOT NULL,            -- 1 = bật, 0 = tắt
    source TEXT    NOT NULL             -- 'web', 'auto' hoặc 'device'
  );

  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  INSERT OR IGNORE INTO settings (key, value) VALUES ('auto', '0'), ('threshold', '30');
`);

// Câu lệnh chuẩn bị sẵn (prepared statement): nhanh hơn và chống SQL injection
const sql = {
  addReading: db.prepare('INSERT INTO readings (ts, temp) VALUES (?, ?)'),
  // Gom các điểm vào từng "ô thời gian" rồi lấy trung bình, để biểu đồ 24 giờ không có 17 000 điểm
  // (toán tử % của SQLite luôn đổi về số nguyên, nên ts - ts % bucket là mốc đầu của ô)
  history: db.prepare(`
    SELECT ts - ts % :bucket AS slot, ROUND(AVG(temp), 1) AS temp
    FROM readings WHERE ts >= :since
    GROUP BY slot ORDER BY slot`),
  stats: db.prepare(`
    SELECT COUNT(*) AS count, MIN(temp) AS min, MAX(temp) AS max, ROUND(AVG(temp), 1) AS avg
    FROM readings WHERE ts >= ?`),
  addLed: db.prepare('INSERT INTO led_events (ts, state, source) VALUES (?, ?, ?)'),
  ledEvents: db.prepare('SELECT ts, state, source FROM led_events ORDER BY ts DESC LIMIT ?'),
  getSettings: db.prepare('SELECT key, value FROM settings'),
  setSetting: db.prepare('UPDATE settings SET value = ? WHERE key = ?'),
  deleteOld: db.prepare('DELETE FROM readings WHERE ts < ?'),
};

module.exports = {
  addReading: (ts, temp) => sql.addReading.run(ts, temp),

  history(minutes) {
    const since = Date.now() - minutes * 60_000;
    const bucket = Math.max(5_000, Math.floor((minutes * 60_000) / 300));   // tối đa khoảng 300 điểm
    const points = sql.history.all({ bucket, since }).map((r) => ({ ts: r.slot, temp: r.temp }));
    return { points, stats: sql.stats.get(since) };
  },

  addLedEvent: (ts, state, source) => sql.addLed.run(ts, state, source),
  ledEvents: (limit) => sql.ledEvents.all(limit),

  getSettings() {
    const rows = Object.fromEntries(sql.getSettings.all().map((r) => [r.key, r.value]));
    return { auto: rows.auto === '1', threshold: Number(rows.threshold) };
  },
  saveSettings(auto, threshold) {
    sql.setSetting.run(auto ? '1' : '0', 'auto');
    sql.setSetting.run(String(threshold), 'threshold');
    return module.exports.getSettings();
  },

  deleteOlderThan: (days) => sql.deleteOld.run(Date.now() - days * 86_400_000),
};
