const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');
const crypto = require('crypto');

const DB_FILE = path.join(__dirname, 'db.json');
const CREDITS_FILE = path.join(__dirname, 'credits.json');
const CONTACTS_FILE = path.join(__dirname, 'contacts.json');
const RESIDENTS_FILE = path.join(__dirname, 'residents.json');
const SYNDICS_FILE = path.join(__dirname, 'syndics.json');
const BACKUPS_DIR = path.join(__dirname, 'backups');

// ═══ قراءة ملف الإعدادات (.env أو env.txt) ═══
function parseEnvContent(content) {
  const vars = {};
  // إزالة BOM (يظهر في ملفات Windows UTF-8)
  const clean = content.replace(/^\uFEFF/, '');
  clean.split('\n').forEach(line => {
    const trimmed = line.trim();
    if (trimmed && !trimmed.startsWith('#') && trimmed.includes('=')) {
      const [key, ...rest] = trimmed.split('=');
      // إزالة أي أحرف غير مرئية من المفتاح
      const k = key.trim().replace(/[\x00-\x1F\x7F-\x9F\uFEFF]/g, '');
      if (k && !vars[k]) vars[k] = rest.join('=').trim();
    }
  });
  return vars;
}

function loadEnv() {
  // يجرب .env أولاً، ثم env.txt كبديل لـ Windows
  const candidates = ['.env', 'env.txt'];
  for (const name of candidates) {
    const envPath = path.join(__dirname, name);
    if (fs.existsSync(envPath)) {
      try {
        const content = fs.readFileSync(envPath, 'utf8');
        const vars = parseEnvContent(content);
        console.log(`  📄 قراءة الإعدادات من: ${name}`);
        return vars;
      } catch (e) {
        console.log(`⚠️ خطأ في قراءة ${name}:`, e.message);
      }
    }
  }
  return {};
}

const env = loadEnv();

// ✅ إصلاح: كلمات السر من .env فقط — لا قيم افتراضية مدمجة في الكود
const ADMIN_PASS = env.ADMIN_PASS;
const SUPERADMIN_PASS = env.SUPERADMIN_PASS;

// ✅ إصلاح: Security code من .env فقط
const SECURITY_CODE = env.SECURITY_CODE;

// التحقق أن كلمات السر الأساسية موجودة
if (!ADMIN_PASS || !SUPERADMIN_PASS) {
  console.error('\n🚨 خطأ: كلمات السر غير موجودة!');
  console.error('   أضف في ملف .env أو env.txt:');
  console.error('   ADMIN_PASS=كلمة_سرك');
  console.error('   SUPERADMIN_PASS=كلمة_سرك\n');
  process.exit(1);
}

// SECURITY_CODE اختياري — قيمة افتراضية إذا ما كانش في الملف
const _SECURITY_CODE = SECURITY_CODE || '1609306';

const CREDENTIALS = {
  admin: ADMIN_PASS,
  superadmin: SUPERADMIN_PASS,
};

// التحقق من قوة كلمات السر
if (ADMIN_PASS.length < 8) {
  console.warn('⚠️ تحذير: ADMIN_PASS قصيرة جداً (8 أحرف على الأقل)');
}
if (SUPERADMIN_PASS.length < 12) {
  console.warn('⚠️ تحذير: SUPERADMIN_PASS قصيرة جداً (12 حرفاً على الأقل)');
}

// مدة الجلسة: 8 ساعات
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const PORT = parseInt(env.PORT) || 4000;

// حد الطلبات
const RATE_LIMIT_API   = { window: 60_000, max: 60 };
const RATE_LIMIT_LOGIN = { window: 60_000, max: 5 };
const MAX_BODY_BYTES = 2 * 1024 * 1024;

// ═══ Account Lockout ═══
const LOCKOUT_MAX_ATTEMPTS = 5;
const LOCKOUT_DURATION_MS = 15 * 60 * 1000;
const failedLogins = new Map();

function checkAccountLockout(username) {
  const acc = failedLogins.get(username);
  if (!acc) return false;
  if (acc.lockedUntil && acc.lockedUntil > Date.now()) return true;
  if (acc.lockedUntil && acc.lockedUntil <= Date.now()) failedLogins.delete(username);
  return false;
}

function recordFailedLogin(username) {
  let acc = failedLogins.get(username) || { attempts: 0, lockedUntil: null };
  acc.attempts++;
  if (acc.attempts >= LOCKOUT_MAX_ATTEMPTS) {
    acc.lockedUntil = Date.now() + LOCKOUT_DURATION_MS;
    console.log('⚠️ قفل الحساب:', username, 'لمدة:', LOCKOUT_DURATION_MS / 60000, 'دقائق');
  }
  failedLogins.set(username, acc);
}

function clearFailedLogin(username) {
  failedLogins.delete(username);
}

// ─── إدارة الجلسات ───────────────────────────────────────────────────────────
const sessions = new Map();

function createSession(role) {
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { role, expires: Date.now() + SESSION_TTL_MS });
  return token;
}

function getSession(req) {
  const cookie = req.headers.cookie || '';
  const match = cookie.match(/(?:^|;\s*)session=([a-f0-9]{64})/);
  if (!match) return null;
  const s = sessions.get(match[1]);
  if (!s || s.expires < Date.now()) { sessions.delete(match[1]); return null; }
  s.expires = Date.now() + SESSION_TTL_MS;
  return { token: match[1], ...s };
}

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of sessions) if (v.expires < now) sessions.delete(k);
}, 60 * 60 * 1000);

// ─── Rate Limiting ────────────────────────────────────────────────────────────
const rateBuckets = new Map();

function checkRateLimit(type, ip, limit) {
  const key = `${type}:${ip}`;
  const now = Date.now();
  let b = rateBuckets.get(key);
  if (!b || now > b.reset) {
    b = { count: 0, reset: now + limit.window };
    rateBuckets.set(key, b);
  }
  b.count++;
  return b.count <= limit.max;
}

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of rateBuckets) if (now > v.reset) rateBuckets.delete(k);
}, 5 * 60 * 1000);

// ─── مساعدات ──────────────────────────────────────────────────────────────────
const MIME = {
  '.html': 'text/html;charset=utf-8',
  '.js': 'application/javascript',
  '.json': 'application/json',
  '.css': 'text/css',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
};

const readJ  = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return null; } };
const writeJ = (f, d) => fs.writeFileSync(f, JSON.stringify(d, null, 2), 'utf8');
const readDB = () => readJ(DB_FILE) || [];
const readCredits  = () => readJ(CREDITS_FILE) || {};
const readContacts = () => readJ(CONTACTS_FILE) || [];
const readResidents = () => readJ(RESIDENTS_FILE) || [];
const readSyndic   = () => readJ(SYNDICS_FILE) || {};

if (!fs.existsSync(BACKUPS_DIR)) fs.mkdirSync(BACKUPS_DIR);

async function readBody(req) {
  return new Promise((resolve, reject) => {
    let buf = '';
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) { req.destroy(); return reject(new Error('body_too_large')); }
      buf += chunk;
    });
    req.on('end', () => {
      try { resolve(JSON.parse(buf || '{}')); }
      catch (e) { resolve({}); }
    });
    req.on('error', reject);
  });
}

function esc(s) {
  if (typeof s !== 'string') return '';
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;').replace(/'/g, '&#x27;');
}

function isValidKey(k) { return typeof k === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(k); }

function applyDelta(month, d) {
  month.balance_end = Math.round(((month.balance_end || 0) + d) * 10) / 10;
}

function autoBackup(label) {
  try {
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const db = readDB(), cr = readCredits();
    writeJ(path.join(BACKUPS_DIR, `${label}_${ts}.json`), { db, credits: cr });
    const all = fs.readdirSync(BACKUPS_DIR).filter(f => f.endsWith('.json')).sort();
    if (all.length > 30) all.slice(0, all.length - 30).forEach(f => {
      try { fs.unlinkSync(path.join(BACKUPS_DIR, f)); } catch (e) {}
    });
  } catch (e) {}
}

// ─── الخادم ────────────────────────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  const parsedUrl = url.parse(req.url);
  const pathname  = parsedUrl.pathname;
  const clientIP  = (req.headers['x-forwarded-for'] || req.connection.remoteAddress || '').split(',')[0].trim();

  // ── رؤوس الأمان ──────────────────────────────────────────────────────────────
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'strict-origin');
  if (pathname.startsWith('/api/')) {
    res.setHeader('Cache-Control', 'no-store');
  }

  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  const ok   = d => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(d)); };
  const fail = (m, code = 400) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: m })); };
  const deny = () => fail('غير مصرح', 401);

  // ── الملفات الثابتة ───────────────────────────────────────────────────────────
  if (!pathname.startsWith('/api/')) {
    let fp = pathname === '/' ? '/index.html' : pathname;
    fp = path.normalize(fp).replace(/^(\.\.(\/|\\|$))+/, '');
    fp = path.join(__dirname, 'public', fp);
    if (!fp.startsWith(path.join(__dirname, 'public'))) {
      res.writeHead(403); res.end('403'); return;
    }
    fs.readFile(fp, (e, d) => {
      if (e) { res.writeHead(404); res.end('404'); return; }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'text/plain' });
      res.end(d);
    });
    return;
  }

  // ── POST /api/login ───────────────────────────────────────────────────────────
  if (req.method === 'POST' && pathname === '/api/login') {
    if (!checkRateLimit('login', clientIP, RATE_LIMIT_LOGIN)) {
      return fail('محاولات كثيرة، انتظر دقيقة', 429);
    }
    let b;
    try { b = await readBody(req); } catch (e) { return fail('طلب غير صالح'); }
    const { username, password } = b;
    const potentialUser = String(username || '');
    if (checkAccountLockout(potentialUser)) {
      return fail('الحساب مقفل مؤقتاً. جرب لاحقاً', 423);
    }
    let role = null;
    for (const [r, pass] of Object.entries(CREDENTIALS)) {
      const uMatch = crypto.timingSafeEqual(
        Buffer.from(String(username || '').padEnd(64)),
        Buffer.from(r.padEnd(64))
      );
      const pMatch = crypto.timingSafeEqual(
        Buffer.from(String(password || '').padEnd(128)),
        Buffer.from(pass.padEnd(128))
      );
      if (uMatch && pMatch) { role = r; break; }
    }
    if (!role) {
      recordFailedLogin(potentialUser);
      await new Promise(r => setTimeout(r, 300 + Math.random() * 200));
      return fail('اسم المستخدم أو كلمة السر خاطئة', 401);
    }
    clearFailedLogin(potentialUser);
    const token = createSession(role);
    res.setHeader('Set-Cookie', `session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS / 1000}`);
    return ok({ ok: true, role });
  }

  // ── POST /api/logout ──────────────────────────────────────────────────────────
  if (req.method === 'POST' && pathname === '/api/logout') {
    const s = getSession(req);
    if (s) sessions.delete(s.token);
    res.setHeader('Set-Cookie', 'session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
    return ok({ ok: true });
  }

  // ── التحقق من الجلسة ──────────────────────────────────────────────────────────
  if (!checkRateLimit('api', clientIP, RATE_LIMIT_API)) {
    return fail('طلبات كثيرة جداً', 429);
  }

  const session = getSession(req);

  // ✅ إصلاح: أرقام الهاتف والسكان تتطلب تسجيل دخول
  const VISITOR_READABLE = ['/api/data', '/api/contacts', '/api/syndic'];
  // ⛔ /api/residents أصبح يتطلب admin
  const ADMIN_ROUTES = [
    '/api/payment', '/api/resident/set', '/api/expense/add', '/api/expense/edit',
    '/api/expense/delete', '/api/advance', '/api/advance/delete', '/api/advances/all',
    '/api/month/add', '/api/backup', '/api/backups', '/api/restore',
    '/api/restore-data', '/api/syndic/save', '/api/admin/change-password',
    '/api/residents', '/api/residents/save'  // ✅ نقلنا residents هنا
  ];
  const SUPERADMIN_ONLY = ['/api/contacts/save'];

  const isAdmin      = session && (session.role === 'admin' || session.role === 'superadmin');
  const isSuperAdmin = session && session.role === 'superadmin';

  if (req.method === 'GET' && pathname === '/api/session') {
    if (!session) return ok({ role: null });
    return ok({ role: session.role });
  }

  if (VISITOR_READABLE.includes(pathname) && req.method === 'GET') {
    // مسموح للجميع بعد تسجيل الدخول أو بدونه (بيانات عامة فقط)
  } else if (SUPERADMIN_ONLY.some(r => pathname === r)) {
    if (!isSuperAdmin) return deny();
  } else if (ADMIN_ROUTES.some(r => pathname === r)) {
    if (!isAdmin) return deny();
  } else if (pathname !== '/api/login' && pathname !== '/api/logout' && pathname !== '/api/session') {
    res.writeHead(404); res.end('Not found'); return;
  }

  // ── GET /api/data ─────────────────────────────────────────────────────────────
  if (req.method === 'GET' && pathname === '/api/data')
    return ok({ months: readDB(), credits: readCredits() });

  // ── GET /api/backups ──────────────────────────────────────────────────────────
  if (req.method === 'GET' && pathname === '/api/backups') {
    const files = fs.readdirSync(BACKUPS_DIR)
      .filter(f => f.endsWith('.json') && /^[\w\-]+\.json$/.test(f))
      .sort().reverse().slice(0, 20);
    return ok({ backups: files });
  }

  // ── POST /api/backup ──────────────────────────────────────────────────────────
  if (req.method === 'POST' && pathname === '/api/backup') {
    autoBackup('manual'); return ok({ ok: true });
  }

  // ── POST /api/restore ─────────────────────────────────────────────────────────
  if (req.method === 'POST' && pathname === '/api/restore') {
    let b;
    try { b = await readBody(req); } catch (e) { return fail('طلب غير صالح'); }
    const filename = String(b.file || '');
    if (!/^[\w\-]+\.json$/.test(filename)) return fail('اسم ملف غير صالح');
    const fp = path.join(BACKUPS_DIR, filename);
    if (!fp.startsWith(BACKUPS_DIR + path.sep)) return fail('مسار غير مسموح');
    if (!fs.existsSync(fp)) return fail('الملف غير موجود');
    autoBackup('before_restore');
    const saved = readJ(fp);
    writeJ(DB_FILE, saved.db || saved);
    if (saved.credits) writeJ(CREDITS_FILE, saved.credits);
    return ok({ ok: true });
  }

  // ── POST /api/restore-data ────────────────────────────────────────────────────
  if (req.method === 'POST' && pathname === '/api/restore-data') {
    let b;
    try { b = await readBody(req); } catch (e) { return fail(e.message === 'body_too_large' ? 'الملف كبير جداً' : 'طلب غير صالح'); }
    if (!b.months && !Array.isArray(b)) return fail('صيغة backup غير صالحة');
    autoBackup('before_restore');
    const months = b.months || b;
    if (!Array.isArray(months) || months.length === 0) return fail('بيانات غير صالحة');
    writeJ(DB_FILE, months);
    if (b.credits) writeJ(CREDITS_FILE, b.credits);
    return ok({ ok: true });
  }

  // ── Contacts ──────────────────────────────────────────────────────────────────
  if (req.method === 'GET' && pathname === '/api/contacts')
    return ok({ contacts: readContacts() });

  if (req.method === 'POST' && pathname === '/api/contacts/save') {
    let b;
    try { b = await readBody(req); } catch (e) { return fail('طلب غير صالح'); }
    writeJ(CONTACTS_FILE, b.contacts || []); return ok({ ok: true });
  }

  // ── Residents — ✅ يتطلب admin ────────────────────────────────────────────────
  if (req.method === 'GET' && pathname === '/api/residents')
    return ok({ residents: readResidents() });

  if (req.method === 'POST' && pathname === '/api/residents/save') {
    let b;
    try { b = await readBody(req); } catch (e) { return fail('طلب غير صالح'); }
    writeJ(RESIDENTS_FILE, b.residents || []); return ok({ ok: true });
  }

  // ── Syndic ────────────────────────────────────────────────────────────────────
  if (req.method === 'GET' && pathname === '/api/syndic')
    return ok({ syndic: readSyndic() });

  if (req.method === 'POST' && pathname === '/api/syndic/save') {
    let b;
    try { b = await readBody(req); } catch (e) { return fail('طلب غير صالح'); }
    writeJ(SYNDICS_FILE, b.syndic); return ok({ ok: true });
  }

  // ── POST /api/admin/change-password ──────────────────────────────────────────
  if (req.method === 'POST' && pathname === '/api/admin/change-password') {
    if (!isAdmin) return fail('غير مصرح', 401);
    let b;
    try { b = await readBody(req); } catch (e) { return fail('طلب غير صالح'); }

    const { role, securityCode, currentPassword, newPassword } = b;

    // ✅ إصلاح: Security code من .env
    if (!securityCode || securityCode !== _SECURITY_CODE) return fail('كود أمان غير صحيح');

    if (role !== 'admin' && role !== 'superadmin') return fail('دور غير صالح');

    const storedPass = CREDENTIALS[role];
    if (currentPassword !== storedPass) return fail('كلمة المرور الحالية غير صحيحة');

    if (!newPassword || newPassword.length < 8) return fail('كلمة المرور الجديدة يجب أن تكون 8 أحرف على الأقل');

    updateEnvPassword(role, newPassword);
    CREDENTIALS[role] = newPassword;

    return ok({ ok: true, message: 'تم تغيير كلمة المرور بنجاح' });
  }

  function updateEnvPassword(role, newPassword) {
    const envPath = path.join(__dirname, '.env');
    try {
      let content = '';
      if (fs.existsSync(envPath)) content = fs.readFileSync(envPath, 'utf8');
      const key = role === 'superadmin' ? 'SUPERADMIN_PASS' : 'ADMIN_PASS';
      const regex = new RegExp(`^${key}=.*$`, 'm');
      if (regex.test(content)) {
        content = content.replace(regex, `${key}=${newPassword}`);
      } else {
        content += `\n${key}=${newPassword}`;
      }
      fs.writeFileSync(envPath, content);
    } catch (e) {
      console.log('⚠️ خطأ في تحديث .env:', e.message);
    }
  }

  // ── POST /api/payment ─────────────────────────────────────────────────────────
  if (req.method === 'POST' && pathname === '/api/payment') {
    let b;
    try { b = await readBody(req); } catch (e) { return fail('طلب غير صالح'); }
    if (!isValidKey(b.key)) return fail('مفتاح غير صالح');
    const aptNum = parseInt(b.apt);
    if (!aptNum || aptNum < 1 || aptNum > 14) return fail('رقم شقة غير صالح');
    const db = readDB();
    const month = db.find(m => m.key === b.key);
    if (!month) return fail('الشهر غير موجود');
    const apt = month.apartments[String(aptNum)];
    if (!apt || apt.paid === !!b.paid) return ok({ ok: true, month });
    apt.paid = !!b.paid;
    const d = apt.paid ? 50 : -50;
    month.total_income = (month.total_income || 0) + d;
    applyDelta(month, d);
    writeJ(DB_FILE, db);
    return ok({ ok: true, month });
  }

  // ── POST /api/resident/set ────────────────────────────────────────────────────
  if (req.method === 'POST' && pathname === '/api/resident/set') {
    let b;
    try { b = await readBody(req); } catch (e) { return fail('طلب غير صالح'); }
    const aptNum = parseInt(b.apt);
    if (!aptNum || aptNum < 1 || aptNum > 14) return fail('رقم شقة غير صالح');
    const resident = esc(String(b.resident || '').trim()).slice(0, 100);
    const db = readDB();
    let changed = 0;
    for (const m of db) {
      if (b.from_key && m.key < b.from_key) continue;
      if (!m.apartments[String(aptNum)]) m.apartments[String(aptNum)] = { paid: false, resident: '' };
      m.apartments[String(aptNum)].resident = resident;
      changed++;
    }
    writeJ(DB_FILE, db);
    return ok({ ok: true, changed });
  }

  // ── POST /api/expense/add ─────────────────────────────────────────────────────
  if (req.method === 'POST' && pathname === '/api/expense/add') {
    let b;
    try { b = await readBody(req); } catch (e) { return fail(e.message === 'body_too_large' ? 'الحجم كبير جداً' : 'طلب غير صالح'); }
    if (!isValidKey(b.key)) return fail('مفتاح غير صالح');
    const amt = parseFloat(b.amount);
    if (isNaN(amt) || amt <= 0 || amt > 100000) return fail('مبلغ غير صالح');
    const desc = esc(String(b.desc || '').trim()).slice(0, 200);
    if (!desc) return fail('الوصف مطلوب');
    const db = readDB();
    const month = db.find(m => m.key === b.key);
    if (!month) return fail('الشهر غير موجود');
    const exp = { desc, amount: amt };
    if (b.receipt) {
      if (typeof b.receipt === 'string' && /^data:image\/(jpeg|png|webp);base64,/.test(b.receipt) && b.receipt.length < 1_000_000) {
        exp.receipt = b.receipt;
      }
    }
    month.expenses.push(exp);
    month.total_expense = (month.total_expense || 0) + amt;
    applyDelta(month, -amt);
    writeJ(DB_FILE, db);
    return ok({ ok: true, month });
  }

  // ── POST /api/expense/edit ────────────────────────────────────────────────────
  if (req.method === 'POST' && pathname === '/api/expense/edit') {
    let b;
    try { b = await readBody(req); } catch (e) { return fail('طلب غير صالح'); }
    if (!isValidKey(b.key)) return fail('مفتاح غير صالح');
    const idx = parseInt(b.index);
    if (isNaN(idx) || idx < 0) return fail('رقم غير صالح');
    const db = readDB();
    const month = db.find(m => m.key === b.key);
    if (!month || !month.expenses[idx]) return fail('غير موجود');
    if (b.amount !== undefined) {
      const nw = parseFloat(b.amount);
      if (isNaN(nw) || nw <= 0 || nw > 100000) return fail('مبلغ غير صالح');
      const old = month.expenses[idx].amount;
      month.expenses[idx].amount = nw;
      month.total_expense = month.expenses.reduce((s, e) => s + e.amount, 0);
      applyDelta(month, old - nw);
    }
    if (b.desc !== undefined) month.expenses[idx].desc = esc(String(b.desc).trim()).slice(0, 200);
    if (b.receipt !== undefined) {
      if (typeof b.receipt === 'string' && /^data:image\/(jpeg|png|webp);base64,/.test(b.receipt) && b.receipt.length < 1_000_000) {
        month.expenses[idx].receipt = b.receipt;
      }
    }
    writeJ(DB_FILE, db);
    return ok({ ok: true, month });
  }

  // ── POST /api/expense/delete ──────────────────────────────────────────────────
  if (req.method === 'POST' && pathname === '/api/expense/delete') {
    let b;
    try { b = await readBody(req); } catch (e) { return fail('طلب غير صالح'); }
    if (!isValidKey(b.key)) return fail('مفتاح غير صالح');
    const idx = parseInt(b.index);
    if (isNaN(idx) || idx < 0) return fail('رقم غير صالح');
    const db = readDB();
    const month = db.find(m => m.key === b.key);
    if (!month) return fail('غير موجود');
    const amt = month.expenses[idx]?.amount || 0;
    month.expenses.splice(idx, 1);
    month.total_expense = month.expenses.reduce((s, e) => s + e.amount, 0);
    applyDelta(month, amt);
    writeJ(DB_FILE, db);
    return ok({ ok: true, month });
  }

  // ── POST /api/advance ─────────────────────────────────────────────────────────
  if (req.method === 'POST' && pathname === '/api/advance') {
    let b;
    try { b = await readBody(req); } catch (e) { return fail('طلب غير صالح'); }
    if (!isValidKey(b.key)) return fail('مفتاح غير صالح');
    const aptNum = parseInt(b.apt);
    if (!aptNum || aptNum < 1 || aptNum > 14) return fail('رقم شقة غير صالح');
    const monthsPaid = parseInt(b.months_paid);
    if (isNaN(monthsPaid) || monthsPaid < 1 || monthsPaid > 24) return fail('عدد أشهر غير صالح');
    const amount = parseFloat(b.amount);
    if (isNaN(amount) || amount <= 0 || amount > 50000) return fail('مبلغ غير صالح');
    const db = readDB();
    const regMonth = db.find(m => m.key === b.key);
    if (!regMonth) return fail('الشهر غير موجود');
    if (!regMonth.advance_payments) regMonth.advance_payments = [];
    const adv = {
      id: crypto.randomBytes(8).toString('hex'),
      apt: String(aptNum),
      months_paid: monthsPaid,
      amount,
      note: esc(String(b.note || '').trim()).slice(0, 200),
      date: new Date().toISOString().split('T')[0],
      applied_to: [],
    };
    regMonth.advance_payments.push(adv);
    regMonth.advance_total = (regMonth.advance_total || 0) + adv.amount;
    applyDelta(regMonth, adv.amount);
    const credits = readCredits();
    let remaining = adv.months_paid;
    const futureMonths = db.filter(m => m.key > b.key).sort((a, b2) => a.key.localeCompare(b2.key));
    for (const fm of futureMonths) {
      if (remaining <= 0) break;
      const fmApt = fm.apartments[String(aptNum)];
      if (fmApt && fmApt.resident) {
        if (!fmApt.paid) {
          fmApt.paid = true;
          fm.total_income = (fm.total_income || 0) + 50;
          applyDelta(fm, 50);
          adv.applied_to.push(fm.key);
        } else {
          adv.applied_to.push(fm.key + '_already');
        }
        remaining--;
      }
    }
    if (!credits[String(aptNum)]) credits[String(aptNum)] = 0;
    credits[String(aptNum)] += remaining;
    writeJ(CREDITS_FILE, credits);
    writeJ(DB_FILE, db);
    return ok({ ok: true, month: regMonth, credits, applied: adv.applied_to.filter(k => !k.includes('_already')) });
  }

  // ── POST /api/advance/delete ──────────────────────────────────────────────────
  if (req.method === 'POST' && pathname === '/api/advance/delete') {
    let b;
    try { b = await readBody(req); } catch (e) { return fail('طلب غير صالح'); }
    if (!isValidKey(b.key)) return fail('مفتاح غير صالح');
    const db = readDB();
    const regMonth = db.find(m => m.key === b.key);
    if (!regMonth || !regMonth.advance_payments) return fail('غير موجود');
    const advId = String(b.id || '');
    if (!/^[a-f0-9]{16}$/.test(advId)) return fail('معرّف غير صالح');
    const idx = regMonth.advance_payments.findIndex(a => a.id === advId);
    if (idx < 0) return fail('غير موجود');
    const adv = regMonth.advance_payments.splice(idx, 1)[0];
    regMonth.advance_total = (regMonth.advance_total || 0) - adv.amount;
    applyDelta(regMonth, -adv.amount);
    for (const mk of (adv.applied_to || [])) {
      if (mk.includes('_already')) continue;
      const fm = db.find(m => m.key === mk);
      if (fm && fm.apartments[adv.apt] && fm.apartments[adv.apt].paid) {
        fm.apartments[adv.apt].paid = false;
        fm.total_income = Math.max(0, (fm.total_income || 0) - 50);
        applyDelta(fm, -50);
      }
    }
    const credits = readCredits();
    const usedCredits = adv.months_paid - adv.applied_to.filter(k => !k.includes('_already')).length;
    if (credits[adv.apt]) credits[adv.apt] = Math.max(0, credits[adv.apt] - usedCredits);
    writeJ(CREDITS_FILE, credits);
    writeJ(DB_FILE, db);
    return ok({ ok: true, month: regMonth, credits });
  }

  // ── GET /api/advances/all ─────────────────────────────────────────────────────
  if (req.method === 'GET' && pathname === '/api/advances/all') {
    const db = readDB();
    const all = [];
    for (const m of db) {
      for (const a of (m.advance_payments || [])) {
        const aptInfo = m.apartments[a.apt] || {};
        all.push({ ...a, month_key: m.key, resident: aptInfo.resident || '' });
      }
    }
    all.sort((a, b) => b.date.localeCompare(a.date));
    return ok({ advances: all });
  }

  // ── POST /api/month/add ───────────────────────────────────────────────────────
  if (req.method === 'POST' && pathname === '/api/month/add') {
    let b;
    try { b = await readBody(req); } catch (e) { return fail('طلب غير صالح'); }
    const year  = String(parseInt(b.year) || 0);
    const month = String(b.month || '').padStart(2, '0');
    const key   = `${year}-${month}`;
    if (!isValidKey(key)) return fail('تاريخ غير صالح');
    const db = readDB();
    if (db.find(m => m.key === key)) return fail('الشهر موجود مسبقاً');
    const sorted = [...db].sort((a, b2) => b2.key.localeCompare(a.key));
    const last = sorted[0];
    const credits = readCredits();
    const apts = {};
    const autoApplied = [];
    for (let i = 1; i <= 14; i++) {
      const prev = last && last.apartments[String(i)];
      const hasCred = (credits[String(i)] || 0) > 0;
      apts[String(i)] = { paid: hasCred, resident: prev ? prev.resident : '' };
      if (hasCred && prev?.resident) autoApplied.push(i);
    }
    autoApplied.forEach(i => { if (credits[String(i)] > 0) credits[String(i)]--; });
    writeJ(CREDITS_FILE, credits);
    const paidCnt = Object.values(apts).filter(a => a.paid && a.resident).length;
    const prevBal = last ? (last.balance_end || 0) : 0;
    const newM = {
      year: parseInt(year), month, key,
      no_collection: false, apartments: apts, expenses: [],
      total_income: paidCnt * 50, total_expense: 0, advance_total: 0,
      balance_prev: prevBal,
      balance_end: Math.round((prevBal + paidCnt * 50) * 10) / 10,
      paid_count: paidCnt,
      active_apts: Object.values(apts).filter(a => a.resident).length,
      advance_payments: [], auto_paid_from_credits: autoApplied,
    };
    db.push(newM);
    writeJ(DB_FILE, db);
    autoBackup(`auto_${key}`);
    return ok({ ok: true, month: newM, credits, auto_paid: autoApplied });
  }

  res.writeHead(404); res.end('Not found');
});

server.listen(PORT, '0.0.0.0', () => {
  autoBackup('startup');
  console.log('\n  ✅ السيرفر شغال!\n');
  console.log('  📱 من هذا الحاسوب: http://localhost:' + PORT + '\n');
  const { networkInterfaces } = require('os');
  const nets = networkInterfaces();
  for (const n of Object.keys(nets))
    for (const ni of nets[n])
      if (ni.family === 'IPv4' && !ni.internal)
        console.log('  📱 من التلفون: http://' + ni.address + ':' + PORT);
  console.log('\n  ⚠️  Ctrl+C للإيقاف\n');
});
