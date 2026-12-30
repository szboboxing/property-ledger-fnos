/* ============================================================
   物业管理台账 · 飞牛 fnOS 版（业务逻辑）
   ------------------------------------------------------------
   来源：https://github.com/szboboxing/property-ledger-cloudflare
   许可：MIT（见仓库根目录 LICENSE）
   说明：业务逻辑与上游保持一致，仅做两处运行时无关的最小适配，
        差异见仓库根目录 PATCHES.md。
   ============================================================ */

/* ============================================================
   物业管理台账 · Cloudflare Workers 版
   - 前端：public/index.html（原 PHP 版单页，零改动接口路径）
   - 后端：本文件，等价移植 api.php 的 16 个 action
   - 数据库：Cloudflare D1（SQLite，免费额度）
   - 图片：Cloudflare R2（收款码原图，免费额度）
   ============================================================ */

const PBKDF2_ITER = 60000;
const SESSION_TTL = 30 * 24 * 3600;      // 30 天
const MAX_INPUT = 8 * 1024 * 1024;
// [v1.3.4] 静态资源（账单图背景图）随备份一起保存/恢复
const ASSET_NAME_RE = /^bill-bg-[A-Za-z0-9._-]+\.(jpg|jpeg|png|webp)$/i;
const MAX_ASSET_FILE = 12 * 1024 * 1024;   // 单张资源文件上限

const ALL_FEATS = ['bills', 'reports', 'leases', 'rooms', 'tenants', 'properties', 'settings'];
const ROLES = ['admin', 'editor', 'viewer'];  // admin=总管理员, editor=可编辑, viewer=只读

const META = {
  properties: {
    table: 'properties',
    cols: ['name', 'type', 'address', 'managementContact', 'utilityContact', 'note', 'createdAt'],
    int: ['type'], num: [], bool: [],
  },
  rooms: {
    table: 'rooms',
    cols: ['propertyId', 'name', 'area', 'defaultRent', 'note', 'isArchived', 'createdAt'],
    int: ['propertyId'], num: ['area', 'defaultRent'], bool: ['isArchived'],
  },
  tenants: {
    table: 'tenants',
    cols: ['name', 'phone', 'idCard', 'note', 'createdAt'],
    int: [], num: [], bool: [],
  },
  leases: {
    table: 'leases',
    cols: ['roomId', 'tenantId', 'startDate', 'endDate', 'rentAmount', 'houseDeposit', 'utilityDeposit',
      'paymentDay', 'paymentCycle', 'escMode', 'escValue', 'note', 'status', 'createdAt'],
    int: ['roomId', 'tenantId', 'paymentDay', 'paymentCycle', 'escMode', 'status'],
    num: ['rentAmount', 'houseDeposit', 'utilityDeposit', 'escValue'], bool: [],
  },
  bills: {
    table: 'bills',
    cols: ['leaseId', 'roomId', 'tenantId', 'periodStart', 'periodEnd', 'dueDate', 'rentAmount',
      'totalAmount', 'paidAmount', 'status', 'paidAt', 'note', 'isManual', 'createdAt'],
    int: ['leaseId', 'roomId', 'tenantId', 'status'],
    num: ['rentAmount', 'totalAmount', 'paidAmount'], bool: ['isManual'],
  },
  billItems: {
    table: 'bill_items',
    cols: ['billId', 'name', 'amount', 'remark'],
    int: ['billId'], num: ['amount'], bool: [],
  },
  payments: {
    table: 'payments',
    cols: ['billId', 'amount', 'paidAt', 'method', 'note', 'createdAt'],
    int: ['billId', 'method'], num: ['amount'], bool: [],
  },
  knowledge: {
    table: 'knowledge',
    cols: ['title', 'content', 'category', 'leaseId', 'createdAt', 'updatedAt'],
    int: ['category', 'leaseId'], num: [], bool: [],
  },
  users: {
    table: 'users',
    cols: ['userName', 'displayName', 'isAdmin', 'isActive', 'passwordHash', 'features', 'role', 'lastLoginAt', 'createdAt'],
    int: [], num: [], bool: ['isAdmin', 'isActive'],
  },
};

/* ---------------- 基础工具 ---------------- */
class Fail extends Error {}

const enc = new TextEncoder();

function jsonResp(data, init = {}) {
  const headers = new Headers(init.headers || {});
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  headers.set('X-Content-Type-Options', 'nosniff');
  return new Response(JSON.stringify(data), { status: init.status || 200, headers });
}
const ok = (data = null) => jsonResp({ ok: true, data });
const bad = (msg, status = 200) => jsonResp({ ok: false, error: msg }, { status });

function b64(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < arr.length; i++) s += String.fromCharCode(arr[i]);
  return btoa(s);
}
function unb64(str) {
  const bin = atob(str);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return arr;
}
function b64url(bytes) {
  return b64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function randHex(n) {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return [...b].map(x => x.toString(16).padStart(2, '0')).join('');
}
function safeEqual(a, b) {
  const x = String(a), y = String(b);
  if (x.length !== y.length) return false;
  let r = 0;
  for (let i = 0; i < x.length; i++) r |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return r === 0;
}
function nowStr() {                    // yyyy-MM-dd HH:mm（东八区，与原 PHP 版展示一致）
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  return d.toISOString().slice(0, 16).replace('T', ' ');
}
function localIso() {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  return d.toISOString().replace('Z', '+08:00').replace(/\.\d{3}/, '');
}

/* ---------------- 密码（PBKDF2-SHA256，格式与 HTML 版完全一致） ---------------- */
async function pbkdf2(password, saltBytes, iterations) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: saltBytes, iterations, hash: 'SHA-256' }, key, 256);
  return new Uint8Array(bits);
}
async function hashPassword(password) {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const bits = await pbkdf2(password, salt, PBKDF2_ITER);
  return `pbkdf2$${PBKDF2_ITER}$${b64(salt)}$${b64(bits)}`;
}
function isLegacyHash(stored) { return /^(pbkdf2|sha256js)\$/.test(String(stored || '')); }
function isBcryptHash(stored) { return /^\$2[aby]\$/.test(String(stored || '')); }

async function verifyPassword(password, stored) {
  stored = String(stored || '');
  const m = /^(pbkdf2|sha256js)\$(\d+)\$([^$]+)\$([^$]+)$/.exec(stored);
  if (m) {
    let salt, want;
    try { salt = unb64(m[3]); want = unb64(m[4]); } catch (e) { return false; }
    if (!want.length) return false;
    const iter = Math.max(1, parseInt(m[2], 10) || PBKDF2_ITER);
    const got = await pbkdf2(password, salt, iter);
    return safeEqual(b64(got), b64(want));
  }
  return false;    // bcrypt（PHP 版）不支持，登录时单独提示
}

/* ---------------- 会话（签名 Cookie，无需服务端 session 表） ---------------- */
function getCookie(request, name) {
  const raw = request.headers.get('Cookie') || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}
async function hmac(env, data) {
  const key = await crypto.subtle.importKey('raw', enc.encode(env.SESSION_SECRET),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(data))));
}
async function makeSessionCookie(env, request, userId) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL;
  const payload = `${userId}.${exp}`;
  const sig = await hmac(env, payload);
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `PLSESSID=${payload}.${sig}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL}${secure}`;
}
const CLEAR_COOKIE = 'PLSESSID=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0';

async function sessionUserId(env, request) {
  const v = getCookie(request, 'PLSESSID');
  if (!v) return 0;
  const i = v.lastIndexOf('.');
  if (i < 0) return 0;
  const payload = v.slice(0, i), sig = v.slice(i + 1);
  if (!safeEqual(sig, await hmac(env, payload))) return 0;
  const [uid, exp] = payload.split('.');
  if (!uid || !exp || Number(exp) * 1000 < Date.now()) return 0;
  return parseInt(uid, 10) || 0;
}

/* ---------------- 类型转换 ---------------- */
function typeMap(meta) {
  const t = {};
  for (const c of meta.int) t[c] = 'int';
  for (const c of meta.num) t[c] = 'num';
  for (const c of meta.bool) t[c] = 'bool';
  return t;
}
function castWrite(v, type) {
  if (v === null || v === undefined) return null;
  if (type === 'int') return Math.trunc(Number(v) || 0);
  if (type === 'num') return Number(v) || 0;
  if (type === 'bool') return v ? 1 : 0;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}
function rowOut(meta, row, stripHash = false) {
  const t = typeMap(meta);
  const o = { id: Math.trunc(Number(row.id) || 0) };
  for (const c of meta.cols) {
    if (stripHash && c === 'passwordHash') continue;
    const v = row[c] === undefined ? null : row[c];
    if (v === null) { o[c] = null; continue; }
    const ty = t[c] || 'str';
    if (ty === 'int') o[c] = Math.trunc(Number(v) || 0);
    else if (ty === 'num') o[c] = Number(v) || 0;
    else if (ty === 'bool') o[c] = Number(v) !== 0;
    else o[c] = v;
  }
  return o;
}

/* ---------------- 数据访问 ---------------- */
function metaOf(store) {
  const m = META[store];
  if (!m) throw new Fail('未知数据表：' + store);
  return m;
}
/* ---------------- 经验库富文本清洗（服务端深度防御） ----------------
 * 渲染端已用 DOMParser 独立文档清洗（不触发脚本）；本层在入库前再做一遍
 * 白名单清洗，确保即使前端被绕过，库中也不留存 script / 事件处理器 / 危险协议。
 */
const RICH_ALLOWED_TAGS = new Set(['P','BR','B','STRONG','I','EM','U','S','STRIKE','OL','UL','LI','BLOCKQUOTE','H1','H2','H3','A','CODE','PRE','SPAN','DIV','HR']);
function sanitizeRichHtmlServer(html) {
  let s = String(html == null ? '' : html);
  if (!s) return s;
  // 1) 注释与 script / style 整块删除（连内容一起）
  s = s.replace(/<!--[\s\S]*?-->/g, '');
  s = s.replace(/<script\b[\s\S]*?<\/script\s*>/gi, '').replace(/<script\b[^>]*\/?>/gi, '');
  s = s.replace(/<style\b[\s\S]*?<\/style\s*>/gi, '').replace(/<style\b[^>]*\/?>/gi, '');
  // 2) 任意标签上的事件属性（含无引号形式）全部移除
  s = s.replace(/\s+on[a-z0-9_\-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  // 3) 危险协议：href / xlink:href 上的 javascript|vbscript|data:text|application，src 上的 javascript|vbscript —— 整个属性移除
  s = s.replace(/(\s+(?:href|xlink:href)\s*=\s*)("[^"]*"|'[^']*'|[^\s>]+)/gi, (m, p1, v) => {
    const raw = v.replace(/^["']|["']$/g, '').trim();
    return /^\s*(javascript:|vbscript:|data:\s*(text|application)\s*\/)/i.test(raw) ? '' : m;
  });
  s = s.replace(/(\s+src\s*=\s*)("[^"]*"|'[^']*'|[^\s>]+)/gi, (m, p1, v) => {
    const raw = v.replace(/^["']|["']$/g, '').trim();
    return /^\s*(javascript:|vbscript:)/i.test(raw) ? '' : m;
  });
  // 4) 白名单之外的标签剥壳（保留内容），迭代处理嵌套
  let prev = null;
  while (prev !== s) {
    prev = s;
    s = s.replace(/<\/?([a-zA-Z][a-zA-Z0-9:-]*)((?:\s|"[^"]*"|'[^']*')*)>/g, (m, name) => {
      return RICH_ALLOWED_TAGS.has(name.toUpperCase()) ? m : '';
    });
  }
  return s;
}

function putValues(meta, rec, forUpdate) {
  // 经验库内容字段：入库前服务端清洗（与前端 DOMParser 清洗构成双保险）
  if (meta.table === 'knowledge' && rec && rec.content != null) {
    rec.content = sanitizeRichHtmlServer(rec.content);
  }
  const t = typeMap(meta);
  let cols = meta.cols;
  if (meta.table === 'users' && forUpdate) cols = cols.filter(c => c !== 'passwordHash');
  const vals = cols.map(c => {
    const v = Object.prototype.hasOwnProperty.call(rec, c) ? rec[c] : null;
    return castWrite(v, t[c] || 'str');
  });
  return { cols, vals };
}
async function putRecord(env, meta, rec) {
  const id = Math.trunc(Number(rec.id) || 0);
  const { cols, vals } = putValues(meta, rec, id > 0);
  if (id > 0) {
    const sql = `UPDATE ${meta.table} SET ${cols.map(c => `${c} = ?`).join(', ')} WHERE id = ?`;
    await env.DB.prepare(sql).bind(...vals, id).run();
    return id;
  }
  const sql = `INSERT INTO ${meta.table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`;
  const res = await env.DB.prepare(sql).bind(...vals).run();
  return Math.trunc(Number(res.meta.last_row_id) || 0);
}
async function insertWithId(env, meta, rec) {
  const { cols, vals } = putValues(meta, rec, false);
  const id = Math.trunc(Number(rec.id) || 0);
  if (id > 0) {
    const sql = `INSERT INTO ${meta.table} (id,${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`;
    await env.DB.prepare(sql).bind(id, ...vals).run();
    return id;
  }
  const sql = `INSERT INTO ${meta.table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`;
  const res = await env.DB.prepare(sql).bind(...vals).run();
  return Math.trunc(Number(res.meta.last_row_id) || 0);
}
function kvDecode(raw) {
  if (raw === null || raw === undefined) return null;
  raw = String(raw);
  try { return JSON.parse(raw); }
  catch (e) { return raw === 'null' ? null : raw; }
}
async function kvRead(env, key) {
  const r = await env.DB.prepare('SELECT value FROM kv WHERE key = ? LIMIT 1').bind(String(key)).first();
  if (!r) return { found: false, value: null };
  return { found: true, value: kvDecode(r.value) };
}
async function kvWrite(env, key, value) {
  const raw = JSON.stringify(value === undefined ? null : value);
  await env.DB.prepare('INSERT INTO kv (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .bind(String(key), raw).run();
}

/* ---------------- XLSX 导出（纯 JS 实现，无第三方依赖） ---------------- */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function zipStore(files) {
  // files: [{name, data(Buffer)}] —— STORE（不压缩）方式打包，兼容所有 ZIP 读取器
  const chunks = [], central = [];
  let offset = 0;
  for (const f of files) {
    const nameBuf = Buffer.from(f.name, 'utf8');
    const data = f.data;
    const crc = crc32(data);
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);
    chunks.push(local, data);
    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);
    central.push(cd);
    offset += local.length + data.length;
  }
  const cdBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cdBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...chunks, cdBuf, end]);
}
function xmlEsc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
function colLetter(n) {
  let s = '';
  while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); }
  return s;
}
function buildXlsx(sheetName, headers, rows) {
  // rows: 二维数组；数字保持数字类型，其余按字符串写入（inline string）
  const colWidths = headers.map((h, i) => {
    let w = String(h).length;
    for (const r of rows) w = Math.max(w, String(r[i] ?? '').length);
    return Math.min(Math.max(w + 4, 10), 42);
  });
  const colsXml = colWidths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('');
  const sheetRows = [];
  sheetRows.push('<row r="1">' + headers.map((h, i) =>
    `<c r="${colLetter(i + 1)}1" s="1" t="inlineStr"><is><t>${xmlEsc(h)}</t></is></c>`).join('') + '</row>');
  rows.forEach((r, ri) => {
    const cells = r.map((v, ci) => {
      const ref = `${colLetter(ci + 1)}${ri + 2}`;
      if (typeof v === 'number') return `<c r="${ref}" s="2"><v>${v}</v></c>`;
      return `<c r="${ref}" s="2" t="inlineStr"><is><t>${xmlEsc(v)}</t></is></c>`;
    }).join('');
    sheetRows.push(`<row r="${ri + 2}">${cells}</row>`);
  });
  const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cols>${colsXml}</cols><sheetData>${sheetRows.join('')}</sheetData></worksheet>`;
  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts>
<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF6B7F5E"/><bgColor indexed="64"/></patternFill></fill></fills>
<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left style="thin"><color rgb="FFD9D4CC"/></left><right style="thin"><color rgb="FFD9D4CC"/></right><top style="thin"><color rgb="FFD9D4CC"/></top><bottom style="thin"><color rgb="FFD9D4CC"/></bottom><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf><xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1"/></cellXfs>
</styleSheet>`;
  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${xmlEsc(sheetName)}" sheetId="1" r:id="rId1"/></sheets></workbook>`;
  const workbookRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`;
  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`;
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`;
  return zipStore([
    { name: '[Content_Types].xml', data: Buffer.from(contentTypes, 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(rootRels, 'utf8') },
    { name: 'xl/workbook.xml', data: Buffer.from(workbookXml, 'utf8') },
    { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from(workbookRels, 'utf8') },
    { name: 'xl/styles.xml', data: Buffer.from(stylesXml, 'utf8') },
    { name: 'xl/worksheets/sheet1.xml', data: Buffer.from(sheetXml, 'utf8') },
  ]);
}

/* ---------------- 登录限流 ---------------- */
async function loginAllowed(env, ip) {
  const r = await env.DB.prepare('SELECT cnt, first_at FROM login_fails WHERE ip = ?').bind(ip).first();
  if (!r) return true;
  if (Date.now() / 1000 - Number(r.first_at) > 600) return true;
  return Number(r.cnt) < 10;
}
async function loginFail(env, ip) {
  const now = Math.floor(Date.now() / 1000);
  await env.DB.prepare(
    `INSERT INTO login_fails (ip,cnt,first_at) VALUES (?,1,?)
     ON CONFLICT(ip) DO UPDATE SET
       cnt = CASE WHEN ? - first_at > 600 THEN 1 ELSE cnt + 1 END,
       first_at = CASE WHEN ? - first_at > 600 THEN ? ELSE first_at END`)
    .bind(ip, now, now, now, now).run();
}
async function loginClear(env, ip) {
  await env.DB.prepare('DELETE FROM login_fails WHERE ip = ?').bind(ip).run();
}

/* ---------------- 用户 ---------------- */
async function currentUser(env, request) {
  const uid = await sessionUserId(env, request);
  if (!uid) return null;
  return await env.DB.prepare('SELECT * FROM users WHERE id = ? AND isActive <> 0 LIMIT 1').bind(uid).first();
}
function sessionObj(row) {
  return {
    userId: Number(row.id),
    userName: row.userName,
    displayName: row.displayName,
    isAdmin: Number(row.isAdmin) !== 0,
    role: row.role || (Number(row.isAdmin) !== 0 ? 'admin' : 'editor'),
    features: normFeaturesArr(row.features),
  };
}
function normFeaturesArr(csv) {
  const set = String(csv || '').split(',').map(s => s.trim()).filter(Boolean);
  return ALL_FEATS.filter(k => set.includes(k));
}
function normFeaturesCsv(csv) { return normFeaturesArr(csv).join(','); }

/* ---------------- 快照导入导出 ---------------- */
async function buildSnapshot(env) {
  const snap = { app: 'property-ledger-html', version: '1.4', exportedAt: localIso(), data: {} };
  for (const [store, m] of Object.entries(META)) {
    const rows = (await env.DB.prepare(`SELECT * FROM ${m.table} ORDER BY id`).all()).results || [];
    snap.data[store] = rows.map(r => rowOut(m, r, false));
  }
  const settings = {};
  const kvRows = (await env.DB.prepare('SELECT key,value FROM kv').all()).results || [];
  for (const r of kvRows) settings[r.key] = kvDecode(r.value);
  snap.data.settings = settings;
  return snap;
}

async function doImport(env, snap, currentUserId) {
  const d = snap && typeof snap === 'object' ? snap.data : null;
  if (!d || !Array.isArray(d.users) || d.users.length === 0 || !Array.isArray(d.properties))
    throw new Fail('这不是有效的台账备份文件。');

  const resetUsers = [];
  let tempPassword = null;

  // 预先把不可校验的密码哈希统一重置为同一个随机临时密码（仅 PHP 版 bcrypt 会遇到）
  const users = (d.users || []).map(u => ({ ...u }));
  for (const u of users) {
    if (!u.passwordHash || String(u.passwordHash).trim() === '') {
      u.passwordHash = await hashPassword('admin123');   // 与 PHP 版一致：空哈希重置为 admin123
      resetUsers.push(u.userName || ('#' + u.id));
      if (!tempPassword) tempPassword = 'admin123';
    } else if (isBcryptHash(u.passwordHash)) {
      if (!tempPassword) {
        tempPassword = randHex(5);                      // 10 位随机临时密码
      }
      u.passwordHash = await hashPassword(tempPassword);
      resetUsers.push(u.userName || ('#' + u.id));
    }
  }

  const stmts = [];
  for (const m of Object.values(META)) {
    stmts.push(env.DB.prepare(`DELETE FROM ${m.table}`));
  }
  stmts.push(env.DB.prepare('DELETE FROM kv'));

  const counts = {};
  for (const [store, m] of Object.entries(META)) {
    const rows = Array.isArray(d[store]) ? d[store] : [];
    const list = store === 'users' ? users : rows;
    for (const rec of list) {
      if (!rec || typeof rec !== 'object') continue;
      const { cols, vals } = putValues(m, rec, false);
      const id = Math.trunc(Number(rec.id) || 0);
      if (id > 0) {
        stmts.push(env.DB.prepare(
          `INSERT INTO ${m.table} (id,${cols.join(',')}) VALUES (?,${cols.map(() => '?').join(',')})`)
          .bind(id, ...vals));
      } else {
        stmts.push(env.DB.prepare(
          `INSERT INTO ${m.table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`)
          .bind(...vals));
      }
    }
    counts[store] = list.length;
  }

  if (d.settings && typeof d.settings === 'object') {
    for (const [k, v] of Object.entries(d.settings)) {
      stmts.push(env.DB.prepare(
        'INSERT INTO kv (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .bind(String(k), JSON.stringify(v === undefined ? null : v)));
    }
  }

  // D1 batch 为单事务，失败整体回滚
  await env.DB.batch(stmts);

  return { counts, resetUsers, tempPassword };
}

/* ---------------- 主处理 ---------------- */
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (path === '/qr/' || path.startsWith('/qr/')) return await serveQr(env, request, path);
      if (path === '/api.php' || path === '/api') return await handleApi(request, env, url);
      if (!env.SESSION_SECRET) return bad('部署未完成：缺少 SESSION_SECRET 环境变量。', 500);
      return await serveStatic(request, env);
    } catch (e) {
      console.error('[property-ledger] UNCAUGHT', e && e.stack || e);
      return bad('服务器内部错误，请稍后重试。', 500);
    }
  },
};

async function serveStatic(request, env) {
  if (!env.ASSETS) return new Response('Not Found', { status: 404 });
  const res = await env.ASSETS.fetch(request);
  const h = new Headers(res.headers);
  h.set('X-Content-Type-Options', 'nosniff');
  h.set('X-Frame-Options', 'SAMEORIGIN');
  h.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  h.set('Strict-Transport-Security', 'max-age=63072000; includeSubDomains');
  const ct = h.get('Content-Type') || '';
  if (ct.startsWith('text/html')) {
    // 严格 CSP：每次响应生成随机 nonce 注入内联 <script>，页面自身脚本能跑，
    // 而注入的 <script> 与内联事件处理器（onerror= 等）一律被浏览器拦截
    const nonce = randHex(16);
    let html = await res.text();
    html = html.replace(/<script(?=[\s>])/gi, `<script nonce="${nonce}"`);
    h.set('Content-Security-Policy',
      "default-src 'self'; script-src 'self' 'nonce-" + nonce + "'; " +
      "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; " +
      "font-src 'self' data:; connect-src 'self'; object-src 'none'; " +
      "base-uri 'self'; form-action 'self'; frame-ancestors 'self'");
    h.delete('Content-Length');
    return new Response(html, { status: res.status, headers: h });
  }
  return new Response(res.body, { status: res.status, headers: h });
}

async function serveQr(env, request, path) {
  const key = decodeURIComponent(path.replace(/^\/qr\//, ''));
  if (!/^pay_qrcode\.(png|jpg|jpeg|webp|gif)$/i.test(key)) return new Response('Not Found', { status: 404 });
  const obj = await env.BUCKET.get(key);
  if (!obj) return new Response('Not Found', { status: 404 });
  return new Response(obj.body, {
    headers: {
      'Content-Type': (obj.httpMetadata && obj.httpMetadata.contentType) || 'image/png',
      'Cache-Control': 'public, max-age=86400',
      'ETag': obj.httpEtag || '',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

async function handleApi(request, env, url) {
  const method = request.method.toUpperCase();
  if (method === 'OPTIONS') return new Response(null, { status: 204, headers: { 'Access-Control-Max-Age': '86400' } });
  if (method !== 'GET' && method !== 'POST') {
    return new Response(JSON.stringify({ ok: false, error: '方法不被允许' }), {
      status: 405, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Allow': 'GET, POST, OPTIONS' },
    });
  }

  const action = url.searchParams.get('action') || '';
  let raw = '';
  if (method === 'POST') raw = await request.text();
  if (raw.length > MAX_INPUT) return bad('请求体过大', 413);
  let input = {};
  if (raw) {
    try { input = JSON.parse(raw); } catch (e) { input = {}; }
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) input = {};
  const inObj = input;

  try {
    if (!env.SESSION_SECRET) return bad('部署未完成：缺少 SESSION_SECRET 环境变量。', 500);

    switch (action) {
      case 'login': {
        const u = String(inObj.userName || '').trim();
        const p = String(inObj.password || '');
        if (!u || !p) return bad('请输入登录名和密码。');
        // [fnOS 适配] 统一网关转发后远端地址恒为 127.0.0.1，
        // 原按 IP 计数会一人输错锁全站；改为 转发IP + 用户名 作为限流键
        const ip = clientIpKey(request, u);
        if (!(await loginAllowed(env, ip))) return bad('登录尝试过于频繁，请稍后再试。');
        const row = await env.DB.prepare('SELECT * FROM users WHERE LOWER(userName) = LOWER(?) LIMIT 1').bind(u).first();
        if (!row || !Number(row.isActive)) { await loginFail(env, ip); return bad('账号不存在或已停用。'); }
        if (isBcryptHash(row.passwordHash)) {
          return bad('该账号密码来自 PHP 版（bcrypt），Cloudflare 版无法校验，请让管理员在「设置」中重建账号。');
        }
        if (!(await verifyPassword(p, row.passwordHash))) { await loginFail(env, ip); return bad('密码错误，请重试。'); }
        await loginClear(env, ip);
        if (isLegacyHash(row.passwordHash) && String(row.passwordHash).startsWith('sha256js$')) {
          await env.DB.prepare('UPDATE users SET passwordHash = ? WHERE id = ?')
            .bind(await hashPassword(p), Number(row.id)).run();
        }
        await env.DB.prepare('UPDATE users SET lastLoginAt = ? WHERE id = ?').bind(nowStr(), Number(row.id)).run();
        const s = sessionObj(row);
        return jsonResp({ ok: true, data: s }, { headers: { 'Set-Cookie': await makeSessionCookie(env, request, Number(row.id)) } });
      }

      case 'logout':
        return jsonResp({ ok: true, data: null }, { headers: { 'Set-Cookie': CLEAR_COOKIE } });

      case 'session': {
        const row = await currentUser(env, request);
        return ok(row ? sessionObj(row) : null);
      }

      case 'list': {
        await requireLogin(env, request);
        const store = String(inObj.store || '');
        if (store === 'kv') {
          const rows = (await env.DB.prepare('SELECT key,value FROM kv').all()).results || [];
          return ok(rows.map(r => ({ key: r.key, value: kvDecode(r.value) })));
        }
        const m = metaOf(store);
        const rows = (await env.DB.prepare(`SELECT * FROM ${m.table} ORDER BY id`).all()).results || [];
        const strip = m.table === 'users';
        return ok(rows.map(r => rowOut(m, r, strip)));
      }

      case 'get': {
        await requireLogin(env, request);
        const m = metaOf(String(inObj.store || ''));
        const id = Math.trunc(Number(inObj.id) || 0);
        const row = await env.DB.prepare(`SELECT * FROM ${m.table} WHERE id = ? LIMIT 1`).bind(id).first();
        return ok(row ? rowOut(m, row, m.table === 'users') : null);
      }

      case 'put': {
        const store = String(inObj.store || '');
        if (store === 'users') await requireAdmin(env, request); else await requireEditor(env, request);
        if (store === 'kv') {
          const rec = inObj.record;
          if (!rec || typeof rec !== 'object' || !('key' in rec)) return bad('kv 记录须包含 key。');
          await kvWrite(env, rec.key, rec.value === undefined ? null : rec.value);
          return ok(rec.key);
        }
        const rec = inObj.record;
        if (!rec || typeof rec !== 'object') return bad('缺少记录数据。');
        return ok(await putRecord(env, metaOf(store), rec));
      }

      case 'delete': {
        const store = String(inObj.store || '');
        if (store === 'users') await requireAdmin(env, request); else await requireEditor(env, request);
        if (store === 'kv') {
          await env.DB.prepare('DELETE FROM kv WHERE key = ?').bind(String(inObj.id || '')).run();
          return ok(null);
        }
        const m = metaOf(store);
        await env.DB.prepare(`DELETE FROM ${m.table} WHERE id = ?`).bind(Math.trunc(Number(inObj.id) || 0)).run();
        return ok(null);
      }

      case 'clear': {
        const store = String(inObj.store || '');
        if (store === 'users' || store === 'kv') await requireAdmin(env, request); else await requireEditor(env, request);
        if (store === 'kv') { await env.DB.prepare('DELETE FROM kv').run(); return ok(null); }
        const m = metaOf(store);
        await env.DB.prepare(`DELETE FROM ${m.table}`).run();
        return ok(null);
      }

      case 'kv_get': {
        await requireLogin(env, request);
        return ok(await kvRead(env, String(inObj.key || '')));
      }

      case 'kv_set': {
        await requireEditor(env, request);
        await kvWrite(env, String(inObj.key || ''), inObj.value === undefined ? null : inObj.value);
        return ok(null);
      }

      case 'bulk_put': {
        const store = String(inObj.store || '');
        if (store === 'users') await requireAdmin(env, request); else await requireEditor(env, request);
        const recs = Array.isArray(inObj.records) ? inObj.records : [];
        let n = 0;
        if (store === 'kv') {
          for (const r of recs) {
            if (r && typeof r === 'object' && 'key' in r) { await kvWrite(env, r.key, r.value); n++; }
          }
          return ok(n);
        }
        const m = metaOf(store);
        for (const r of recs) {
          if (r && typeof r === 'object') { await putRecord(env, m, r); n++; }
        }
        return ok(n);
      }

      case 'clear_all': {
        await requireAdmin(env, request);
        for (const m of Object.values(META)) await env.DB.prepare(`DELETE FROM ${m.table}`).run();
        await env.DB.prepare('DELETE FROM kv').run();
        return ok(null);
      }

      // [fnOS 适配] 备份到 NAS 目录（默认共享目录，或用户授权的自定义目录）
      case 'backup_to_nas': {
        await requireAdmin(env, request);
        if (!env.BACKUP) return bad('当前运行环境不支持 NAS 备份。', 500);
        const snap = await buildSnapshot(env);
        const qrPack = await packQrForBackup(env);
        if (qrPack) snap.qrImage = qrPack;
        // [v1.3.4] 账单图背景图等静态资源一并进快照
        const assetsPack = await packAssetsForBackup(env);
        if (assetsPack) snap.assets = assetsPack;
        const dir = await kvGet(env, 'backup_dir');
        const res = await env.BACKUP.save(snap, dir);
        if (!res.ok) return bad(res.error || '备份保存失败。', 500);
        await kvWrite(env, 'lastBackupAt', new Date().toISOString());
        return ok(res);
      }

      // [fnOS 适配] 查询当前备份目录状态
      case 'backup_info': {
        await requireAdmin(env, request);
        if (!env.BACKUP) return bad('当前运行环境不支持 NAS 备份。', 500);
        const dir = await kvGet(env, 'backup_dir');
        return ok(await env.BACKUP.info(dir));
      }

      // [fnOS 适配] 设置/清除自定义备份目录（需用户先通过飞牛授权 API 选择目录）
      case 'set_backup_dir': {
        await requireAdmin(env, request);
        if (!env.BACKUP) return bad('当前运行环境不支持 NAS 备份。', 500);
        const dir = String(inObj.dir || '').trim();
        if (!dir) {
          await kvWrite(env, 'backup_dir', null);
          return ok(await env.BACKUP.info(null));
        }
        const gate = await env.BACKUP.probe(dir);
        if (!gate.ok) return bad(gate.error || '目录不可用。', 400);
        await kvWrite(env, 'backup_dir', dir);
        return ok(await env.BACKUP.info(dir));
      }

      case 'export': {
        await requireAdmin(env, request);
        const snap = await buildSnapshot(env);
        // [fnOS 适配] 收款码图片、账单图背景图随备份一并导出，换机恢复不丢图
        const qrPack = await packQrForBackup(env);
        if (qrPack) snap.qrImage = qrPack;
        const assetsPack = await packAssetsForBackup(env);
        if (assetsPack) snap.assets = assetsPack;
        return ok(snap);
      }

      case 'import': {
        await requireAdmin(env, request);
        const snapIn = inObj.snapshot;
        const counts = await doImport(env, snapIn, null);
        // [fnOS 适配] 备份若携带收款码图片，恢复后重新落盘并更新引用
        try {
          if (snapIn && snapIn.qrImage) {
            const restored = await restoreQrFromBackup(env, snapIn.qrImage);
            if (restored) counts.qrRestored = true;
          }
        } catch (_) { /* 图片恢复失败不影响数据恢复结果 */ }
        return ok(counts);
      }

      // [v1.3.4] 从备份恢复静态资源（账单图背景图）：前端逐张调用，单请求体不超过 8MB 上限
      case 'import_asset': {
        await requireAdmin(env, request);
        const name = String(inObj.name || '').trim();
        if (!ASSET_NAME_RE.test(name)) return bad('不支持的资源文件名。');
        const restored = await restoreAssetFromBackup(env, name, inObj.dataUrl);
        if (!restored) return bad('资源数据无效或写入失败：' + name);
        return ok({ name, restored: true });
      }

      case 'change_password': {
        const me = await requireLogin(env, request);
        const oldP = String(inObj.oldPassword || ''), newP = String(inObj.newPassword || '');
        if (!oldP || !newP) return bad('请填写原密码与新密码。');
        if (newP.length < 6) return bad('新密码至少 6 位。');
        if (isBcryptHash(me.passwordHash)) return bad('当前账号密码为 PHP bcrypt 格式，无法在此修改，请联系管理员重建。');
        if (!(await verifyPassword(oldP, me.passwordHash))) return bad('原密码不正确。');
        await env.DB.prepare('UPDATE users SET passwordHash = ? WHERE id = ?')
          .bind(await hashPassword(newP), Number(me.id)).run();
        return ok(null);
      }

      case 'user_create': {
        await requireAdmin(env, request);
        const u = String(inObj.userName || '').trim();
        let disp = String(inObj.displayName || '').trim();
        if (!disp) disp = u;
        const pass = String(inObj.password || '');
        const featCsv = normFeaturesCsv(inObj.features || '');
        const role = String(inObj.role || 'editor').trim();
        if (!ROLES.includes(role)) return bad('无效的角色类型。');
        if (!u) return bad('请填写登录名。');
        if (/\\s/u.test(u)) return bad('登录名不能包含空格。');
        if (pass.length < 6) return bad('初始密码至少 6 位。');
        const exists = await env.DB.prepare('SELECT id FROM users WHERE LOWER(userName) = LOWER(?) LIMIT 1').bind(u).first();
        if (exists) return bad('登录名已存在。');
        const res = await env.DB.prepare(
          'INSERT INTO users (userName,displayName,isAdmin,isActive,passwordHash,features,role,createdAt) VALUES (?,?,0,1,?,?,?,?)')
          .bind(u, disp, await hashPassword(pass), featCsv, role, nowStr()).run();
        return ok(Math.trunc(Number(res.meta.last_row_id) || 0));
      }

      // [v1.2.7] Excel 导出：生成 CSV（UTF-8 BOM），浏览器直接下载
      case 'export_excel': {
        await requireLogin(env, request);
        const type = String(inObj.type || url.searchParams.get('type') || 'bills');  // bills | leases | tenants | properties | payments
        const m = metaOf(type);
        const rows = (await env.DB.prepare(`SELECT * FROM ${m.table} ORDER BY id`).all()).results || [];
        const data = rows.map(r => rowOut(m, r, m.table === 'users'));
        const headers = type === 'bills' ? ['期号', '房间', '租客', '到期日', '应收', '已收', '状态']
          : type === 'leases' ? ['房间', '租客', '起租日', '到期日', '月租', '状态']
          : type === 'tenants' ? ['姓名', '手机', '证件号', '备注']
          : type === 'properties' ? ['名称', '类型', '地址', '物业联系人', '水电联系人', '备注']
          : type === 'payments' ? ['日期', '账单', '方式', '金额', '备注']
          : m.cols;
        const cols = type === 'bills' ? ['periodStart','roomId','tenantId','dueDate','totalAmount','paidAmount','status']
          : type === 'leases' ? ['roomId','tenantId','startDate','endDate','rentAmount','status']
          : type === 'tenants' ? ['name','phone','idCard','note']
          : type === 'properties' ? ['name','type','address','managementContact','utilityContact','note']
          : type === 'payments' ? ['paidAt','billId','method','amount','note']
          : m.cols;
        // 关联查询：补充房间名、租客名
        const roomMap = {}, tenantMap = {};
        if (type === 'bills' || type === 'leases') {
          const rooms = (await env.DB.prepare('SELECT id,name FROM rooms').all()).results || [];
          rooms.forEach(r => roomMap[r.id] = r.name);
          const tenants = (await env.DB.prepare('SELECT id,name FROM tenants').all()).results || [];
          tenants.forEach(t => tenantMap[t.id] = t.name);
        }
        const sheetName = { bills: '账单', leases: '租约', tenants: '租客', properties: '物业', payments: '收款' }[type] || type;
        const tableRows = data.map(row => cols.map(c => {
          if (type === 'bills' && c === 'roomId') return roomMap[row.roomId] || ('#' + row.roomId);
          if (type === 'bills' && c === 'tenantId') return tenantMap[row.tenantId] || ('#' + row.tenantId);
          if (type === 'leases' && c === 'roomId') return roomMap[row.roomId] || ('#' + row.roomId);
          if (type === 'leases' && c === 'tenantId') return tenantMap[row.tenantId] || ('#' + row.tenantId);
          if (c === 'status') return row.status === 0 ? '未付' : row.status === 1 ? '已付' : row.status === 2 ? '逾期' : row.status === 3 ? '已结清' : String(row.status);
          if (c === 'totalAmount' || c === 'paidAmount' || c === 'rentAmount' || c === 'amount') return Number(row[c] || 0);
          return row[c];
        }));
        const xlsxBuf = buildXlsx(sheetName, headers, tableRows);
        return new Response(xlsxBuf, {
          status: 200,
          headers: {
            'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'Content-Disposition': `attachment; filename="${type}_${nowStr().replace(/[: ]/g, '-')}.xlsx"`,
            'Cache-Control': 'no-store',
          },
        });
      }

      // [v1.2.7] 批量标记账单已付
      case 'batch_pay_bills': {
        await requireEditor(env, request);
        const ids = Array.isArray(inObj.ids) ? inObj.ids.map(Number).filter(n => n > 0) : [];
        if (!ids.length) return bad('请选择要标记的账单。');
        const amount = Number(inObj.amount) || 0;
        const method = String(inObj.method || '微信');
        const note = String(inObj.note || '');
        if (!amount || amount <= 0) return bad('请填写收款金额。');
        const now = nowStr();
        let n = 0;
        for (const id of ids) {
          const bill = await env.DB.prepare('SELECT * FROM bills WHERE id = ? LIMIT 1').bind(id).first();
          if (!bill) continue;
          if (Number(bill.status) === 1) continue;  // 已付跳过
          const newPaid = Number(bill.paidAmount || 0) + amount;
          const newStatus = newPaid >= Number(bill.totalAmount) ? 3 : 2;  // 3=已结清, 2=部分已付
          await env.DB.prepare('UPDATE bills SET paidAmount = ?, status = ? WHERE id = ?')
            .bind(newPaid, newStatus, id).run();
          await env.DB.prepare('INSERT INTO payments (billId,amount,paidAt,method,note,createdAt) VALUES (?,?,?,?,?,?)')
            .bind(id, amount, now, method, note, now).run();
          n++;
        }
        return ok({ count: n });
      }

      // [v1.2.7] 租约到期分级提醒数据
      case 'lease_reminders': {
        await requireLogin(env, request);
        const today = new Date();
        const rows = (await env.DB.prepare('SELECT * FROM leases WHERE status = 0 ORDER BY endDate').all()).results || [];
        const roomMap = {}, tenantMap = {};
        const rooms = (await env.DB.prepare('SELECT id,name FROM rooms').all()).results || [];
        rooms.forEach(r => roomMap[r.id] = r.name);
        const tenants = (await env.DB.prepare('SELECT id,name FROM tenants').all()).results || [];
        tenants.forEach(t => tenantMap[t.id] = t.name);
        const reminders = [];
        for (const row of rows) {
          const endDate = new Date(row.endDate + 'T00:00:00+08:00');
          const days = Math.ceil((endDate - today) / 86400000);
          if (days < 0 || days > 90) continue;
          let level = '';
          if (days <= 30) level = 'urgent';      // 30天内到期（紧急）
          else if (days <= 60) level = 'warn';      // 60天内到期（提醒）
          else if (days <= 90) level = 'info';      // 90天内到期（预告）
          reminders.push({
            id: row.id, roomId: row.roomId, roomName: roomMap[row.roomId] || '', tenantName: tenantMap[row.tenantId] || '',
            endDate: row.endDate, days, level, rentAmount: Number(row.rentAmount || 0),
          });
        }
        return ok(reminders);
      }

      case 'upload_qr': {
        await requireLogin(env, request);
        const dataUrl = String(inObj.dataUrl || '');
        const m = /^data:(image\/(png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
        if (!m) return bad('图片格式不支持，请上传 PNG/JPG/WEBP 图片。');
        let bytes;
        try { bytes = unb64(m[3]); } catch (e) { return bad('图片数据损坏，请重新上传。'); }
        if (bytes.length > 3 * 1024 * 1024) return bad('图片过大（超过 3MB），请压缩后再上传。');
        if (!env.BUCKET) return bad('未配置 R2 存储桶。', 500);
        const ext = m[2] === 'jpeg' ? 'jpg' : m[2];
        const key = `pay_qrcode.${ext}`;
        await env.BUCKET.put(key, bytes, {
          httpMetadata: { contentType: m[1], cacheControl: 'public, max-age=86400' },
          customMetadata: { uploadedAt: localIso() },
        });
        const url = `qr/${key}?v=${Date.now()}`; // [fnOS 适配] 相对路径，兼容网关子路径
        await kvWrite(env, 'pay_qrcode', url);
        return ok(url);
      }

      default:
        return bad('未知操作：' + action);
    }
  } catch (e) {
    if (e instanceof Fail) return bad(e.message);
    console.error('[property-ledger] API error', action, e && e.stack || e);
    return bad('数据库暂时不可用，请稍后重试。');
  }
}

async function requireLogin(env, request) {
  const u = await currentUser(env, request);
  if (!u) throw new Fail('未登录或会话已过期，请重新登录。');
  return u;
}
async function requireAdmin(env, request) {
  const u = await requireLogin(env, request);
  if (!Number(u.isAdmin)) throw new Fail('仅总管理员可执行此操作。');
  return u;
}
async function requireEditor(env, request) {
  const u = await requireLogin(env, request);
  if (u.role === 'viewer') throw new Fail('只读用户无法修改数据，请联系总管理员。');
  return u;
}

/* ---------------- fnOS 适配补充 ---------------- */
/**
 * 登录限流键：真实来源 IP + 用户名
 * - 网关转发：socket 恒为 127.0.0.1，退回读转发头（否则全站共用一个 IP）
 * - 端口直连（含公网映射）：socket 就是客户端真实地址，优先使用，
 *   且不受 X-Forwarded-For 伪造影响，保证暴力破解限流真的生效
 */
function clientIpKey(request, userName) {
  const socketIp = (request.headers.get('x-pl-socket-ip') || '').trim();
  const isLoopback = /^(::1|::ffff:127\.0\.0\.1|127\.0\.0\.1)$/.test(socketIp);
  const raw = socketIp && !isLoopback
    ? socketIp
    : request.headers.get('CF-Connecting-IP') ||
      (request.headers.get('X-Forwarded-For') || '').split(',')[0].trim() ||
      request.headers.get('X-Real-IP') ||
      socketIp ||
      '0.0.0.0';
  return `${String(raw).slice(0, 64)}|${String(userName || '').slice(0, 64)}`;
}

/* ---------------- fnOS 适配补充（v1.1：备份增强） ---------------- */
async function kvGet(env, key) {
  const row = await env.DB.prepare('SELECT value FROM kv WHERE key = ?').bind(String(key)).first();
  return row ? kvDecode(row.value) : null;
}

/** 读出当前收款码，打包成 base64 进备份 */
async function packQrForBackup(env) {
  if (!env.BUCKET) return null;
  const setting = await kvGet(env, 'pay_qrcode');
  if (!setting || typeof setting !== 'string') return null;
  const key = setting.split('?')[0].replace(/^qr\//, '');
  if (!key) return null;
  const obj = await env.BUCKET.get(key);
  if (!obj) return null;
  const buf = Buffer.from(await obj.arrayBuffer());
  if (!buf.length || buf.length > 5 * 1024 * 1024) return null;
  const type = (obj.httpMetadata && obj.httpMetadata.contentType) || 'image/png';
  return { key, contentType: type, dataUrl: 'data:' + type + ';base64,' + buf.toString('base64') };
}

/** 从备份里恢复收款码图片（兼容对象 {dataUrl} 与纯 dataURL 字符串两种格式） */
async function restoreQrFromBackup(env, qrImage) {
  if (!env.BUCKET) return false;
  const raw = qrImage && typeof qrImage === 'object' ? String(qrImage.dataUrl || '') : String(qrImage || '');
  const m = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i.exec(raw);
  if (!m) return false;
  const bytes = Buffer.from(m[2], 'base64');
  if (!bytes.length || bytes.length > 5 * 1024 * 1024) return false;
  const type = m[1].toLowerCase();
  const ext = type.includes('jpeg') ? 'jpg' : (type.split('/')[1] || 'png');
  const key = 'pay_qrcode.' + ext;
  await env.BUCKET.put(key, bytes, { httpMetadata: { contentType: type } });
  await kvWrite(env, 'pay_qrcode', 'qr/' + key + '?v=' + Date.now());
  return true;
}

/* ---------------- fnOS 适配补充（v1.3.4：备份包含静态资源） ---------------- */
/**
 * 读出要随备份一起保存的静态资源（账单图背景图 bill-bg-*.jpg 等），打包成 base64。
 * 文件来自 env.ASSETS：数据目录 assets/ 覆盖优先，其次安装包 public/。
 * 快照体积：21 张背景图原图约 22MB，base64 后约 29MB（无损，恢复后与备份时一致）。
 */
async function packAssetsForBackup(env) {
  const A = env.ASSETS;
  if (!A || typeof A.listNames !== 'function' || typeof A.readRaw !== 'function') return null;
  const images = [];
  for (const name of A.listNames(ASSET_NAME_RE)) {
    const buf = A.readRaw(name);
    if (!buf || !buf.length || buf.length > MAX_ASSET_FILE) continue;
    const type = /\.png$/i.test(name) ? 'image/png' : /\.webp$/i.test(name) ? 'image/webp' : 'image/jpeg';
    images.push({ name, contentType: type, size: buf.length, dataUrl: 'data:' + type + ';base64,' + buf.toString('base64') });
  }
  return images.length ? { images } : null;
}

/** 从备份恢复单张静态资源：校验文件名/数据格式后写入数据目录 assets/（原子写，跨升级保留） */
async function restoreAssetFromBackup(env, name, dataUrl) {
  const n = String(name || '').trim();
  if (!ASSET_NAME_RE.test(n) || n !== n.split(/[\\/]/).pop()) return false;
  const m = /^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=]+)$/i.exec(String(dataUrl || ''));
  if (!m) return false;
  let bytes;
  try { bytes = Buffer.from(m[2], 'base64'); } catch (_) { return false; }
  if (!bytes.length || bytes.length > MAX_ASSET_FILE) return false;
  if (!env.ASSETS || typeof env.ASSETS.writeRaw !== 'function') return false;
  return env.ASSETS.writeRaw(n, bytes);
}
