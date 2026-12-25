// auth.js - Đăng nhập và phân quyền
//
// Cách làm giống phát thẻ ra vào:
//   1. Đăng nhập đúng -> backend tạo một "thẻ" (token) là chuỗi ngẫu nhiên, ghi vào danh sách phienDangNhap
//   2. Trình duyệt gửi kèm thẻ này trong mọi yêu cầu sau đó
//   3. Backend tìm thẻ trong danh sách: có thẻ và còn hạn thì cho qua
const crypto = require('crypto');
const db = require('./db');

const HAN_DUNG_THE = 12 * 60 * 60 * 1000;     // thẻ dùng được 12 giờ (tính bằng mili giây)

// Mỗi phần tử: { token, userId, hetHan }. Nằm trong RAM nên khi backend khởi động lại, mọi người phải đăng nhập lại
let phienDangNhap = [];

// ---------- Mật khẩu ----------

// Băm mật khẩu: biến mật khẩu thành chuỗi không thể đổi ngược lại, để lộ database cũng không lộ mật khẩu.
// "Muối" là chuỗi ngẫu nhiên trộn thêm vào, để hai người cùng mật khẩu vẫn có hai chuỗi băm khác nhau.
function bamMatKhau(matKhau) {
  const muoi = crypto.randomBytes(16).toString('hex');
  const bam = crypto.scryptSync(matKhau, muoi, 64).toString('hex');
  return muoi + ':' + bam;                     // lưu cả muối để lần sau băm lại được
}

// Kiểm tra: băm mật khẩu vừa nhập với đúng muối cũ, ra cùng kết quả là đúng mật khẩu
function kiemTraMatKhau(matKhau, chuoiDaLuu) {
  const phan = chuoiDaLuu.split(':');
  const muoi = phan[0];
  const bamDaLuu = phan[1];
  const bam = crypto.scryptSync(matKhau, muoi, 64).toString('hex');
  return bam === bamDaLuu;
}

// ---------- Thẻ đăng nhập (token) ----------

function taoToken(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  // Tiện thể bỏ các thẻ đã hết hạn để danh sách không dài mãi
  phienDangNhap = phienDangNhap.filter((phien) => phien.hetHan > Date.now());
  phienDangNhap.push({ token: token, userId: userId, hetHan: Date.now() + HAN_DUNG_THE });
  return token;
}

// Trả về tài khoản của người giữ thẻ, hoặc null nếu thẻ không hợp lệ
async function timNguoiDung(token) {
  const phien = phienDangNhap.find((p) => p.token === token);
  if (!phien || phien.hetHan < Date.now()) {
    return null;
  }
  // Đọc lại tài khoản trong database, để tài khoản vừa bị khoá là mất quyền ngay
  const user = await db.timTaiKhoanTheoId(phien.userId);
  if (!user || !user.active) {
    return null;
  }
  return { id: user.id, username: user.username, role: user.role };
}

// ---------- Hai "trạm gác" đứng trước các đường dẫn API ----------

// Phải đăng nhập mới được qua
async function yeuCauDangNhap(req, res, next) {
  const header = req.headers.authorization || '';     // dạng "Bearer <token>"
  const token = header.replace('Bearer ', '');
  req.user = await timNguoiDung(token);
  if (!req.user) {
    return res.status(401).json({ error: 'Chưa đăng nhập hoặc phiên đã hết hạn' });
  }
  next();                                              // cho đi tiếp
}

// Phải là quản trị viên mới được qua
function yeuCauQuanTri(req, res, next) {
  if (req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Chỉ quản trị viên được làm việc này' });
  }
  next();
}

// ---------- Lần đầu chạy, chưa có tài khoản nào thì tạo tài khoản quản trị ----------
async function taoQuanTriDauTien() {
  const danhSach = await db.danhSachTaiKhoan();
  if (danhSach.length > 0) {
    return;
  }
  const ten = process.env.ADMIN_USER || 'admin';
  const matKhau = process.env.ADMIN_PASS || 'admin123';
  await db.themTaiKhoan(ten, bamMatKhau(matKhau), 'admin');
  console.log('Đã tạo tài khoản quản trị đầu tiên:', ten);
}

module.exports = {
  bamMatKhau, kiemTraMatKhau, taoToken, timNguoiDung, yeuCauDangNhap, yeuCauQuanTri, taoQuanTriDauTien,
};
