import crypto from 'node:crypto';
import { AppError } from '../http/errors.js';

/**
 * Server-side sessions with rotating refresh tokens (Phase 1B).
 *
 *  - A sign-in creates a session row and a refresh token `<sessionId>.<secret>`; only sha256(secret) is stored.
 *  - Every refresh replaces the secret (rotation). The previous hash is kept: presenting it again later means the token
 *    was copied, so the whole session is revoked ("reuse detection").
 *  - Grace: within `refreshRaceMs` (30 s) of a rotation the previous token still rotates once more, because the client
 *    may legitimately not have received the new cookie (two tabs at the same moment, a reload or a dropped connection
 *    during the refresh). The window is counted from the first rotation and is never extended.
 *  - A session ends at `expires_ms` (sign-in + at most 7 days) whatever happens; it is never extended.
 *  - Access tokens carry the session id; authenticate() rejects them as soon as the session is revoked or expired.
 */
const hash = (secret) => crypto.createHash('sha256').update(String(secret)).digest('hex');
const newSecret = () => crypto.randomBytes(32).toString('base64url');
const newId = () => crypto.randomBytes(18).toString('base64url');
const sameHash = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const ended = (message, code = 'SESSION_ENDED') => new AppError(401, code, message);

export function parseRefreshToken(value) {
  const match = String(value ?? '').match(/^([A-Za-z0-9_-]{16,64})\.([A-Za-z0-9_-]{32,128})$/);
  return match ? { sid: match[1], secret: match[2] } : null;
}

export function createSessionService({ db, config, now = () => Date.now() }) {
  const { maxAgeMs, refreshRaceMs } = config.sessions;

  return {
    /** New session for `user`; returns { sid, refreshToken, expiresMs }. */
    async create(user, { userAgent, ip } = {}) {
      const sid = newId();
      const secret = newSecret();
      const t = now();
      await db.exec(
        `INSERT INTO user_sessions (id, user_id, refresh_hash, created_ms, expires_ms, last_used_ms, user_agent, ip)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [sid, user.id, hash(secret), t, t + maxAgeMs, t, String(userAgent ?? '').slice(0, 255) || null, String(ip ?? '').slice(0, 64) || null],
      );
      // housekeeping: this user's sessions that ended more than 30 days ago
      await db.exec('DELETE FROM user_sessions WHERE user_id = ? AND (expires_ms < ? OR (revoked_ms IS NOT NULL AND revoked_ms < ?))', [user.id, t - 30 * 86400000, t - 30 * 86400000]);
      return { sid, refreshToken: `${sid}.${secret}`, expiresMs: t + maxAgeMs };
    },

    /**
     * Rotates a refresh token. Returns { sid, userId, refreshToken, expiresMs, reused: false }, or { reused: true }
     * after revoking the session (an old token outside the grace window), or throws 401 SESSION_ENDED.
     */
    async rotate(token) {
      const parsed = parseRefreshToken(token);
      if (!parsed) throw ended('Please sign in again.');
      return db.tx(async (tx) => {
        const row = await tx.one('SELECT * FROM user_sessions WHERE id = ? FOR UPDATE', [parsed.sid]);
        const t = now();
        if (!row || (row.revoked_ms !== null && row.revoked_ms !== undefined) || Number(row.expires_ms) <= t) throw ended('Your session has ended. Please sign in again.');
        const presented = hash(parsed.secret);
        if (sameHash(presented, row.refresh_hash)) {
          const secret = newSecret();
          await tx.exec('UPDATE user_sessions SET prev_refresh_hash = refresh_hash, refresh_hash = ?, rotated_ms = ?, last_used_ms = ? WHERE id = ?', [hash(secret), t, t, row.id]);
          return { sid: row.id, userId: Number(row.user_id), refreshToken: `${row.id}.${secret}`, expiresMs: Number(row.expires_ms), reused: false };
        }
        if (row.prev_refresh_hash && sameHash(presented, row.prev_refresh_hash) && t - Number(row.rotated_ms ?? 0) <= refreshRaceMs) {
          // grace: rotate again from the previous token; prev and rotated_ms stay, so the window does not move
          const secret = newSecret();
          await tx.exec('UPDATE user_sessions SET refresh_hash = ?, last_used_ms = ? WHERE id = ?', [hash(secret), t, row.id]);
          return { sid: row.id, userId: Number(row.user_id), refreshToken: `${row.id}.${secret}`, expiresMs: Number(row.expires_ms), reused: false };
        }
        // an old (already rotated) or forged secret for a live session: treat as theft and end the session
        await tx.exec("UPDATE user_sessions SET revoked_ms = ?, revoke_reason = 'refresh_reuse' WHERE id = ?", [t, row.id]);
        return { sid: row.id, userId: Number(row.user_id), reused: true };
      });
    },

    /** The session row if it is usable now, else null. */
    async active(sid) {
      if (!sid) return null;
      const row = await db.one('SELECT id, user_id, revoked_ms, expires_ms FROM user_sessions WHERE id = ?', [String(sid)]);
      if (!row || (row.revoked_ms !== null && row.revoked_ms !== undefined) || Number(row.expires_ms) <= now()) return null;
      return row;
    },

    /** Logout with the refresh cookie: only a token whose secret matches (current or just-rotated) may end the session. */
    async revokeByRefresh(token, { reason = 'logout' } = {}) {
      const parsed = parseRefreshToken(token);
      if (!parsed) return null;
      const row = await db.one('SELECT id, user_id, refresh_hash, prev_refresh_hash FROM user_sessions WHERE id = ? AND revoked_ms IS NULL', [parsed.sid]);
      const presented = hash(parsed.secret);
      if (!row || !(sameHash(presented, row.refresh_hash) || (row.prev_refresh_hash && sameHash(presented, row.prev_refresh_hash)))) return null;
      await this.revoke(row.id, { reason, by: Number(row.user_id) });
      return { sid: row.id, userId: Number(row.user_id) };
    },

    async revoke(sid, { by = null, reason = 'logout' } = {}) {
      if (!sid) return 0;
      const r = await db.exec('UPDATE user_sessions SET revoked_ms = ?, revoked_by = ?, revoke_reason = ? WHERE id = ? AND revoked_ms IS NULL', [now(), by, reason, String(sid)]);
      return Number(r?.affectedRows ?? 0);
    },

    /** Revokes every live session of a user (optionally keeping one); returns how many were ended. */
    async revokeAllForUser(userId, { by = null, reason, exceptSid = null, run = db } = {}) {
      const r = await run.exec(
        `UPDATE user_sessions SET revoked_ms = ?, revoked_by = ?, revoke_reason = ? WHERE user_id = ? AND revoked_ms IS NULL${exceptSid ? ' AND id <> ?' : ''}`,
        [now(), by, reason, userId, ...(exceptSid ? [exceptSid] : [])],
      );
      return Number(r?.affectedRows ?? 0);
    },

    /** Live sessions of a user, newest first (no secrets: ids and metadata only). */
    async listForUser(userId) {
      const rows = await db.rows('SELECT id, created_ms, last_used_ms, expires_ms, user_agent, ip FROM user_sessions WHERE user_id = ? AND revoked_ms IS NULL AND expires_ms > ? ORDER BY last_used_ms DESC', [userId, now()]);
      return rows.map((r) => ({
        id: r.id, createdAt: new Date(Number(r.created_ms)).toISOString(), lastUsedAt: new Date(Number(r.last_used_ms)).toISOString(),
        expiresAt: new Date(Number(r.expires_ms)).toISOString(), userAgent: r.user_agent ?? null, ip: r.ip ?? null,
      }));
    },
  };
}

/** Reads one cookie from the Cookie header (no dependency needed). */
export function readCookie(req, name) {
  for (const part of String(req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return null; }
    }
  }
  return null;
}

/** Sets / clears the refresh cookie: httpOnly, SameSite=Strict, only sent to /api/auth, Secure on HTTPS. */
export function setRefreshCookie(req, res, config, token, expiresMs) {
  const { cookieName, cookiePath } = config.sessions;
  const secure = config.isProd || req.secure;
  const maxAge = token ? Math.max(0, Math.floor((expiresMs - Date.now()) / 1000)) : 0;
  const value = token ? encodeURIComponent(token) : '';
  res.append('Set-Cookie', `${cookieName}=${value}; Path=${cookiePath}; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`);
}

/**
 * Cookie-authenticated endpoints (refresh, logout) also require this header. A plain cross-site form or link cannot
 * send it, and a script on another origin must pass the CORS preflight (allow-list) first: defence in depth on top of
 * SameSite=Strict.
 */
export const CSRF_HEADER = 'x-requested-with';
export const requireCsrfHeader = (req) => {
  if (!req.headers[CSRF_HEADER]) throw new AppError(403, 'CSRF_HEADER_MISSING', 'Missing X-Requested-With header');
};
