'use strict';

/**
 * DeepFalcon — Secure Location Intelligence
 * Node/Express server: static client on /, Admin HQ on /admin, JSON API on /api.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const ADMIN_ACCESS_CODE = process.env.ADMIN_ACCESS_CODE || '2007';
const ADMIN_SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const LIVE_WINDOW_MS = 2 * 60 * 1000;
const MAX_SESSIONS = 500;
const MAX_EVENTS = 400;

fs.mkdirSync(DATA_DIR, { recursive: true });

function loadSecret() {
  const file = path.join(DATA_DIR, '.session-secret');
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing.length >= 32) return existing;
  } catch (err) { /* first run */ }
  const secret = crypto.randomBytes(32).toString('hex');
  try { fs.writeFileSync(file, secret, { mode: 0o600 }); } catch (err) { /* ephemeral */ }
  return secret;
}
const SECRET = process.env.SESSION_SECRET || loadSecret();

/* ------------------------------------------------------------------ store */

const STORE_FILE = path.join(DATA_DIR, 'store.json');

function emptyStore() {
  return { sessions: [], events: [] };
}

function loadStore() {
  try {
    const raw = fs.readFileSync(STORE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.sessions) && Array.isArray(parsed.events)) {
      return parsed;
    }
  } catch (err) { /* fresh store */ }
  return emptyStore();
}

const db = loadStore();

function saveStore() {
  try {
    const tmp = STORE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, STORE_FILE);
  } catch (err) { /* keep serving from memory */ }
}

function addEvent(type, text, sessionId) {
  db.events.push({
    id: crypto.randomBytes(4).toString('hex'),
    at: Date.now(),
    type,
    text,
    sessionId: sessionId || null,
  });
  if (db.events.length > MAX_EVENTS) db.events.splice(0, db.events.length - MAX_EVENTS);
}

/* --------------------------------------------------------------- helpers */

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function clientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

const buckets = new Map();
function rateLimited(key, limit, windowMs) {
  const now = Date.now();
  let bucket = buckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + windowMs };
    buckets.set(key, bucket);
  }
  bucket.count += 1;
  return bucket.count > limit;
}
const cleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of buckets) {
    if (bucket.resetAt <= now) buckets.delete(key);
  }
}, 60 * 1000);
if (cleanupTimer.unref) cleanupTimer.unref();

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function signAdminToken(exp) {
  const sig = crypto.createHmac('sha256', SECRET).update('admin.' + exp).digest('base64url');
  return exp + '.' + sig;
}

function isAdmin(req) {
  const raw = parseCookies(req).df_admin;
  if (!raw) return false;
  const idx = raw.indexOf('.');
  if (idx < 1) return false;
  const exp = Number(raw.slice(0, idx));
  const sig = raw.slice(idx + 1);
  if (!Number.isFinite(exp) || exp < Date.now()) return false;
  const expected = crypto.createHmac('sha256', SECRET).update('admin.' + exp).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function setAdminCookie(req, res) {
  const exp = Date.now() + ADMIN_SESSION_TTL_MS;
  const token = signAdminToken(exp);
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  res.setHeader(
    'Set-Cookie',
    'df_admin=' + token + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' +
      Math.floor(ADMIN_SESSION_TTL_MS / 1000) + (secure ? '; Secure' : '')
  );
}

function clearAdminCookie(req, res) {
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  res.setHeader('Set-Cookie', 'df_admin=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0' + (secure ? '; Secure' : ''));
}

function parseLocation(loc) {
  if (!loc || typeof loc !== 'object') return null;
  const lat = Number(loc.lat);
  const lng = Number(loc.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  let accuracy = Number(loc.accuracy);
  if (!Number.isFinite(accuracy) || accuracy < 0) accuracy = 0;
  accuracy = Math.min(Math.round(accuracy), 250000);
  return { lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6, accuracy };
}

function cleanLabel(value) {
  const text = String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 48);
  return text || 'Anonymous device';
}

function publicSession(session) {
  return {
    id: session.id,
    label: session.label,
    scopes: session.scopes,
    location: session.location,
    source: session.source,
    createdAt: session.createdAt,
    lastSeenAt: session.lastSeenAt,
    status: session.status,
    endedAt: session.endedAt,
  };
}

function findSessionByToken(token) {
  if (typeof token !== 'string' || token.length < 10 || token.length > 200) return null;
  const digest = hashToken(token);
  return db.sessions.find((s) => s.tokenHash === digest) || null;
}

function csvEscape(value) {
  const text = String(value == null ? '' : value);
  return /[",\n\r]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
}

/* ------------------------------------------------------------------- app */

const app = express();
app.disable('x-powered-by');

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'geolocation=(self), camera=(), microphone=()');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
      "font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; " +
      "base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
  );
  next();
});

app.use(express.json({ limit: '16kb' }));

/* ------------------------------------------------------------------- API */

app.get('/api/healthz', (req, res) => {
  res.json({ ok: true, service: 'deepfalcon' });
});

app.post('/api/grant', (req, res) => {
  const ip = clientIp(req);
  if (rateLimited('grant:' + ip, 30, 60 * 1000)) {
    return res.status(429).json({ error: 'Too many location grants. Try again shortly.' });
  }
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const location = parseLocation(body.location);
  if (!location) {
    return res.status(400).json({ error: 'A valid location (lat/lng) is required.' });
  }
  const inputScopes = body.scopes && typeof body.scopes === 'object' ? body.scopes : {};
  const scopes = {
    precise: true,
    live: !!inputScopes.live,
    device: !!inputScopes.device,
  };
  const source = ['gps', 'manual', 'network'].includes(body.source) ? body.source : 'gps';

  const token = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  const session = {
    id: 'DF-' + crypto.randomBytes(3).toString('hex').toUpperCase(),
    tokenHash: hashToken(token),
    label: cleanLabel(body.label),
    scopes,
    location,
    source,
    createdAt: now,
    lastSeenAt: now,
    status: 'active',
    endedAt: null,
    ip,
    ua: String(req.headers['user-agent'] || '').slice(0, 200),
  };
  db.sessions.push(session);
  if (db.sessions.length > MAX_SESSIONS) db.sessions.splice(0, db.sessions.length - MAX_SESSIONS);
  addEvent('consent', session.label + ' granted secure location consent (' + session.id + ')', session.id);
  addEvent('location', session.label + ' shared location — ' +
    location.lat.toFixed(4) + ', ' + location.lng.toFixed(4), session.id);
  saveStore();

  res.json({ ok: true, token, session: publicSession(session) });
});

app.post('/api/location/heartbeat', (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const ip = clientIp(req);
  if (rateLimited('heartbeat:' + ip, 240, 60 * 1000)) {
    return res.status(429).json({ error: 'Too many heartbeats.' });
  }
  const session = findSessionByToken(body.token);
  if (!session) return res.status(404).json({ error: 'Session not found.' });
  if (session.status !== 'active') {
    return res.status(409).json({ error: 'Session is no longer active.' });
  }
  const location = parseLocation(body.location);
  if (!location) return res.status(400).json({ error: 'A valid location (lat/lng) is required.' });

  const prev = session.location;
  session.location = location;
  session.lastSeenAt = Date.now();

  const moved = !prev ||
    Math.abs(prev.lat - location.lat) > 0.01 ||
    Math.abs(prev.lng - location.lng) > 0.01;
  if (moved) {
    addEvent('location', session.label + ' moved to ' +
      location.lat.toFixed(4) + ', ' + location.lng.toFixed(4), session.id);
  }
  saveStore();
  res.json({ ok: true, session: publicSession(session) });
});

app.get('/api/session', (req, res) => {
  const session = findSessionByToken(req.query.token);
  if (!session) return res.status(404).json({ error: 'Session not found.' });
  res.json({ ok: true, session: publicSession(session) });
});

app.post('/api/consents/revoke', (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const session = findSessionByToken(body.token);
  if (!session) return res.status(404).json({ error: 'Session not found.' });
  if (session.status === 'active') {
    session.status = 'ended';
    session.endedAt = Date.now();
    addEvent('revoked', session.label + ' stopped sharing (' + session.id + ')', session.id);
    saveStore();
  }
  res.json({ ok: true, session: publicSession(session) });
});

/* ----------------------------------------------------------------- admin */

app.post('/api/admin/login', (req, res) => {
  const ip = clientIp(req);
  if (rateLimited('admin-login:' + ip, 8, 10 * 60 * 1000)) {
    return res.status(429).json({ error: 'Too many attempts. Try again later.' });
  }
  const code = req.body && typeof req.body.code === 'string' ? req.body.code.trim() : '';
  if (!code || code.length > 64 || !safeEqual(code, ADMIN_ACCESS_CODE)) {
    return res.status(401).json({ error: 'Access Code Invalid' });
  }
  setAdminCookie(req, res);
  addEvent('admin.login', 'Admin signed in from ' + ip, null);
  saveStore();
  res.json({ ok: true });
});

app.post('/api/admin/logout', (req, res) => {
  clearAdminCookie(req, res);
  if (isAdmin(req)) {
    addEvent('admin.logout', 'Admin signed out', null);
    saveStore();
  }
  res.json({ ok: true });
});

app.get('/api/admin/me', (req, res) => {
  res.json({ authenticated: isAdmin(req) });
});

function requireAdmin(req, res, next) {
  if (!isAdmin(req)) return res.status(401).json({ error: 'Authentication required.' });
  next();
}

app.get('/api/admin/overview', requireAdmin, (req, res) => {
  const now = Date.now();
  const sessions = db.sessions
    .slice()
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 150)
    .map((s) => {
      const silentFor = now - s.lastSeenAt;
      const live = s.status === 'active' && s.scopes.live && silentFor <= LIVE_WINDOW_MS;
      const stale = s.status === 'active' && silentFor > LIVE_WINDOW_MS;
      return Object.assign(publicSession(s), {
        live,
        stale,
        ip: s.ip,
        ua: s.ua,
      });
    });

  const stats = {
    total: db.sessions.length,
    active: db.sessions.filter((s) => s.status === 'active').length,
    live: sessions.filter((s) => s.live).length,
    ended: db.sessions.filter((s) => s.status === 'ended').length,
    revoked: db.sessions.filter((s) => s.status === 'revoked').length,
    events: db.events.length,
  };

  res.json({
    ok: true,
    stats,
    sessions,
    events: db.events.slice(-60).reverse(),
  });
});

app.post('/api/admin/sessions/:id/revoke', requireAdmin, (req, res) => {
  const session = db.sessions.find((s) => s.id === req.params.id);
  if (!session) return res.status(404).json({ error: 'Session not found.' });
  if (session.status === 'active') {
    session.status = 'revoked';
    session.endedAt = Date.now();
    addEvent('admin.revoke', 'Admin revoked session ' + session.id + ' (' + session.label + ')', session.id);
    saveStore();
  }
  res.json({ ok: true, session: publicSession(session) });
});

app.get('/api/admin/export.csv', requireAdmin, (req, res) => {
  const rows = ['id,label,status,lat,lng,accuracy,source,live_scope,precise_scope,device_scope,created_at,last_seen_at,ended_at,ip'];
  for (const s of db.sessions.slice().sort((a, b) => b.createdAt - a.createdAt)) {
    rows.push([
      s.id,
      s.label,
      s.status,
      s.location ? s.location.lat : '',
      s.location ? s.location.lng : '',
      s.location ? s.location.accuracy : '',
      s.source,
      s.scopes.live,
      s.scopes.precise,
      s.scopes.device,
      new Date(s.createdAt).toISOString(),
      new Date(s.lastSeenAt).toISOString(),
      s.endedAt ? new Date(s.endedAt).toISOString() : '',
      s.ip,
    ].map(csvEscape).join(','));
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="deepfalcon-sessions.csv"');
  res.send(rows.join('\n') + '\n');
});

app.use('/api', (req, res) => {
  res.status(404).json({ error: 'Not found.' });
});

/* ---------------------------------------------------------------- static */

const PUBLIC_DIR = path.join(__dirname, 'public');

app.use(express.static(PUBLIC_DIR, { index: 'index.html' }));

app.get('/admin', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'admin.html'));
});

app.use((req, res) => {
  res.status(404).sendFile(path.join(PUBLIC_DIR, '404.html'));
});

// Body-parser and generic error handler (keep responses JSON for API calls).
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON body.' });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Payload too large.' });
  }
  console.error('[deepfalcon] request error:', err && err.message);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'Internal server error.' });
});

if (require.main === module) {
  app.listen(PORT, '0.0.0.0', () => {
    console.log('DeepFalcon listening on http://0.0.0.0:' + PORT);
  });
}

module.exports = app;
