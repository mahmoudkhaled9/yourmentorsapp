import { loadColumnTypes } from './helpers.js';

export const id = '011_deal_orphan_agents';
export const critical = false;

/**
 * Deleting a user used to clear only deals.user_id, so a deal kept the deleted seller's id in the legacy agent_id /
 * agentId columns and could no longer be edited ("Unknown agent"). Clears every seller column that points at a user
 * who no longer exists. Only ids are touched: the stored seller name (agentName / agent_name) stays as history.
 */
export async function up({ db, logger }) {
  const tables = await loadColumnTypes(db);
  const cols = tables.get('deals');
  if (!cols || !tables.has('users')) return undefined;
  let fixed = 0;
  for (const [col, empty] of [['user_id', 'NULL'], ['agent_id', 'NULL'], ['agentId', '0']]) {
    if (!cols.has(col.toLowerCase())) continue;
    const result = await db.exec(
      `UPDATE deals SET \`${col}\` = ${empty} WHERE \`${col}\` IS NOT NULL AND \`${col}\` <> 0 AND NOT EXISTS (SELECT 1 FROM users WHERE users.id = deals.\`${col}\`)`,
    );
    fixed += Number(result?.affectedRows ?? 0);
  }
  if (fixed) logger.info(`deals: cleared ${fixed} seller reference(s) to deleted users`);
  return undefined;
}
