import { loadColumnTypes, loadIndexNames } from './helpers.js';

export const id = '012_record_archive';
export const critical = true;

/**
 * Archive instead of delete for leads and cold calls: `archived_at` (when) and `archived_by` (who). An archived record
 * keeps every comment, call, deal, task and report linked to it and can be restored. Additive and idempotent: existing
 * rows get NULL (= not archived), so every current lead and cold call stays exactly as it is.
 * Rollback (manual, only if ever needed, after a backup):
 *   DROP INDEX idx_leads_owner_archived ON leads; ALTER TABLE leads DROP COLUMN archived_at, DROP COLUMN archived_by;
 *   (same for cold_calls with idx_cold_calls_owner_archived). Archived rows would then show up again as normal rows.
 */
const TABLES = ['leads', 'cold_calls'];

export async function up({ db }) {
  const tables = await loadColumnTypes(db);
  const indexes = await loadIndexNames(db);
  for (const table of TABLES) {
    const cols = tables.get(table);
    if (!cols) continue;
    if (!cols.has('archived_at')) await db.exec(`ALTER TABLE \`${table}\` ADD COLUMN \`archived_at\` TIMESTAMP NULL`);
    if (!cols.has('archived_by')) await db.exec(`ALTER TABLE \`${table}\` ADD COLUMN \`archived_by\` INT NULL`);
    const name = `idx_${table}_owner_archived`;
    if (!(indexes.get(table) ?? new Set()).has(name)) await db.exec(`CREATE INDEX \`${name}\` ON \`${table}\` (\`user_id\`, \`archived_at\`)`);
  }
  return undefined;
}
