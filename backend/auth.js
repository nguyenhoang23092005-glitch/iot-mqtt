// auth.js - Đăng nhập và phân quyền (R10, NV5, NV6)
// - Mật khẩu băm bằng scrypt kèm "muối" ngẫu nhiên, database không giữ mật khẩu gốc
// - Đăng nhập xong backend cấp một "token" có chữ ký HMAC, hạn 12 giờ. Trình duyệt gửi token này
//   trong mọi yêu cầu (header Authorization) và khi mở WebSocket.
const crypto = require('node:crypto');
const db = require('./db');

const SECRET = process.env.AUTH_SECRET || crypto.randomBytes(32).toString('hex');
if (!process.env.AUTH_SECRET) {
  console.warn('Chưa đặt AUTH_SECRET: dùng khoá ngẫu nhiên, mọi người phải đăng nhập lại khi backend khởi động lại');
}
const TOKEN_HOURS = 12;

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function checkPassword(password, stored) {
  const [salt, hash] = String(stored).split(':');
  if (!salt || !hash) return false;
  const test = crypto.scryptSync(password, salt, 64);
  return crypto.timingSafeEqual(test, Buffer.from(hash, 'hex'));   // so sánh chống đoán theo thời gian
}

// token = phần dữ liệu (base64url) + "." + chữ ký HMAC-SHA256 của phần dữ liệu
function makeToken(user) {
  const body = Buffer.from(JSON.stringify({
    uid: user.id, exp: Date.now() + TOKEN_HOURS * 3_600_000,
  })).toString('base64url');
  const sig = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
}

// Kiểm tra chữ ký, hạn dùng, và tài khoản còn hoạt động. Trả về user hoặc null.
async function verifyToken(token) {
  const [body, sig] = String(token || '').split('.');
  if (!body || !sig) return null;
  const expected = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  let data;
  try { data = JSON.parse(Buffer.from(body, 'base64url').toString()); } catch { return null; }
  if (!data.exp || data.exp < Date.now()) return null;
  const user = await db.findUserById(data.uid);   // đọc lại: tài khoản bị khoá hoặc đổi quyền có hiệu lực ngay
  if (!user || !user.active) return null;
  return { id: user.id, username: user.username, role: user.role };
}

// Middleware Express: chỉ cho qua khi đã đăng nhập
async function requireLogin(req, res, next) {
  const token = (req.headers.authorization || '').replace(/^Bearer /, '');
  try {
    req.user = await verifyToken(token);
  } catch (err) {
    return next(err);
  }
  if (!req.user) return res.status(401).json({ error: 'Chưa đăng nhập hoặc phiên đã hết hạn' });
  next();
}

// Middleware Express: chỉ quản trị viên
function requireAdmin(req, res, next) {
  if (req.user?.role !== 'admin') return res.status(403).json({ error: 'Chỉ quản trị viên được làm việc này' });
  next();
}

// Lần đầu chạy (chưa có tài khoản nào): tạo quản trị viên từ ADMIN_USER / ADMIN_PASS
async function seedAdmin() {
  if (await db.countUsers() > 0) return;
  const username = process.env.ADMIN_USER || 'admin';
  const password = process.env.ADMIN_PASS || 'admin123';
  await db.addUser(username, hashPassword(password), 'admin');
  console.log(`Đã tạo tài khoản quản trị đầu tiên: ${username}` +
    (process.env.ADMIN_PASS ? '' : ' / admin123 (HÃY ĐỔI MẬT KHẨU NGAY)'));
}

module.exports = { hashPassword, checkPassword, makeToken, verifyToken, requireLogin, requireAdmin, seedAdmin };
