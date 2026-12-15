'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'df-test-'));
process.env.DATA_DIR = tmpData;
process.env.ADMIN_ACCESS_CODE = '2007';
delete process.env.PORT;

const app = require('../server.js');

let server;
let base;

test.before(async () => {
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = 'http://127.0.0.1:' + server.address().port;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(tmpData, { recursive: true, force: true });
});

async function postJson(url, body, headers) {
  const res = await fetch(base + url, {
    method: 'POST',
    headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}),
    body: JSON.stringify(body),
  });
  let data = null;
  try { data = await res.json(); } catch (err) { /* empty */ }
  return { status: res.status, data, headers: res.headers };
}

test('health endpoint reports ok', async () => {
  const res = await fetch(base + '/api/healthz');
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(data.service, 'deepfalcon');
});

test('main page serves the DeepFalcon app', async () => {
  const res = await fetch(base + '/');
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /DeepFalcon — Secure Location Intelligence/);
  assert.match(html, /Grant Secure Location Access/);
  assert.match(html, /\/admin/);
});

test('admin page is served and starts locked at the gate', async () => {
  const res = await fetch(base + '/admin');
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /id="gateForm"/);
  assert.match(html, /Access code/);
});

test('grant rejects invalid coordinates', async () => {
  const out = await postJson('/api/grant', { location: { lat: 200, lng: 0 } });
  assert.equal(out.status, 400);
  assert.ok(out.data.error);
});

test('consent grant creates a session and heartbeat updates it', async () => {
  const grant = await postJson('/api/grant', {
    label: 'Test Team',
    scopes: { live: true, device: true },
    location: { lat: 40.7128, lng: -74.006, accuracy: 15 },
    source: 'gps',
  });
  assert.equal(grant.status, 200);
  assert.equal(grant.data.ok, true);
  assert.match(grant.data.session.id, /^DF-/);
  assert.equal(grant.data.session.status, 'active');
  assert.equal(grant.data.session.label, 'Test Team');
  assert.ok(grant.data.token && grant.data.token.length >= 20);

  const token = grant.data.token;
  const hb = await postJson('/api/location/heartbeat', {
    token,
    location: { lat: 40.713, lng: -74.007, accuracy: 12 },
  });
  assert.equal(hb.status, 200);
  assert.equal(hb.data.session.location.lat, 40.713);

  const sessionRes = await fetch(base + '/api/session?token=' + encodeURIComponent(token));
  assert.equal(sessionRes.status, 200);
  const sessionData = await sessionRes.json();
  assert.equal(sessionData.session.location.lng, -74.007);

  // Revoke stops the session.
  const revoke = await postJson('/api/consents/revoke', { token });
  assert.equal(revoke.status, 200);
  assert.equal(revoke.data.session.status, 'ended');

  // Further heartbeats are rejected once ended.
  const after = await postJson('/api/location/heartbeat', {
    token,
    location: { lat: 40.72, lng: -74.01, accuracy: 12 },
  });
  assert.equal(after.status, 409);
});

test('heartbeat rejects unknown token', async () => {
  const out = await postJson('/api/location/heartbeat', {
    token: 'not-a-real-token-value',
    location: { lat: 1, lng: 1 },
  });
  assert.equal(out.status, 404);
});

test('admin endpoints require authentication', async () => {
  const res = await fetch(base + '/api/admin/overview');
  assert.equal(res.status, 401);
  const me = await (await fetch(base + '/api/admin/me')).json();
  assert.equal(me.authenticated, false);
  const csv = await fetch(base + '/api/admin/export.csv');
  assert.equal(csv.status, 401);
});

test('wrong admin access code is rejected', async () => {
  const out = await postJson('/api/admin/login', { code: '9999' });
  assert.equal(out.status, 401);
  assert.equal(out.data.error, 'Access Code Invalid');
});

test('admin login with 2007 unlocks overview, stats and revoke', async () => {
  const login = await postJson('/api/admin/login', { code: '2007' });
  assert.equal(login.status, 200);
  const setCookie = login.headers.get('set-cookie');
  assert.ok(setCookie, 'expected admin session cookie');
  assert.match(setCookie, /df_admin=/);
  assert.match(setCookie, /HttpOnly/);
  const cookie = setCookie.split(';')[0];

  // Create a fresh active session for admin to see and revoke.
  const grant = await postJson('/api/grant', {
    label: 'Field Team 01',
    scopes: { live: true, device: true },
    location: { lat: 51.5074, lng: -0.1278, accuracy: 8 },
  });
  const sessionId = grant.data.session.id;

  const me = await (await fetch(base + '/api/admin/me', { headers: { Cookie: cookie } })).json();
  assert.equal(me.authenticated, true);

  const overviewRes = await fetch(base + '/api/admin/overview', { headers: { Cookie: cookie } });
  assert.equal(overviewRes.status, 200);
  const overview = await overviewRes.json();
  assert.equal(overview.ok, true);
  assert.ok(overview.stats.total >= 1);
  assert.ok(overview.stats.active >= 1);
  assert.ok(overview.sessions.some((s) => s.id === sessionId && s.live === true));
  assert.ok(overview.events.some((e) => e.type === 'consent'));

  const revoke = await postJson('/api/admin/sessions/' + sessionId + '/revoke', {}, { Cookie: cookie });
  assert.equal(revoke.status, 200);
  assert.equal(revoke.data.session.status, 'revoked');

  const csvRes = await fetch(base + '/api/admin/export.csv', { headers: { Cookie: cookie } });
  assert.equal(csvRes.status, 200);
  assert.match(csvRes.headers.get('content-type'), /text\/csv/);
  const csv = await csvRes.text();
  assert.match(csv, /id,label,status/);
  assert.match(csv, new RegExp(sessionId));

  const logout = await postJson('/api/admin/logout', {}, { Cookie: cookie });
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get('set-cookie') || '', /Max-Age=0/);
});

test('api 404 returns JSON and unknown pages return 404 html', async () => {
  const apiRes = await fetch(base + '/api/nope');
  assert.equal(apiRes.status, 404);
  const apiJson = await apiRes.json();
  assert.ok(apiJson.error);

  const page = await fetch(base + '/does-not-exist');
  assert.equal(page.status, 404);
  const html = await page.text();
  assert.match(html, /404/);
});

test('security headers are set on responses', async () => {
  const res = await fetch(base + '/');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.match(res.headers.get('content-security-policy') || '', /default-src 'self'/);
  assert.match(res.headers.get('permissions-policy') || '', /geolocation=\(self\)/);
});
