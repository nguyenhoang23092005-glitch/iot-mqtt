/* app.js - Vẽ sơ đồ, bảng phân tích, sơ đồ làn và bộ chạy mô phỏng */
{
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const nvCode = (nv) => nv.code || 'NV' + nv.id;
const nvById = (id) => NVS.find((n) => n.id === Number(id)) || NVS[8];
const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;

/* ================= Sơ đồ khối ================= */
const NODES = {
  ui: { x: 20, y: 40, w: 240, h: 140, name: 'Giao diện web', sub: 'Trình duyệt · Vercel' },
  be: { x: 380, y: 40, w: 200, h: 140, name: 'Backend', sub: 'Node.js trên Render' },
  db: { x: 740, y: 40, w: 220, h: 140, name: 'Database', sub: 'Supabase (PostgreSQL)' },
  br: { x: 740, y: 300, w: 220, h: 150, name: 'EMQX Cloud', sub: 'Broker MQTT, TLS 8883' },
  esp: { x: 470, y: 300, w: 190, h: 150, name: 'ESP32-S3', sub: 'I2C ↔ MQTT/TLS' },
  ar: { x: 230, y: 300, w: 170, h: 150, name: 'Arduino Uno', sub: 'Đo và điều khiển' },
  dht: { x: 20, y: 288, w: 140, h: 52, name: 'DHT11', small: 1 },
  soil: { x: 20, y: 348, w: 140, h: 52, name: 'Cảm biến đất', small: 1 },
  pump: { x: 20, y: 408, w: 140, h: 52, name: 'Relay + bơm', small: 1 },
  lcd: { x: 470, y: 462, w: 190, h: 46, name: 'LCD 16x2' },
};
const LINKS = {
  http: { d: 'M260 110H380', p: 'http', ends: ['ui', 'be'], labels: [['HTTPS', 320, 100, 'http'], ['WebSocket', 320, 130, 'ws']] },
  sql: { d: 'M580 110H740', p: 'sql', ends: ['be', 'db'], labels: [['SQL', 660, 100]] },
  mq1: { d: 'M480 180V240H850V300', p: 'mqtt', ends: ['be', 'br'], labels: [['MQTT/TLS', 858, 274, 0, 'start']] },
  mq2: { d: 'M660 375H740', p: 'mqtt', ends: ['esp', 'br'], labels: [['MQTT/TLS', 700, 365]] },
  i2c: { d: 'M470 375H400', p: 'i2c', ends: ['esp', 'ar'], labels: [['I2C', 435, 365]] },
  lcd: { d: 'M565 450V462', p: 'i2c', ends: ['esp', 'lcd'], labels: [] },
  dht: { d: 'M160 314H230', p: 'gpio', ends: ['dht', 'ar'], labels: [['D2', 195, 305]] },
  soil: { d: 'M160 374H230', p: 'gpio', ends: ['soil', 'ar'], labels: [['A0', 195, 365]] },
  relay: { d: 'M230 434H160', p: 'gpio', ends: ['ar', 'pump'], labels: [['D7', 195, 425]] },
  ap: { d: 'M140 180V256H600V300', p: 'http', ends: ['ui', 'esp'], labels: [['Wi-Fi AP · 192.168.4.1', 370, 250]], dash: 1 },
};
const PROTO = { http: 'HTTP', ws: 'WebSocket', mqtt: 'MQTT', i2c: 'I2C', gpio: 'Tín hiệu chân', sql: 'SQL', mem: 'Bộ nhớ' };

function diagram(p, interactive) {
  const t = (id, x, y, cls, txt = '') => `<text id="${p}-t-${id}" class="${cls}" x="${x}" y="${y}">${esc(txt)}</text>`;
  const node = (k) => {
    const n = NODES[k];
    let inner = `<rect x="${n.x}" y="${n.y}" width="${n.w}" height="${n.h}" rx="10"/>`;
    const L = n.x + 14;
    if (k === 'ui') inner += t('uiName', L, n.y + 26, 'name', n.name) + t('ui1', L, n.y + 50, 'sub') + t('ui2', L, n.y + 72, 'live') +
      `<foreignObject id="${p}-fo" x="${L - 4}" y="${n.y + 86}" width="${n.w - 20}" height="44"><button class="dbtn" id="${p}-btn" type="button" tabindex="-1"></button></foreignObject>`;
    else if (k === 'lcd') inner = `<rect x="${n.x}" y="${n.y}" width="${n.w}" height="${n.h}" rx="6" class="lcdbg"/>` + t('lcd1', n.x + 12, n.y + 19, 'lcdt') + t('lcd2', n.x + 12, n.y + 37, 'lcdt');
    else if (n.small) {
      inner += `<text class="name s" x="${n.x + (k === 'pump' ? 40 : 12)}" y="${n.y + 21}">${n.name}</text>` + t(k, n.x + (k === 'pump' ? 40 : 12), n.y + 41, 'live s');
      if (k === 'pump') inner += `<path id="${p}-drop" class="drop" d="M${n.x + 20} ${n.y + 12}c6 9 10 14 10 19a10 10 0 0 1-20 0c0-5 4-10 10-19z"/>`;
    } else inner += `<text class="name" x="${L}" y="${n.y + 26}">${n.name}</text><text class="sub" x="${L}" y="${n.y + 47}">${n.sub}</text>` +
      t(k + 'L', L, n.y + n.h - 40, 'sub') + t(k, L, n.y + n.h - 17, 'live');
    return `<g class="node" id="${p}-n-${k}" data-k="${k}"${interactive ? ' tabindex="0"' : ''}>${inner}</g>`;
  };
  const links = Object.entries(LINKS).map(([k, l]) => `<path class="link${l.dash ? ' dash' : ''}" id="${p}-l-${k}" data-k="${k}" data-p="${l.p}" d="${l.d}"/>` +
    (interactive ? `<path class="hit" data-k="${k}" d="${l.d}"/>` : '') +
    l.labels.map(([s, x, y, pp, a]) => `<text class="ll" data-l="${k}" data-p="${pp || l.p}" x="${x}" y="${y}" text-anchor="${a || 'middle'}">${s}</text>`).join('')).join('');
  return `<svg viewBox="0 0 980 520" class="dg" role="group" aria-label="Sơ đồ: giao diện web, backend, database, EMQX Cloud, ESP32-S3, Arduino Uno, DHT11, cảm biến đất, relay và bơm, LCD">
    <path class="zone" d="M300 8H972V514H700V264H300Z"/><text class="zl" x="314" y="28">Trên Internet</text>
    <rect class="zone" x="8" y="272" width="684" height="242" rx="12"/><text class="zl" x="320" y="505">Tại chậu cây</text>
    ${links}${Object.keys(NODES).map(node).join('')}
    <g id="${p}-pk" class="pk" visibility="hidden"><circle r="8"/><rect height="28" rx="6"/><text></text></g></svg>`;
}

// CSS cho sơ đồ (dùng chung ba nơi)
document.head.insertAdjacentHTML('beforeend', `<style>
.dg{width:100%;min-width:620px;height:auto;display:block;font-family:"Be Vietnam Pro",sans-serif}
.dg .zone{fill:light-dark(rgb(29 107 64/.05),rgb(47 154 98/.07));stroke:var(--line);stroke-dasharray:6 5}
.dg .zl{font-size:14px;fill:var(--mut)}
.dg .node rect{fill:var(--bg);stroke:var(--line);stroke-width:2;transition:stroke .2s,opacity .2s}
.dg .node .lcdbg{fill:#2f5d1e;stroke:#1d3a12}
.dg .lcdt{font:14.5px "JetBrains Mono",monospace;fill:#d8f5b0}
.dg .name{font-weight:700;font-size:19px;fill:var(--ink)}.dg .name.s{font-size:15px}
.dg .sub{font-size:14.5px;fill:var(--mut)}
.dg .live{font:600 15px "JetBrains Mono",monospace;fill:var(--leaf)}.dg .live.s{font-size:13px}
.dg .node.on rect:not(.lcdbg){stroke:var(--leaf);stroke-width:3.5;fill:light-dark(#eef7f0,#16281d)}
.dg .node.dim,.dg .link.dim,.dg .ll.dim{opacity:.28}
.dg .link{fill:none;stroke:var(--line);stroke-width:3}
.dg .link.dash{stroke-dasharray:7 5}
.dg .link.on{stroke-width:4.5}
.dg .link.on[data-p=http]{stroke:var(--http)}.dg .link.on[data-p=mqtt]{stroke:var(--mqtt)}.dg .link.on[data-p=i2c]{stroke:var(--i2c)}.dg .link.on[data-p=gpio]{stroke:var(--gpio)}.dg .link.on[data-p=sql]{stroke:var(--sql)}.dg .link.on.ws{stroke:var(--ws)}
.dg .hit{fill:none;stroke:transparent;stroke-width:18;cursor:help}
.dg .ll{font-size:14px;font-weight:600}
.dg .ll[data-p=http]{fill:var(--http)}.dg .ll[data-p=ws]{fill:var(--ws)}.dg .ll[data-p=mqtt]{fill:var(--mqtt)}.dg .ll[data-p=i2c]{fill:var(--i2c)}.dg .ll[data-p=gpio]{fill:var(--gpio)}.dg .ll[data-p=sql]{fill:var(--sql)}
.dg .drop{fill:var(--bg);stroke:var(--water);stroke-width:2}.dg .drop.on{fill:var(--water)}
.dg .dbtn{width:100%;height:38px;border:0;border-radius:8px;background:var(--ink);color:var(--bg);font:600 14px "Be Vietnam Pro",sans-serif}
.dg .pk circle{stroke:#fff;stroke-width:2}
.dg .pk text{font:600 14px "JetBrains Mono",monospace;fill:#fff}
#tab-mo-hinh .dg .node{cursor:help}
#heroDiagram .dg{min-width:0}
.flow .box code{word-break:break-all;white-space:pre-wrap}
</style>`);

/* ================= Phân tích ================= */
function renderAnalysis() {
  $('goals').innerHTML = GOALS.map((g) => `<button class="goal" type="button" aria-pressed="false" data-g="${g.id}"><b>${g.id}</b><span>${esc(g.t)}</span></button>`).join('');
  $('heroDiagram').innerHTML = diagram('h', false);
  setLive('h', Object.assign({}, BASE, { btn: 'Bật bơm' }));
  const nvLink = (id) => `<a href="#mo-phong-${id}">NV${id}</a>`;
  $('reqTable').tBodies[0].innerHTML = REQS.map((r) => `<tr data-g="${r.g.join(' ')}"><td><b>${r.id}</b></td><td>${esc(r.t)}</td><td>${r.g.join(', ')}</td><td>${r.nv.map(nvLink).join(', ')}</td></tr>`).join('');
  $('actorTable').tBodies[0].innerHTML = ACTORS.map((a) => `<tr>${a.map((c, i) => `<td>${i ? esc(c) : '<b>' + esc(c) + '</b>'}</td>`).join('')}</tr>`).join('');
  const groups = [...new Set(NVS.map((n) => n.g))];
  $('nvTables').innerHTML = groups.map((g) => `<h4>${esc(g)}</h4><div class="scroll"><table class="stack"><thead><tr><th>Mã</th><th>Nghiệp vụ</th><th>Tác nhân</th><th>Điều kiện ban đầu</th><th>Yêu cầu</th><th>Xem</th></tr></thead><tbody>` +
    NVS.filter((n) => n.g === g).map((n) => `<tr data-nv="${n.id}"><td><b>${nvCode(n)}</b></td><td>${esc(n.t)}</td><td>${esc(n.actor)}</td><td>${esc(n.cond)}</td><td>${n.req.join(', ') || '—'}</td><td><a href="#quy-trinh-${n.id}">Quy trình</a> · <a href="#mo-phong-${n.id}">Mô phỏng</a></td></tr>`).join('') +
    '</tbody></table></div>').join('');
  const rows = (id, data) => { $(id).tBodies[0].innerHTML = data.map((r) => `<tr>${r.map((c, i) => `<td>${i === 0 ? '<code>' + esc(c) + '</code>' : esc(c)}</td>`).join('')}</tr>`).join(''); };
  rows('i2cTable', I2C_ROWS); rows('topicTable', TOPIC_ROWS); rows('dbTable', DB_ROWS);
  $('timeTable').tBodies[0].innerHTML = TIME_ROWS.map((r) => `<tr><td>${esc(r[0])}</td><td><b>${esc(r[1])}</b></td></tr>`).join('');
  $('goals').onclick = (e) => {
    const b = e.target.closest('.goal'); if (!b) return;
    const on = b.getAttribute('aria-pressed') !== 'true';
    document.querySelectorAll('.goal').forEach((x) => x.setAttribute('aria-pressed', 'false'));
    b.setAttribute('aria-pressed', String(on));
    const g = on ? b.dataset.g : null;
    const nvs = new Set(g ? REQS.filter((r) => r.g.includes(g)).flatMap((r) => r.nv) : []);
    document.querySelectorAll('#reqTable tbody tr').forEach((tr) => { const hit = g && tr.dataset.g.split(' ').includes(g); tr.classList.toggle('hit', !!hit); tr.classList.toggle('dim', !!g && !hit); });
    document.querySelectorAll('#nvTables tr[data-nv]').forEach((tr) => { const hit = g && nvs.has(Number(tr.dataset.nv)); tr.classList.toggle('hit', !!hit); tr.classList.toggle('dim', !!g && !hit); });
  };
}

/* ================= Tooltip ================= */
const pop = $('pop');
function showPop(e, title, body) {
  pop.innerHTML = `<b>${esc(title)}</b>${esc(body)}`;
  pop.hidden = false;
  const r = pop.getBoundingClientRect();
  const x = Math.min(innerWidth - r.width - 10, (e.clientX ?? e.x) + 14), y = Math.min(innerHeight - r.height - 10, (e.clientY ?? e.y) + 14);
  pop.style.left = Math.max(10, x) + 'px'; pop.style.top = Math.max(10, y) + 'px';
}
const hidePop = () => { pop.hidden = true; };

/* ================= Mô hình ================= */
const NODE_INFO = {
  ui: ['Giao diện web', 'HTML và JavaScript thuần trên Vercel. Trang đăng nhập và bốn tab Dashboard, Setup, Analytics, Quản trị. Chỉ nói chuyện với backend qua HTTPS và WebSocket, không nối broker. Khi cấu hình tại chỗ, khối này là điện thoại của người lắp đặt.'],
  be: ['Backend Node.js', 'Express (HTTP), Socket.IO (WebSocket), thư viện mqtt. Kiểm tra đăng nhập và quyền, tạo mã lệnh, hẹn giờ 5 giây cho lệnh bơm và 90 giây cho đổi Wi-Fi, giám sát 30 giây không có số đo, quyết định tưới tự động.'],
  db: ['Database', 'PostgreSQL trên Supabase, 5 bảng: users, devices, readings, pump_commands, wifi_requests. Dữ liệu không mất khi Render khởi động lại.'],
  br: ['EMQX Cloud', 'Broker MQTT gói Serverless. Chỉ nhận kết nối TLS cổng 8883 có tài khoản (esp01, backend). Chuyển bản tin theo topic, giữ bản tin retained và Last Will.'],
  esp: ['ESP32-S3', 'Hỏi Arduino lấy 5 byte số đo mỗi giây, gửi JSON lên topic sensor mỗi 5 giây, nhận lệnh bơm và lệnh đổi Wi-Fi. Lưu tên Wi-Fi trong bộ nhớ trong, phát AP TuoiCay-esp01 khi mất mạng 60 giây.'],
  ar: ['Arduino Uno', 'I2C slave địa chỉ 0x08. Đọc DHT11 và cảm biến đất mỗi 5 giây, số bị lỗi ghi là 255, kéo D7 để đóng relay, tự tắt bơm sau 60 giây.'],
  dht: ['DHT11', 'Đo nhiệt độ 0–50 °C và độ ẩm không khí 20–90 %, một dây tín hiệu vào D2.'],
  soil: ['Cảm biến đất FC-28', 'Hai que đo và mạch LM393. AO vào A0, VCC lấy từ D8 chỉ lúc đo để que đỡ bị ăn mòn.'],
  pump: ['Relay và bơm', 'Relay 5 V kích mức thấp, IN nối D7. Tiếp điểm COM–NO đóng cấp điện từ khay pin riêng cho bơm chìm 5 V.'],
  lcd: ['LCD 16x2 I2C', 'Địa chỉ 0x27 trên bus I2C thứ hai của ESP32. Dòng 1: trạng thái MQTT hoặc tên AP. Dòng 2: nhiệt độ, độ ẩm đất, bơm.'],
};
const LINK_INFO = {
  http: ['HTTPS và WebSocket', 'HTTPS: trình duyệt gửi đăng nhập, lệnh bơm, đổi Wi-Fi, xem lịch sử, kèm token. WebSocket: backend đẩy số đo, trạng thái thiết bị và kết quả lệnh ngay khi có.'],
  sql: ['SQL', 'Backend đọc ghi PostgreSQL bằng thư viện pg qua Session pooler của Supabase.'],
  mq1: ['MQTT qua TLS (backend)', 'Backend subscribe tuoicay-hoang/+/# bằng tài khoản backend, publish pump/set và wifi/set với QoS 1.'],
  mq2: ['MQTT qua TLS (ESP32)', 'ESP32 publish sensor, pump/state, wifi/result, status; subscribe pump/set, wifi/set. Kiểm tra chứng chỉ broker bằng ca_cert.h.'],
  i2c: ['I2C 50 kHz', 'ESP32 là master trên Wire1 (GPIO5, 6), qua module chuyển mức 3,3 V ↔ 5 V. ESP32 hỏi thì Arduino trả 5 byte; ESP32 gửi 1 byte lệnh (1 bật, 0 tắt).'],
  lcd: ['I2C tới LCD', 'Bus Wire riêng (GPIO8, 9), tách khỏi bus của Arduino.'],
  dht: ['Chân D2', 'Một dây dữ liệu của DHT11.'], soil: ['Chân A0', 'Điện áp tương tự 0–5 V, ADC đọc ra 0–1023.'],
  relay: ['Chân D7', 'LOW: relay đóng, bơm chạy. HIGH: relay hở, bơm tắt.'],
  ap: ['Wi-Fi AP', 'Khi ESP32 phát mạng TuoiCay-esp01, điện thoại nối vào và mở trang http://192.168.4.1 để chọn mạng mới.'],
};
const FLOWS = [
  { n: 'Toàn bộ', d: 'Mọi khối và đường nối của hệ thống.', nodes: Object.keys(NODES), links: Object.keys(LINKS) },
  { n: 'Dữ liệu đo', d: 'Cảm biến → Arduino (5 giây) → I2C → ESP32 → MQTT/TLS → EMQX → backend → PostgreSQL và WebSocket → trang web (NV7, NV8).', nodes: ['dht', 'soil', 'ar', 'esp', 'lcd', 'br', 'be', 'db', 'ui'], links: ['dht', 'soil', 'i2c', 'lcd', 'mq2', 'mq1', 'sql', 'http'] },
  { n: 'Lệnh bơm và phản hồi', d: 'Trang web → backend (mã lệnh, hẹn giờ 5 giây) → EMQX → ESP32 → I2C → Arduino → D7 → relay; phản hồi đi ngược lại cùng mã lệnh (NV9).', nodes: ['ui', 'be', 'db', 'br', 'esp', 'ar', 'pump'], links: ['http', 'sql', 'mq1', 'mq2', 'i2c', 'relay'] },
  { n: 'Đổi Wi-Fi từ xa', d: 'Quản trị viên → backend → wifi/set → ESP32 thử mạng mới 20 giây, lỗi thì quay về mạng cũ → wifi/result (NV4).', nodes: ['ui', 'be', 'db', 'br', 'esp'], links: ['http', 'sql', 'mq1', 'mq2'] },
  { n: 'Cấu hình Wi-Fi tại chỗ', d: 'ESP32 mất mạng 60 giây → phát AP → điện thoại mở 192.168.4.1 → lưu mạng mới (NV3).', nodes: ['ui', 'esp', 'lcd'], links: ['ap', 'lcd'] },
  { n: 'Đăng nhập và thống kê', d: 'Trang web ↔ backend ↔ PostgreSQL, không cần thiết bị (NV5, NV6, NV10).', nodes: ['ui', 'be', 'db'], links: ['http', 'sql'] },
];
function renderModel() {
  $('mhDiagram').innerHTML = diagram('m', true);
  setLive('m', Object.assign({}, BASE, { btn: 'Bật bơm' }));
  $('mhChips').innerHTML = FLOWS.map((f, i) => `<button class="chip" type="button" aria-pressed="${i === 0}" data-i="${i}">${esc(f.n)}</button>`).join('');
  const apply = (i) => {
    const f = FLOWS[i];
    $('flowDesc').textContent = f.d;
    document.querySelectorAll('#mhChips .chip').forEach((c) => c.setAttribute('aria-pressed', String(c.dataset.i == i)));
    for (const k of Object.keys(NODES)) $('m-n-' + k).classList.toggle('dim', !f.nodes.includes(k));
    for (const k of Object.keys(LINKS)) {
      const on = f.links.includes(k);
      $('m-l-' + k).classList.toggle('dim', !on); $('m-l-' + k).classList.toggle('on', on && i > 0);
      document.querySelectorAll(`#mhDiagram .ll[data-l="${k}"]`).forEach((t) => t.classList.toggle('dim', !on));
    }
  };
  $('mhChips').onclick = (e) => { const c = e.target.closest('.chip'); if (c) apply(Number(c.dataset.i)); };
  apply(0);
  const box = $('mhDiagram');
  const info = (el) => el && (el.dataset.k in NODE_INFO && el.classList.contains('node') ? NODE_INFO[el.dataset.k] : LINK_INFO[el.dataset.k]);
  box.addEventListener('pointermove', (e) => { const el = e.target.closest('.node,.hit'); const i = info(el); if (i) showPop(e, i[0], i[1]); else hidePop(); });
  box.addEventListener('pointerleave', hidePop);
  box.addEventListener('focusin', (e) => { const el = e.target.closest('.node'); const i = info(el); if (i) { const r = el.getBoundingClientRect(); showPop({ clientX: r.right, clientY: r.top }, i[0], i[1]); } });
  box.addEventListener('focusout', hidePop);
}

/* ================= Trạng thái các khối (chữ sống trên sơ đồ) ================= */
function setLive(p, st) {
  const keys = ['uiName', 'ui1', 'ui2', 'beL', 'be', 'dbL', 'db', 'brL', 'br', 'espL', 'esp', 'arL', 'ar', 'dht', 'soil', 'pump', 'lcd1', 'lcd2'];
  for (const k of keys) {
    const el = $(`${p}-t-${k}`); if (!el) continue;
    el.textContent = st[k] ?? ''; el.removeAttribute('textLength'); el.removeAttribute('lengthAdjust');
    const node = NODES[k.replace(/L$|1$|2$|Name$/, '')] || NODES[k];
    if (node && el.textContent) { const max = node.w - 26; try { if (el.getComputedTextLength() > max) { el.setAttribute('textLength', max); el.setAttribute('lengthAdjust', 'spacingAndGlyphs'); } } catch (e) {} }
  }
  const fo = $(p + '-fo'), b = $(p + '-btn');
  if (fo) { fo.style.display = st.btn ? '' : 'none'; b.textContent = st.btn || ''; }
  const drop = $(p + '-drop'); if (drop) drop.classList.toggle('on', !!st.pumpOn);
}

/* ================= Danh sách bước của một nghiệp vụ ================= */
function stepsOf(nv, scIdx, input) {
  return nv.sc[scIdx].steps(input);
}
function initState(nv, input) {
  return Object.assign({}, BASE, nv.init, nv.id === 9 ? nv9init(input) : {});
}
const laneOf = (n) => (['dht', 'soil', 'pump'].includes(n) ? 'dev' : n === 'lcd' ? 'esp' : n);
const protoOf = (mv) => mv && (mv[3] || LINKS[mv[0]].p);

/* ================= Quy trình (sơ đồ làn) ================= */
const LANES = [['ui', 'Giao diện web'], ['be', 'Backend'], ['db', 'Database'], ['br', 'EMQX Cloud'], ['esp', 'ESP32-S3'], ['ar', 'Arduino Uno'], ['dev', 'Cảm biến, bơm']];
let flow = { nv: 9, sc: 0 };
function renderFlow() {
  const nv = nvById(flow.nv);
  const input = nv.input ? nv.input.opts[0][0] : undefined;
  const steps = stepsOf(nv, flow.sc, input);
  $('flowNv').value = nv.id;
  $('flowMeta').innerHTML = [['Tác nhân', nv.actor], ['Điều kiện', nv.cond], ['Đáp ứng yêu cầu', nv.req.join(', ') || '—'], ['Số bước', steps.length]].map(([a, b]) => `<div><dt>${a}</dt><dd>${esc(b)}</dd></div>`).join('');
  $('flowChips').innerHTML = nv.sc.map((s, i) => `<button class="chip" type="button" aria-pressed="${i === flow.sc}" data-i="${i}">${i === 0 ? 'Luồng chính: ' : ''}${esc(s.name)}</button>`).join('');
  const li = (n) => LANES.findIndex((l) => l[0] === laneOf(n)) + 1;
  const uiName = nv.init.uiName === 'Điện thoại' ? 'Điện thoại' : 'Giao diện web';
  let html = LANES.map((l, i) => `<div class="lh" style="grid-column:${i + 1};grid-row:1">${i === 0 ? uiName : l[1]}</div>`).join('') +
    LANES.map((_, i) => `<div class="bg" style="grid-column:${i + 1}"></div>`).join('');
  html += `<div class="term" id="fl-start" style="grid-column:${li(steps[0].n)};grid-row:2">Bắt đầu</div>`;
  html += steps.map((s, i) => `<div class="card${s.end === 'err' ? ' err' : s.end === 'ok' ? ' endok' : ''}" id="fl-${i}" tabindex="0" data-i="${i}" style="grid-column:${li(s.n)};grid-row:${i + 3}"><span class="no">${i + 1}</span>${esc(s.t)}<code>${esc(tenHam(s))}</code></div>`).join('');
  const last = steps[steps.length - 1];
  html += `<div class="term ${last.end === 'err' ? 'err' : 'ok'}" id="fl-end" style="grid-column:${li(last.n)};grid-row:${steps.length + 3}">${last.end === 'err' ? 'Kết thúc: lỗi' : 'Kết thúc'}</div>`;
  html += '<svg class="wires" id="wires"></svg>';
  $('lanes').innerHTML = html;
  $('lanes').style.gridTemplateRows = `auto repeat(${steps.length + 2}, auto)`;
  $('lanes').querySelectorAll('.bg').forEach((b) => (b.style.gridRow = `2 / ${steps.length + 4}`));
  $('lanes').dataset.steps = JSON.stringify(steps.map((s) => protoOf(s.mv) || ''));
  $('toFlow').href = '#quy-trinh-' + nv.id;
  requestAnimationFrame(drawWires);
  flowSteps = steps;
}
let flowSteps = [];
const FN = {
  app_login: 'loginForm.onsubmit', app_api: 'goiAPI()', app_socket: 'moWebSocket()', app_render: 'veCanhBao(), veSoDo()', app_pump: 'pumpBtn.onclick',
  app_history: 'taiLichSu()', app_device: 'deviceForm.onsubmit', app_wifi: 'wifiForm.onsubmit', app_user: 'userForm, suaTaiKhoan()',
  be_login: 'POST /api/login', be_auth: 'auth.js: mật khẩu, token', be_guard: 'yeuCauDangNhap()', be_io: 'Socket.IO', be_device: 'POST /api/devices',
  be_pump: 'POST …/pump', be_send: 'guiLenhBom()', be_msg: "client.on('message')", be_sensor: 'xuLySoDo()',
  be_state: 'xuLyPhanHoiBom()', be_watch: 'kiemTraMatSoDo()', be_auto: 'kiemTraTuoiTuDong()', be_wifi: 'guiLenhWifi()',
  be_wres: 'xuLyKetQuaWifi()', be_hist: 'GET …/history', be_users: 'PATCH /api/users/:id',
  db_sql: 'Câu lệnh SQL', db_hist: 'laySoDoVeBieuDo()', broker: 'EMQX Cloud', esp_setup: 'setup()', esp_loop: 'loop()', esp_net: 'giuKetNoiWifi()',
  esp_ap: 'phatMangCauHinh()', esp_conn: 'noiMqtt()', esp_msg: 'nhanTinMqtt()', esp_pump: 'guiLenhI2C()', esp_read: 'docArduino()',
  esp_wifi: 'doiWifi()', ar_setup: 'setup(), nhanLenh()', ar_loop: 'loop()', hw: 'Phần cứng',
};
const fnLabel = (fn) => FN[fn] || fn;
// Tên hàm chứa dòng đầu tiên được tô sáng của một bước
function tenHam(s) {
  const l = CODE[s.fn].c.split('\n');
  for (let i = l.findIndex((x) => (s.hl || []).some((h) => x.includes(h))); i >= 0 && l[i] !== ''; i--) {
    const m = l[i].match(/^(?:async function|function|void|bool|int|String) (\w+)\(/);
    if (m) return m[1] + '()';
    if (/^\S.*\{$/.test(l[i]) && !/^[}]/.test(l[i])) break;
  }
  return fnLabel(s.fn);
}
function drawWires() {
  const box = $('lanes'), svg = $('wires'); if (!svg) return;
  const base = box.getBoundingClientRect();
  const protos = JSON.parse(box.dataset.steps || '[]');
  const ids = ['fl-start', ...protos.map((_, i) => 'fl-' + i), 'fl-end'];
  const col = (p) => (p ? `var(--${p})` : 'var(--ink)');
  let out = '';
  for (let i = 0; i < ids.length - 1; i++) {
    const a = $(ids[i]).getBoundingClientRect(), b = $(ids[i + 1]).getBoundingClientRect();
    const ax = a.left + a.width / 2 - base.left, ay = a.bottom - base.top, bx = b.left + b.width / 2 - base.left, by = b.top - base.top;
    const p = i > 0 ? protos[i - 1] : '';
    const mid = ay + Math.max(8, (by - ay) / 2);
    const d = Math.abs(ax - bx) < 2 ? `M${ax} ${ay}V${by - 6}` : `M${ax} ${ay}V${mid}H${bx}V${by - 6}`;
    out += `<path d="${d}" fill="none" stroke="${col(p)}" stroke-width="${p ? 2.6 : 1.8}"/><path d="M${bx - 5} ${by - 9}L${bx} ${by - 1}L${bx + 5} ${by - 9}Z" fill="${col(p)}"/>`;
  }
  svg.setAttribute('width', box.scrollWidth); svg.setAttribute('height', box.scrollHeight);
  svg.innerHTML = out;
}
const wireObs = new ResizeObserver(() => drawWires());
wireObs.observe($('lanes'));

/* ================= Mô phỏng ================= */
const sim = { nv: 9, sc: 0, input: '1', steps: [], i: -1, timer: null };
function loadSim(keepStep) {
  const nv = nvById(sim.nv);
  if (!nv.input) sim.input = undefined; else if (sim.input === undefined || !nv.input.opts.some((o) => o[0] === sim.input)) sim.input = nv.input.opts[0][0];
  if (sim.sc >= nv.sc.length) sim.sc = 0;
  sim.steps = stepsOf(nv, sim.sc, sim.input);
  $('simNv').value = nv.id;
  $('simSc').innerHTML = nv.sc.map((s, i) => `<option value="${i}"${i === sim.sc ? ' selected' : ''}>${esc(s.name)}</option>`).join('');
  $('simInputs').innerHTML = nv.input ? `<label class="field">${esc(nv.input.label)} <select id="simIn">${nv.input.opts.map(([v, t]) => `<option value="${v}"${v === sim.input ? ' selected' : ''}>${esc(t)}</option>`).join('')}</select></label>` : '';
  if ($('simIn')) $('simIn').onchange = (e) => { sim.input = e.target.value; stop(); loadSim(); };
  $('toFlow').href = '#quy-trinh-' + nv.id;
  // khối và đường tham gia
  const nodes = new Set(), links = new Set();
  for (const s of sim.steps) { nodes.add(s.n); if (s.mv) { links.add(s.mv[0]); LINKS[s.mv[0]].ends.forEach((x) => nodes.add(x)); } }
  if (nodes.has('esp')) { nodes.add('lcd'); links.add('lcd'); }
  for (const k of Object.keys(NODES)) $('s-n-' + k).classList.toggle('dim', !nodes.has(k));
  for (const k of Object.keys(LINKS)) {
    $('s-l-' + k).classList.toggle('dim', !links.has(k));
    document.querySelectorAll(`#simDiagram .ll[data-l="${k}"]`).forEach((t) => t.classList.toggle('dim', !links.has(k)));
  }
  $('timeline').innerHTML = sim.steps.map((s, i) => `<li><button type="button" data-i="${i}" class="${s.end === 'err' ? 'err' : ''}" aria-label="Bước ${i + 1}: ${esc(s.t)}" title="${esc(s.t)}">${i + 1}</button></li>`).join('');
  go(keepStep ?? -1, false);
}
function go(i, animate = true) {
  sim.i = Math.max(-1, Math.min(sim.steps.length - 1, i));
  const nv = nvById(sim.nv), s = sim.steps[sim.i];
  const st = initState(nv, sim.input);
  for (let k = 0; k <= sim.i; k++) Object.assign(st, sim.steps[k].set || {});
  setLive('s', st);
  document.querySelectorAll('#timeline button').forEach((b, k) => { b.classList.toggle('cur', k === sim.i); b.classList.toggle('done', k < sim.i); });
  for (const k of Object.keys(NODES)) $('s-n-' + k).classList.toggle('on', !!s && s.n === k);
  for (const k of Object.keys(LINKS)) { const el = $('s-l-' + k); el.classList.toggle('on', !!(s && s.mv && s.mv[0] === k)); el.classList.toggle('ws', !!(s && s.mv && s.mv[0] === k && s.mv[3] === 'ws')); }
  $('bPrev').disabled = sim.i < 0; $('bReset').disabled = sim.i < 0; $('bNext').disabled = sim.i >= sim.steps.length - 1;
  const ex = $('explain');
  ex.className = 'panel explain' + (s && s.end ? ' ' + s.end : '');
  const who = `<p class="who">Tác nhân: ${esc(nv.actor)} · Điều kiện: ${esc(nv.cond)}${nv.req.length ? ' · Yêu cầu ' + nv.req.join(', ') : ''}</p>`;
  if (!s) {
    ex.innerHTML = who + `<h3>${esc(nvCode(nv))}: ${esc(nv.t)}</h3><p>Tình huống “${esc(nv.sc[sim.sc].name)}” gồm ${sim.steps.length} bước. Bấm <b>Chạy</b> để xem tự động, hoặc <b>Tiến</b> để đi từng bước. Mỗi bước tô sáng khối đang làm việc, gói tin chạy trên đường nối và dòng mã đang chạy.</p>`;
    $('fnName').textContent = 'Chưa chạy'; $('fnFile').textContent = ''; $('caller').textContent = '';
    $('code').innerHTML = ''; $('dataFlow').innerHTML = '<p class="mut">Chưa có dữ liệu. Hãy bắt đầu mô phỏng.</p>'; $('vars').innerHTML = '';
    hidePacket(); return;
  }
  ex.innerHTML = who + `<h3>Bước ${sim.i + 1}/${sim.steps.length}: ${esc(s.t)}</h3>${s.d ? `<p>${esc(s.d)}</p>` : ''}` +
    (s.end ? `<p><b>${s.end === 'err' ? 'Kết thúc: luồng dừng ở lỗi này.' : 'Kết thúc: nghiệp vụ hoàn thành.'}</b></p>` : '');
  const c = CODE[s.fn];
  $('fnName').textContent = tenHam(s); $('fnFile').textContent = c.f; $('caller').textContent = 'Được gọi bởi: ' + (s.by || '—');
  const lines = c.c.replace(/^\n/, '').split('\n');
  const hl = s.hl || [];
  $('code').innerHTML = lines.map((l, k) => `<span${hl.some((h) => h && l.includes(h)) ? ' class="hl"' : ''}><i>${c.n ? c.n[k] || '' : k + 1}</i>${esc(l)}</span>`).join('');
  const first = $('code').querySelector('.hl'); if (first) $('code').scrollTop += first.getBoundingClientRect().top - $('code').getBoundingClientRect().top - 60;
  const box = (d, side) => d ? `<div class="box"><small style="color:var(--${d[0] || 'ink'})">${esc(side)}${d[0] ? ' · ' + esc(PROTO[d[0]] || d[0]) : ''}</small><span class="mut">${esc(d[1])}</span><br><code>${esc(d[2])}</code></div>` : `<div class="box"><small>${side}</small><span class="mut">—</span></div>`;
  $('dataFlow').innerHTML = box(s.in, 'Vào') + '<span class="arr">→</span>' + box(s.out, 'Ra');
  $('vars').innerHTML = Object.entries(s.v || {}).map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join('') || '<tr><td colspan="2" class="mut">Bước này không đổi biến nào.</td></tr>';
  if (s.mv && animate) packet(s.mv); else if (s.mv) packet(s.mv, true); else hidePacket();
}
let raf = 0;
function hidePacket() { cancelAnimationFrame(raf); $('s-pk').setAttribute('visibility', 'hidden'); }
function packet(mv, still) {
  cancelAnimationFrame(raf);
  const path = $('s-l-' + mv[0]), len = path.getTotalLength(), g = $('s-pk');
  const color = getComputedStyle(document.documentElement).getPropertyValue('--' + protoOf(mv)).trim() || '#333';
  const [cir, rect, text] = g.children;
  cir.setAttribute('fill', color); rect.setAttribute('fill', color);
  text.textContent = mv[2].length > 34 ? mv[2].slice(0, 33) + '…' : mv[2];
  const w = text.getComputedTextLength() + 18; rect.setAttribute('width', w);
  g.setAttribute('visibility', 'visible');
  const place = (f) => {
    const pt = path.getPointAtLength(mv[1] > 0 ? f * len : (1 - f) * len);
    cir.setAttribute('cx', pt.x); cir.setAttribute('cy', pt.y);
    const rx = Math.max(4, Math.min(976 - w, pt.x - w / 2)), ry = pt.y - 40 < 4 ? pt.y + 14 : pt.y - 40;
    rect.setAttribute('x', rx); rect.setAttribute('y', ry); text.setAttribute('x', rx + 9); text.setAttribute('y', ry + 18);
  };
  if (still || reduced) { place(1); return; }
  const dur = Math.min(1600, Number($('speed').value) * 0.45), t0 = performance.now();
  const tick = (t) => { const f = Math.min(1, (t - t0) / dur); place(f); if (f < 1) raf = requestAnimationFrame(tick); };
  raf = requestAnimationFrame(tick);
}
function stop() { clearInterval(sim.timer); sim.timer = null; $('bPlay').textContent = 'Chạy'; }
function play() {
  if (sim.timer) return stop();
  if (sim.i >= sim.steps.length - 1) go(-1, false);
  $('bPlay').textContent = 'Tạm dừng';
  go(sim.i + 1);
  sim.timer = setInterval(() => { if (sim.i >= sim.steps.length - 1) return stop(); go(sim.i + 1); }, Number($('speed').value));
}

/* ================= Khởi tạo và điều hướng ================= */
function boot() {
  renderAnalysis();
  renderModel();
  $('simDiagram').innerHTML = diagram('s', false);
  const opts = NVS.map((n) => `<option value="${n.id}">${nvCode(n)}: ${esc(n.t)}</option>`).join('');
  $('simNv').innerHTML = opts; $('flowNv').innerHTML = opts;
  $('simNv').onchange = (e) => { location.hash = 'mo-phong-' + e.target.value; };
  $('flowNv').onchange = (e) => { location.hash = 'quy-trinh-' + e.target.value; };
  $('simSc').onchange = (e) => { stop(); sim.sc = Number(e.target.value); loadSim(); };
  $('flowChips').onclick = (e) => { const c = e.target.closest('.chip'); if (c) { flow.sc = Number(c.dataset.i); renderFlow(); } };
  $('bPlay').onclick = play;
  $('bNext').onclick = () => { stop(); go(sim.i + 1); };
  $('bPrev').onclick = () => { stop(); go(sim.i - 1, false); };
  $('bReset').onclick = () => { stop(); go(-1, false); };
  $('speed').onchange = () => { if (sim.timer) { stop(); play(); } };
  $('timeline').onclick = (e) => { const b = e.target.closest('button'); if (b) { stop(); go(Number(b.dataset.i)); } };
  const openStep = (card) => { sim.nv = flow.nv; sim.sc = flow.sc; pendingStep = Number(card.dataset.i); location.hash = 'mo-phong-' + flow.nv; };
  $('lanes').addEventListener('click', (e) => { const c = e.target.closest('.card'); if (c) openStep(c); });
  $('lanes').addEventListener('keydown', (e) => { const c = e.target.closest('.card'); if (c && e.key === 'Enter') openStep(c); });
  $('lanes').addEventListener('pointermove', (e) => { const c = e.target.closest('.card'); if (c) { const s = flowSteps[c.dataset.i]; showPop(e, `Bước ${Number(c.dataset.i) + 1}: ${s.t}`, s.d || ''); } else hidePop(); });
  $('lanes').addEventListener('pointerleave', hidePop);
  $('keys').innerHTML = '<li><i></i>Thứ tự xử lý</li>' + ['http', 'ws', 'mqtt', 'i2c', 'gpio', 'sql'].map((p) => `<li><i style="background:var(--${p})"></i>${PROTO[p]}</li>`).join('');
  addEventListener('keydown', (e) => {
    if ($('tab-mo-phong').hidden || /SELECT|INPUT|TEXTAREA/.test(document.activeElement?.tagName)) return;
    if (e.key === 'ArrowRight') { stop(); go(sim.i + 1); e.preventDefault(); }
    else if (e.key === 'ArrowLeft') { stop(); go(sim.i - 1, false); e.preventDefault(); }
    else if (e.key === ' ' && !document.activeElement?.closest('button')) { play(); e.preventDefault(); }
  });
  addEventListener('hashchange', route);
  route();
}
let pendingStep = null;
function route() {
  const h = location.hash.slice(1) || 'phan-tich';
  let m;
  let tab = 'phan-tich';
  if (h === 'mo-hinh') tab = 'mo-hinh';
  else if ((m = h.match(/^quy-trinh-(\d+)$/))) { tab = 'quy-trinh'; if (flow.nv !== Number(m[1])) { flow.nv = Number(m[1]); flow.sc = 0; } }
  else if ((m = h.match(/^mo-phong-(\d+)$/))) {
    tab = 'mo-phong'; const id = Number(m[1]);
    if (sim.nv !== id && pendingStep === null) { sim.nv = id; sim.sc = 0; }
    sim.nv = id;
  }
  for (const t of ['phan-tich', 'mo-hinh', 'quy-trinh', 'mo-phong']) {
    $('tab-' + t).hidden = t !== tab;
    $('nav-' + t).toggleAttribute('aria-current', t === tab);
    if (t === tab) $('nav-' + t).setAttribute('aria-current', 'page');
  }
  $('nav-quy-trinh').href = '#quy-trinh-' + (tab === 'mo-phong' ? sim.nv : flow.nv);
  $('nav-mo-phong').href = '#mo-phong-' + (tab === 'quy-trinh' ? flow.nv : sim.nv);
  try { $('nav-' + tab).scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (e) {}
  hidePop();
  if (tab !== 'mo-phong') stop();
  if (tab === 'quy-trinh') renderFlow();
  if (tab === 'mo-phong') { const p = pendingStep; pendingStep = null; loadSim(p ?? undefined); if (p !== null) go(p, true); }
  const nv = nvById(tab === 'quy-trinh' ? flow.nv : sim.nv);
  document.title = tab === 'mo-phong' ? `Mô phỏng ${nvCode(nv)}: ${nv.t}` : tab === 'quy-trinh' ? `Quy trình ${nvCode(nv)}` : 'Hệ thống tưới cây IoT';
}
boot();
}
