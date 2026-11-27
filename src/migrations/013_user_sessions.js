import { loadColumnTypes, loadIndexNames } from './helpers.js';

export const id = '013_user_sessions';
export const critical = true;

/**
 * Server-side sessions (Phase 1B). One row per sign-in: the hash of the CURRENT refresh token (the token itself is never
 * stored), the hash of the previous one (to detect a stolen, replayed token), absolute expiry (7 days max), and when /
 * why / by whom it was revoked. Access tokens name their session (`sid`), so a revoked session stops working at once.
 * New table only; nothing existing is changed. Times are epoch milliseconds (no time-zone conversion anywhere).
 * Rollback (manual): DROP TABLE user_sessions;  (everyone then has to sign in again with the previous version)
 */
export async function up({ db }) {
  if (!(await loadColumnTypes(db)).has('user_sessions')) {
    await db.exec(`CREATE TABLE IF NOT EXISTS user_sessions (
      id VARCHAR(64) NOT NULL PRIMARY KEY,
      user_id INT NOT NULL,
      refresh_hash CHAR(64) NOT NULL,
      prev_refresh_hash CHAR(64) NULL,
      created_ms BIGINT NOT NULL,
      expires_ms BIGINT NOT NULL,
      last_used_ms BIGINT NOT NULL,
      rotated_ms BIGINT NULL,
      revoked_ms BIGINT NULL,
      revoked_by INT NULL,
      revoke_reason VARCHAR(40) NULL,
      user_agent VARCHAR(255) NULL,
      ip VARCHAR(64) NULL
    )`);
  }
  const indexes = (await loadIndexNames(db)).get('user_sessions') ?? new Set();
  if (!indexes.has('idx_user_sessions_user')) await db.exec('CREATE INDEX `idx_user_sessions_user` ON `user_sessions` (`user_id`, `revoked_ms`)');
  return undefined;
}
