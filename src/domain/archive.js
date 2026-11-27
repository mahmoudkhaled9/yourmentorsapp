import { conflict } from '../http/errors.js';

/** Leads and cold calls are archived, never silently deleted. An archived record is read-only until it is restored. */
export const isArchived = (row) => Boolean(row?.archived_at);

export function assertNotArchived(row, label = 'Record') {
  if (isArchived(row)) throw conflict(`This ${label.toLowerCase()} is archived. Restore it first.`, 'ARCHIVED');
}

/** Archive fields added to a serialized lead / cold call. */
export const archiveFields = (row) => ({ archivedAt: row?.archived_at ?? null, archivedById: row?.archived_by ?? null });

/**
 * Everything that would lose its link if the record were deleted: comments, calls, deals, calendar events, tasks,
 * pipeline entries, Number Pool history and reports. Only tables/columns that exist are checked.
 * Returns { total, parts: { label: count } }.
 */
export async function historyFor(run, schema, entity, id) {
  const lead = entity === 'lead';
  const checks = [];
  const add = (label, table, conditions) => {
    if (!schema.hasTable(table)) return;
    const parts = conditions.filter(([cols]) => cols.every((c) => schema.has(table, c)));
    if (parts.length) checks.push([label, table, parts]);
  };
  if (lead) {
    add('comments', 'comments', [[['lead_id'], 'lead_id = ?'], [['leadId'], 'leadId = ?'],
      [['entity_type', 'entity_id'], "((entity_type IS NULL OR entity_type <> 'cold_call') AND entity_id = ?)"]]);
    add('calls', 'call_history', [[['lead_id'], 'lead_id = ?']]);
    add('deals', 'deals', [[['lead_id'], 'lead_id = ?'], [['leadId'], 'leadId = ?']]);
    add('calendar events', 'calendar_events', [[['lead_id'], 'lead_id = ?']]);
    add('tasks', 'tasks', [[['lead_id'], 'lead_id = ?']]);
    add('pipeline entries', 'pipeline', [[['lead_id'], 'lead_id = ?']]);
    add('Number Pool history', 'pool_batch_items', [[['lead_id'], 'lead_id = ?']]);
    add('reports', 'reports', [[['lead_id'], 'lead_id = ?'], [['entity_type', 'entity_id'], "(entity_type = 'lead' AND entity_id = ?)"]]);
  } else {
    add('comments', 'comments', [[['cold_call_id'], 'cold_call_id = ?'], [['entity_type', 'entity_id'], "(entity_type = 'cold_call' AND entity_id = ?)"]]);
    add('calls', 'call_history', [[['cold_call_id'], 'cold_call_id = ?']]);
    add('calendar events', 'calendar_events', [[['cold_call_id'], 'cold_call_id = ?']]);
    add('Number Pool history', 'pool_batch_items', [[['cold_call_id'], 'cold_call_id = ?']]);
    add('reports', 'reports', [[['cold_call_id'], 'cold_call_id = ?'], [['entity_type', 'entity_id'], "(entity_type = 'cold_call' AND entity_id = ?)"]]);
  }
  const parts = {};
  let total = 0;
  for (const [label, table, conds] of checks) {
    const row = await run.one(`SELECT COUNT(*) AS c FROM \`${table}\` WHERE ${conds.map(([, sql]) => sql).join(' OR ')}`, conds.map(() => id));
    const n = Number(row?.c ?? 0);
    if (n) { parts[label] = (parts[label] ?? 0) + n; total += n; }
  }
  return { total, parts };
}
