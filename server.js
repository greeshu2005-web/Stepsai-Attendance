'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const db = require('./db');

// ---------------------------------------------------------------- config
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const TZ = process.env.APP_TIMEZONE || 'Asia/Kolkata'; // decides what "today" means
const PUBLIC_URL = (process.env.PUBLIC_URL || 'https://stepsai-attendance.onrender.com').replace(/\/+$/, '');
const ALLOW_REGISTRATION = process.env.ALLOW_REGISTRATION !== 'false';
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const PAST_LIMIT_DAYS = 31; // employees can edit this far back
const FUTURE_LIMIT_DAYS = 120; // ...and plan this far ahead
const PUBLIC_DIR = path.join(__dirname, 'public');
const STATUSES = new Set(['present', 'wfh', 'leave']);

// --------------------------------------------------------------- helpers
class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const dayFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
const todayStr = () => dayFormat.format(new Date()); // YYYY-MM-DD

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isDate(s) {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function addDays(s, n) {
  const d = new Date(`${s}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function monthRange(m) {
  if (typeof m !== 'string' || !MONTH_RE.test(m)) {
    throw new HttpError(400, 'Invalid month (use YYYY-MM)');
  }
  return [`${m}-01`, `${m}-31`]; // ISO dates compare correctly as strings
}

function cleanLine(v, max) {
  if (typeof v !== 'string') return '';
  return v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 64);
  return `${salt.toString('hex')}:${hash.toString('hex')}`;
}

function verifyPassword(pw, stored) {
  const [saltHex, hashHex] = stored.split(':');
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(pw, Buffer.from(saltHex, 'hex'), expected.length);
  return crypto.timingSafeEqual(actual, expected);
}
const DUMMY_HASH = hashPassword('not-a-real-password'); // equalises timing for unknown emails

const sha256 = (t) => crypto.createHash('sha256').update(t).digest('hex');

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function reply(body, status = 200, headers = {}) {
  return { __reply: true, status, body, headers };
}

function send(res, result) {
  const r = result && result.__reply ? result : { status: 200, body: result, headers: {} };
  let payload;
  let type;
  if (typeof r.body === 'string') {
    payload = r.body;
    type = 'text/plain; charset=utf-8';
  } else {
    payload = JSON.stringify(r.body ?? {});
    type = 'application/json; charset=utf-8';
  }
  res.writeHead(r.status, {
    'Content-Type': type,
    'Content-Length': Buffer.byteLength(payload),
    ...r.headers,
  });
  res.end(payload);
}

function readJson(req) {
  const LIMIT = 10_000;
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooBig = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > LIMIT) {
        tooBig = true;
        chunks.length = 0;
        return;
      }
      if (!tooBig) chunks.push(c);
    });
    req.on('end', () => {
      if (tooBig) return reject(new HttpError(413, 'Request body too large'));
      if (!chunks.length) return resolve({});
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error('shape');
        resolve(v);
      } catch {
        reject(new HttpError(400, 'Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

// ---------------------------------------------------------- SQL statements
const T = 'attendance_portal';
const q = {
  userCount: db.prepare(`SELECT COUNT(*)::int AS n FROM ${T}.users`),
  adminCount: db.prepare(`SELECT COUNT(*)::int AS n FROM ${T}.users WHERE role = 'admin'`),
  userByEmail: db.prepare(`SELECT * FROM ${T}.users WHERE email = ?`),
  userById: db.prepare(`SELECT id, name, email, role FROM ${T}.users WHERE id = ?`),
  insertUser: db.prepare(
    `INSERT INTO ${T}.users (name, email, password_hash, role) VALUES (?, ?, ?, ?) RETURNING id`
  ),
  setRole: db.prepare(`UPDATE ${T}.users SET role = ? WHERE id = ?`),
  allUsers: db.prepare(
    `SELECT id, name, email, role, created_at FROM ${T}.users ORDER BY lower(name)`
  ),

  insertSession: db.prepare(`INSERT INTO ${T}.sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)`),
  deleteSession: db.prepare(`DELETE FROM ${T}.sessions WHERE token_hash = ?`),
  purgeSessions: db.prepare(`DELETE FROM ${T}.sessions WHERE expires_at <= ?`),
  sessionUser: db.prepare(
    `SELECT u.id, u.name, u.email, u.role
       FROM ${T}.sessions s JOIN ${T}.users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > ?`
  ),

  myMonth: db.prepare(
    `SELECT date, status, note FROM ${T}.attendance WHERE user_id = ? AND date BETWEEN ? AND ? ORDER BY date`
  ),
  upsert: db.prepare(
    `INSERT INTO ${T}.attendance (user_id, date, status, note) VALUES (?, ?, ?, ?)
     ON CONFLICT (user_id, date) DO UPDATE
       SET status = excluded.status, note = excluded.note,
           updated_at = to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS')`
  ),
  getOne: db.prepare(`SELECT date, status, note FROM ${T}.attendance WHERE user_id = ? AND date = ?`),
  remove: db.prepare(`DELETE FROM ${T}.attendance WHERE user_id = ? AND date = ?`),

  adminDay: db.prepare(
    `SELECT u.id, u.name, u.email, a.status, a.note
       FROM ${T}.users u LEFT JOIN ${T}.attendance a ON a.user_id = u.id AND a.date = ?
      ORDER BY lower(u.name)`
  ),
  adminMonth: db.prepare(
    `SELECT u.id, u.name, u.email,
            COUNT(*) FILTER (WHERE a.status = 'present')::int AS present,
            COUNT(*) FILTER (WHERE a.status = 'wfh')::int     AS wfh,
            COUNT(*) FILTER (WHERE a.status = 'leave')::int   AS leave_days
       FROM ${T}.users u
       LEFT JOIN ${T}.attendance a ON a.user_id = u.id AND a.date BETWEEN ? AND ?
      GROUP BY u.id
      ORDER BY lower(u.name)`
  ),
  adminExport: db.prepare(
    `SELECT u.name, u.email, a.date, a.status, a.note
       FROM ${T}.attendance a JOIN ${T}.users u ON u.id = a.user_id
      WHERE a.date BETWEEN ? AND ?
      ORDER BY a.date, lower(u.name)`
  ),
};

// ---------------------------------------------------------------- sessions
const secureCookie = (req) =>
  process.env.COOKIE_SECURE === 'true' || req.headers['x-forwarded-proto'] === 'https';

function cookieHeader(req, value, maxAgeSec) {
  return `sid=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}${
    secureCookie(req) ? '; Secure' : ''
  }`;
}

async function startSession(req, res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  await q.insertSession.run(sha256(token), userId, Date.now() + SESSION_MS);
  res.setHeader('Set-Cookie', cookieHeader(req, token, SESSION_MS / 1000));
}

async function sessionUser(req) {
  const token = parseCookies(req).sid;
  if (!token) return null;
  return (await q.sessionUser.get(sha256(token), Date.now())) || null;
}

// ------------------------------------------------------------ rate limiting
const failures = new Map(); // key -> { count, resetAt }
const MAX_FAILURES = 10;
const WINDOW_MS = 15 * 60 * 1000;

function checkRate(key) {
  const e = failures.get(key);
  if (e && e.resetAt > Date.now() && e.count >= MAX_FAILURES) {
    throw new HttpError(429, 'Too many failed attempts. Please wait a few minutes and try again.');
  }
}
function noteFailure(key) {
  const now = Date.now();
  const e = failures.get(key);
  if (!e || e.resetAt <= now) failures.set(key, { count: 1, resetAt: now + WINDOW_MS });
  else e.count += 1;
}

// ---------------------------------------------------------- attendance rules
function parseMark(body) {
  const date = body.date;
  const status = body.status;
  if (!isDate(date)) throw new HttpError(400, 'Invalid date');
  if (!STATUSES.has(status)) throw new HttpError(400, 'Status must be present, wfh or leave');
  return { date, status, note: cleanLine(body.note, 200) };
}

function assertEmployeeCanEdit(date, status) {
  const today = todayStr();
  if (date < addDays(today, -PAST_LIMIT_DAYS)) {
    throw new HttpError(
      400,
      `You can only change records from the last ${PAST_LIMIT_DAYS} days. Ask an admin to correct older entries.`
    );
  }
  if (date > addDays(today, FUTURE_LIMIT_DAYS)) {
    throw new HttpError(400, `You can only plan up to ${FUTURE_LIMIT_DAYS} days ahead.`);
  }
  if (status === 'present' && date > today) {
    throw new HttpError(400, "You can't mark yourself present for a future date.");
  }
}

function csvCell(v) {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // neutralise spreadsheet formula injection
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// ------------------------------------------------------------------ routes
const routes = [];
function route(method, pattern, auth, handler) {
  const keys = [];
  const re = new RegExp(
    `^${pattern.replace(/:(\w+)/g, (_, k) => {
      keys.push(k);
      return '([^/]+)';
    })}$`
  );
  routes.push({ method, re, keys, auth, handler });
}

const publicUser = (u) => ({ id: u.id, name: u.name, email: u.email, role: u.role });

// --- public
route('GET', '/api/config', 'none', async () => ({
  allowRegistration: ALLOW_REGISTRATION || (await q.userCount.get()).n === 0,
  firstUser: (await q.userCount.get()).n === 0,
  timezone: TZ,
  publicUrl: PUBLIC_URL,
}));

route('POST', '/api/register', 'none', async ({ req, res, body }) => {
  const count = (await q.userCount.get()).n;
  if (count > 0 && !ALLOW_REGISTRATION) {
    throw new HttpError(403, 'Registration is closed. Ask an admin for access.');
  }
  const name = cleanLine(body.name, 80);
  const email = cleanLine(body.email, 254).toLowerCase();
  const password = typeof body.password === 'string' ? body.password : '';
  if (!name) throw new HttpError(400, 'Please enter your name');
  if (!EMAIL_RE.test(email)) throw new HttpError(400, 'Please enter a valid email address');
  if (password.length < 8 || password.length > 200) {
    throw new HttpError(400, 'Password must be 8–200 characters');
  }
  const role = count === 0 ? 'admin' : 'employee'; // the first account becomes the admin
  let id;
  try {
    id = (await q.insertUser.run(name, email, hashPassword(password), role)).rows[0].id;
  } catch (e) {
    if (e.code === '23505' || /unique/i.test(e.message)) throw new HttpError(409, 'An account with that email already exists');
    throw e;
  }
  await startSession(req, res, id);
  return reply({ user: { id, name, email, role } }, 201);
});

route('POST', '/api/login', 'none', async ({ req, res, body }) => {
  const email = cleanLine(body.email, 254).toLowerCase();
  const password = typeof body.password === 'string' ? body.password : '';
  const key = `${req.socket.remoteAddress}|${email}`;
  checkRate(key);
  const row = await q.userByEmail.get(email);
  const passwordOk =
    password.length > 0 &&
    password.length <= 200 &&
    verifyPassword(password, row ? row.password_hash : DUMMY_HASH);
  if (!row || !passwordOk) {
    noteFailure(key);
    throw new HttpError(401, 'Incorrect email or password');
  }
  failures.delete(key);
  await startSession(req, res, row.id);
  return { user: publicUser(row) };
});

route('POST', '/api/logout', 'none', async ({ req, res }) => {
  const token = parseCookies(req).sid;
  if (token) await q.deleteSession.run(sha256(token));
  res.setHeader('Set-Cookie', cookieHeader(req, '', 0));
  return { ok: true };
});

// --- signed-in users
route('GET', '/api/me', 'user', async ({ user }) => ({
  user: publicUser(user),
  today: todayStr(),
  timezone: TZ,
}));

route('GET', '/api/attendance', 'user', async ({ user, query }) => {
  const [from, to] = monthRange(query.get('month'));
  return { records: await q.myMonth.all(user.id, from, to) };
});

route('PUT', '/api/attendance', 'user', async ({ user, body }) => {
  const { date, status, note } = parseMark(body);
  assertEmployeeCanEdit(date, status);
  await q.upsert.run(user.id, date, status, note);
  return { record: await q.getOne.get(user.id, date) };
});

route('DELETE', '/api/attendance/:date', 'user', async ({ user, params }) => {
  if (!isDate(params.date)) throw new HttpError(400, 'Invalid date');
  assertEmployeeCanEdit(params.date, 'leave');
  await q.remove.run(user.id, params.date);
  return { ok: true };
});

// --- admin
route('GET', '/api/admin/day', 'admin', async ({ query }) => {
  const date = query.get('date');
  if (!isDate(date)) throw new HttpError(400, 'Invalid date');
  return { date, rows: await q.adminDay.all(date) };
});

route('GET', '/api/admin/month', 'admin', async ({ query }) => {
  const month = query.get('month');
  const [from, to] = monthRange(month);
  return { month, rows: await q.adminMonth.all(from, to) };
});

route('GET', '/api/admin/export', 'admin', async ({ query }) => {
  const month = query.get('month');
  const [from, to] = monthRange(month);
  const lines = ['Name,Email,Date,Status,Note'];
  for (const r of await q.adminExport.all(from, to)) {
    lines.push([r.name, r.email, r.date, r.status, r.note].map(csvCell).join(','));
  }
  return reply(lines.join('\r\n') + '\r\n', 200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="attendance-${month}.csv"`,
  });
});

route('PUT', '/api/admin/attendance', 'admin', async ({ body }) => {
  const userId = Number(body.user_id);
  if (!Number.isInteger(userId) || !await q.userById.get(userId)) throw new HttpError(404, 'User not found');
  const { date, status, note } = parseMark(body);
  await q.upsert.run(userId, date, status, note);
  return { record: await q.getOne.get(userId, date) };
});

route('DELETE', '/api/admin/attendance/:userId/:date', 'admin', async ({ params }) => {
  const userId = Number(params.userId);
  if (!Number.isInteger(userId)) throw new HttpError(400, 'Invalid user');
  if (!isDate(params.date)) throw new HttpError(400, 'Invalid date');
  await q.remove.run(userId, params.date);
  return { ok: true };
});

route('GET', '/api/admin/users', 'admin', async () => ({ users: await q.allUsers.all() }));

route('POST', '/api/admin/users/:id/role', 'admin', async ({ params, body }) => {
  const id = Number(params.id);
  const role = body.role;
  if (!Number.isInteger(id)) throw new HttpError(400, 'Invalid user');
  if (role !== 'admin' && role !== 'employee') throw new HttpError(400, 'Role must be admin or employee');
  const target = await q.userById.get(id);
  if (!target) throw new HttpError(404, 'User not found');
  if (target.role === 'admin' && role !== 'admin' && (await q.adminCount.get()).n <= 1) {
    throw new HttpError(400, 'There must be at least one admin');
  }
  await q.setRole.run(role, id);
  return { ok: true };
});

// ----------------------------------------------------------- request flow
async function handleApi(req, res, url) {
  res.setHeader('Cache-Control', 'no-store');
  const method = req.method === 'HEAD' ? 'GET' : req.method;

  let matched = null;
  let pathKnown = false;
  const params = {};
  for (const r of routes) {
    const m = r.re.exec(url.pathname);
    if (!m) continue;
    pathKnown = true;
    if (r.method !== method) continue;
    matched = r;
    r.keys.forEach((k, i) => {
      params[k] = decodeURIComponent(m[i + 1]);
    });
    break;
  }
  if (!matched) throw new HttpError(pathKnown ? 405 : 404, pathKnown ? 'Method not allowed' : 'Not found');

  if (method !== 'GET') {
    // CSRF defence in depth (cookie is also SameSite=Lax): same-origin only, JSON only.
    const origin = req.headers.origin;
    if (origin) {
      let host = null;
      try {
        host = new URL(origin).host;
      } catch {
        /* ignore */
      }
      if (host !== req.headers.host) throw new HttpError(403, 'Cross-origin request blocked');
    }
    if (method !== 'DELETE' && !(req.headers['content-type'] || '').startsWith('application/json')) {
      throw new HttpError(415, 'Content-Type must be application/json');
    }
  }

  const user = await sessionUser(req);
  if (matched.auth !== 'none' && !user) throw new HttpError(401, 'Please sign in');
  if (matched.auth === 'admin' && user.role !== 'admin') throw new HttpError(403, 'Admins only');

  const body = method === 'GET' || method === 'DELETE' ? {} : await readJson(req);
  const result = await matched.handler({ req, res, user, params, query: url.searchParams, body });
  send(res, result);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return send(res, reply('Method not allowed', 405));
  }
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    return send(res, reply('Bad request', 400));
  }
  if (rel.includes('\0')) return send(res, reply('Bad request', 400));
  if (rel === '/') rel = '/index.html';
  const file = path.join(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, reply('Not found', 404));
  fs.readFile(file, (err, data) => {
    if (err) return send(res, reply('Not found', 404));
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': 'no-cache',
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  });
}

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
  );
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) await handleApi(req, res, url);
    else serveStatic(req, res, url.pathname);
  } catch (err) {
    if (err instanceof HttpError) return send(res, reply({ error: err.message }, err.status));
    if (err instanceof URIError) return send(res, reply({ error: 'Bad request' }, 400));
    console.error(err);
    send(res, reply({ error: 'Something went wrong on the server' }, 500));
  }
});

setInterval(() => q.purgeSessions.run(Date.now()).catch((e) => console.error(e)), 60 * 60 * 1000).unref();

server.listen(PORT, HOST, async () => {
  console.log(`Attendance portal running locally at http://localhost:${PORT}`);
  console.log(`Public URL: ${PUBLIC_URL}  (timezone: ${TZ})`);
  if ((await q.userCount.get()).n === 0) {
    console.log('No users yet: the first account you register becomes the admin.');
  }
});

function shutdown() {
  server.close(() => {
    db.close().finally(() => process.exit(0));
    return;
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
