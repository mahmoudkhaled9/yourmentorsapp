import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import { startTestApp, testEnv } from '../support/harness.js';
import { loadConfig } from '../../src/config.js';

/**
 * Sessions (Phase 1B): 15-minute access tokens bound to a server-side session; a rotating refresh token in an httpOnly
 * cookie; reuse detection; server-side logout; 7-day absolute limit; administrator revocation.
 */
let app; let T; let A;
const PASSWORD = 'Session-Pass-123';
before(async () => {
  app = await startTestApp();
  T = await app.createUser({ role: 'team_leader' });
  A = await app.createUser({ teamLeaderId: T.id, password: PASSWORD });
});
after(async () => { await app?.stop(); });

const COOKIE = 'mentors_rt';
const XRW = { 'x-requested-with': 'mentors-crm' };
const cookieOf = (res) => (res.headers.getSetCookie?.() ?? []).find((c) => c.startsWith(`${COOKIE}=`));
const valueOf = (setCookie) => decodeURIComponent(setCookie.split(';')[0].slice(COOKIE.length + 1));

/** Signs in through the real endpoint; returns { token, refresh, setCookie, sid }. */
async function signIn(email = A.email, password = PASSWORD) {
  const res = await fetch(`${app.base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
  assert.equal(res.status, 200);
  const body = await res.json();
  const setCookie = cookieOf(res);
  return { token: body.token, refresh: valueOf(setCookie), setCookie, sid: jwt.decode(body.token).sid, body };
}
async function refresh(refreshToken, headers = XRW) {
  const res = await fetch(`${app.base}/api/auth/refresh`, { method: 'POST', headers: { ...headers, ...(refreshToken ? { cookie: `${COOKIE}=${encodeURIComponent(refreshToken)}` } : {}) } });
  const body = await res.json().catch(() => ({}));
  const setCookie = cookieOf(res);
  return { status: res.status, body, setCookie, refresh: setCookie ? valueOf(setCookie) : null };
}
const me = async (token) => app.api.get('/api/auth/me', token);
const sessionRow = (sid) => app.ctx.db.one('SELECT * FROM user_sessions WHERE id = ?', [sid]);

test('sign-in: a 15-minute access token for a server-side session, and an httpOnly, SameSite=Strict refresh cookie', async () => {
  const s = await signIn();
  const claims = jwt.decode(s.token);
  assert.equal(claims.exp - claims.iat, 15 * 60, 'access token lives 15 minutes');
  assert.ok(claims.sid, 'bound to a session');
  assert.match(s.setCookie, /HttpOnly/);
  assert.match(s.setCookie, /SameSite=Strict/);
  assert.match(s.setCookie, /Path=\/api\/auth/);
  const maxAge = Number(s.setCookie.match(/Max-Age=(\d+)/)[1]);
  assert.ok(maxAge > 7 * 86400 - 60 && maxAge <= 7 * 86400, `cookie lifetime ${maxAge}s = the 7-day session`);
  assert.ok(!JSON.stringify(s.body).includes(s.refresh), 'the refresh token is never in a response body');
  const row = await sessionRow(s.sid);
  assert.equal(Number(row.expires_ms) - Number(row.created_ms), 7 * 86400000, 'absolute limit: 7 days from sign-in');
  assert.notEqual(row.refresh_hash, s.refresh, 'only a hash is stored');
  assert.ok(!String(row.refresh_hash).includes(s.refresh.split('.')[1]));
  assert.equal((await me(s.token)).status, 200);
});

test('refresh rotates the refresh token and issues a new access token; it needs the cookie AND the X-Requested-With header', async () => {
  const s = await signIn();
  assert.equal((await refresh(s.refresh, {})).status, 403, 'no X-Requested-With: refused (CSRF defence)');
  assert.equal((await refresh(null)).status, 401, 'no cookie');
  assert.equal((await refresh('garbage')).status, 401);
  const r = await refresh(s.refresh);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(r.refresh && r.refresh !== s.refresh, 'a new refresh token every time');
  assert.equal(jwt.decode(r.body.token).sid, s.sid, 'same session');
  assert.equal((await me(r.body.token)).status, 200);
  const r2 = await refresh(r.refresh);
  assert.equal(r2.status, 200);
  assert.equal(Number((await sessionRow(s.sid)).expires_ms), Number((await sessionRow(s.sid)).created_ms) + 7 * 86400000, 'refreshing never extends the 7 days');
});

test('an expired access token answers TOKEN_EXPIRED (the browser renews it silently)', async () => {
  const s = await signIn();
  const expired = jwt.sign({ sub: String(A.id), role: 'agent', sid: s.sid, pwv: jwt.decode(s.token).pwv }, testEnv().JWT_SECRET, { algorithm: 'HS256', expiresIn: -10 });
  const r = await me(expired);
  assert.equal(r.status, 401);
  assert.equal(r.body.code, 'TOKEN_EXPIRED');
});

test('reuse detection: an already-rotated refresh token ends the whole session (and every token of it)', async () => {
  const s = await signIn();
  const r = await refresh(s.refresh);
  assert.equal(r.status, 200);
  // within 30 s the previous token still works once more (two tabs at the same moment, or a reload / lost response
  // during the refresh): it rotates again instead of signing the person out
  const race = await refresh(s.refresh);
  assert.equal(race.status, 200, JSON.stringify(race.body));
  assert.ok(race.refresh && race.refresh !== r.refresh);
  assert.equal((await me(r.body.token)).status, 200, 'still signed in after a race');
  const next = await refresh(race.refresh);
  assert.equal(next.status, 200, 'the newest token keeps working');
  const latest = next.refresh;
  // 60 s later an old token (outside every grace window) can only be a copy: theft
  await app.ctx.db.exec('UPDATE user_sessions SET rotated_ms = rotated_ms - 60000 WHERE id = ?', [s.sid]);
  const stolen = await refresh(s.refresh);
  assert.equal(stolen.status, 401);
  assert.equal(stolen.body.code, 'SESSION_REVOKED');
  assert.equal((await sessionRow(s.sid)).revoke_reason, 'refresh_reuse');
  assert.equal((await refresh(latest)).status, 401, 'the legitimate (newest) refresh token is dead too');
  assert.equal((await me(r.body.token)).status, 401, 'and so is every access token of that session');
  const logged = await app.ctx.db.rows("SELECT id FROM activity_logs WHERE action = 'session_revoked' AND user_id = ?", [A.id]);
  assert.ok(logged.length >= 1, 'audited');
});

test('logout ends the session on the server: the access token and the refresh cookie stop working at once', async () => {
  const s = await signIn();
  assert.equal((await fetch(`${app.base}/api/auth/logout`, { method: 'POST', headers: { cookie: `${COOKIE}=${s.refresh}` } })).status, 403, 'needs X-Requested-With');
  const out = await fetch(`${app.base}/api/auth/logout`, { method: 'POST', headers: { ...XRW, cookie: `${COOKIE}=${encodeURIComponent(s.refresh)}`, authorization: `Bearer ${s.token}` } });
  assert.equal(out.status, 200);
  assert.match(cookieOf(out), /Max-Age=0/, 'cookie cleared');
  const after1 = await me(s.token);
  assert.equal(after1.status, 401, 'a revoked session cannot be reused');
  assert.equal(after1.body.code, 'SESSION_REVOKED');
  assert.equal((await refresh(s.refresh)).status, 401);
  assert.equal((await sessionRow(s.sid)).revoke_reason, 'logout');
  // logout with only an (even expired) access token also works, e.g. when cookies are blocked
  const s2 = await signIn();
  const { sub, role, sid, pwv } = jwt.decode(s2.token);
  const expired = jwt.sign({ sub, role, sid, pwv }, testEnv().JWT_SECRET, { algorithm: 'HS256', expiresIn: -5 });
  assert.equal((await fetch(`${app.base}/api/auth/logout`, { method: 'POST', headers: { ...XRW, authorization: `Bearer ${expired}` } })).status, 200);
  assert.equal((await me(s2.token)).status, 401);
  // a forged / foreign refresh value cannot sign someone else out
  const victim = await signIn();
  await fetch(`${app.base}/api/auth/logout`, { method: 'POST', headers: { ...XRW, cookie: `${COOKIE}=${victim.sid}.${'A'.repeat(43)}` } });
  assert.equal((await me(victim.token)).status, 200, 'wrong secret: nothing revoked');
});

test('the 7-day limit is absolute: an expired session can neither be used nor refreshed', async () => {
  const s = await signIn();
  await app.ctx.db.exec('UPDATE user_sessions SET expires_ms = ? WHERE id = ?', [Date.now() - 1000, s.sid]);
  assert.equal((await me(s.token)).status, 401);
  assert.equal((await refresh(s.refresh)).status, 401);
});

test('administrators list and revoke a user\'s sessions; nobody else can', async () => {
  const one = await signIn();
  const two = await signIn();
  const list = await app.api.get(`/api/users/${A.id}/sessions`, app.adminToken);
  assert.equal(list.status, 200);
  assert.ok([one.sid, two.sid].every((sid) => list.body.some((x) => x.id === sid)));
  assert.ok(!JSON.stringify(list.body).includes('hash'), 'no secrets or hashes in the listing');
  assert.equal((await app.api.get(`/api/users/${A.id}/sessions`, T.token)).status, 403, 'team leader: no');
  assert.equal((await app.api.post(`/api/users/${A.id}/sessions/revoke`, {}, T.token)).status, 403);
  assert.equal((await app.api.post(`/api/users/${A.id}/sessions/revoke`, {}, A.token)).status, 403, 'not even for oneself through the admin route');

  assert.equal((await app.api.del(`/api/users/${A.id}/sessions/${one.sid}`, app.adminToken)).status, 200, 'end one session');
  assert.equal((await me(one.token)).status, 401);
  assert.equal((await me(two.token)).status, 200, 'the other one is untouched');
  const all = await app.api.post(`/api/users/${A.id}/sessions/revoke`, {}, app.adminToken);
  assert.equal(all.status, 200);
  assert.ok(all.body.count >= 1);
  assert.equal((await me(two.token)).status, 401);
  assert.equal((await refresh(two.refresh)).status, 401);
  assert.equal((await app.api.post('/api/users/999999/sessions/revoke', {}, app.adminToken)).status, 404);
});

test('deactivating an account or resetting its password signs the person out everywhere at once', async () => {
  const u = await app.createUser({ teamLeaderId: T.id, password: PASSWORD });
  const s = await signIn(u.email, PASSWORD);
  assert.equal((await app.api.put(`/api/users/${u.id}`, { isActive: false }, app.adminToken)).status, 200);
  assert.equal((await refresh(s.refresh)).status, 401, 'refresh refused after deactivation');
  assert.equal((await sessionRow(s.sid)).revoke_reason, 'deactivated');
  await app.api.put(`/api/users/${u.id}`, { isActive: true }, app.adminToken);
  const s2 = await signIn(u.email, PASSWORD);
  assert.equal((await app.api.put(`/api/users/${u.id}`, { password: 'Reset-By-Admin-77' }, app.adminToken)).status, 200);
  assert.equal((await refresh(s2.refresh)).status, 401);
  assert.equal((await sessionRow(s2.sid)).revoke_reason, 'password_reset');
});

test('changing one\'s own password ends the other devices but keeps this one; "sign out other devices" too', async () => {
  const u = await app.createUser({ teamLeaderId: T.id, password: PASSWORD });
  const laptop = await signIn(u.email, PASSWORD);
  const phone = await signIn(u.email, PASSWORD);
  const mine = await app.api.get('/api/auth/sessions', laptop.token);
  assert.equal(mine.body.filter((x) => x.current).length, 1);
  assert.equal(mine.body.find((x) => x.current).id, laptop.sid);
  const changed = await app.api.post('/api/auth/change-password', { currentPassword: PASSWORD, newPassword: 'Changed-Pass-456' }, laptop.token);
  assert.equal(changed.status, 200);
  assert.equal((await me(changed.body.token)).status, 200, 'this device continues');
  assert.equal(jwt.decode(changed.body.token).sid, laptop.sid);
  assert.equal((await refresh(laptop.refresh)).status, 200, 'and can still refresh');
  assert.equal((await refresh(phone.refresh)).status, 401, 'the other device is signed out');

  const tablet = await signIn(u.email, 'Changed-Pass-456');
  const others = await app.api.post('/api/auth/sessions/revoke-others', {}, changed.body.token);
  assert.equal(others.status, 200);
  assert.equal((await me(tablet.token)).status, 401);
  assert.equal((await me(changed.body.token)).status, 200);
});

test('CORS: the allowed frontend may send credentials and X-Requested-With; other origins get nothing', async () => {
  const allowed = 'http://localhost:5173';
  const pre = await fetch(`${app.base}/api/auth/refresh`, { method: 'OPTIONS', headers: { origin: allowed, 'access-control-request-method': 'POST', 'access-control-request-headers': 'x-requested-with' } });
  assert.equal(pre.headers.get('access-control-allow-origin'), allowed);
  assert.equal(pre.headers.get('access-control-allow-credentials'), 'true');
  assert.match(pre.headers.get('access-control-allow-headers'), /X-Requested-With/);
  const evil = await fetch(`${app.base}/api/auth/refresh`, { method: 'OPTIONS', headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' } });
  assert.equal(evil.headers.get('access-control-allow-origin'), null);
  assert.equal(evil.headers.get('access-control-allow-credentials'), null);
});

test('configuration: access tokens default to 15 minutes, at most 60; sessions at most 7 days', () => {
  const base = testEnv();
  assert.equal(loadConfig({ ...base, ACCESS_TOKEN_TTL: undefined }).jwt.expiresIn, 900);
  assert.ok(loadConfig({ ...base, ACCESS_TOKEN_TTL: '2h' }).errors.some((e) => /ACCESS_TOKEN_TTL/.test(e)));
  assert.equal(loadConfig({ ...base, SESSION_MAX_DAYS: '30' }).sessions.maxAgeMs, 7 * 86400000, 'capped at 7 days');
  assert.ok(loadConfig({ ...base, JWT_EXPIRES_IN: '7d' }).warnings.some((w) => /JWT_EXPIRES_IN is no longer used/.test(w)));
});
