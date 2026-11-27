import { badRequest } from '../http/errors.js';
import { formatSqlDateTime, toIso } from '../lib/dates.js';
import { isPotentialName } from './serializers.js';

/**
 * Dashboard numbers, computed in the database from real records and limited to what the caller may see (the same
 * scope as the lead / cold-call / deal lists). Archived leads and cold calls are not counted.
 *
 * Period comparison: the browser sends two periods in its own time zone, normally "this month so far" and "the same
 * days of last month" (from / to / prevFrom / prevTo, ISO instants). A record counts in a period when it was created
 * inside it; deals count by creation as well, so commission and deal counts use the same clock.
 */
const MAX_PERIOD_MS = 62 * 86400000;

export function parsePeriods(query) {
  const read = (name) => {
    const raw = query[name];
    const t = Date.parse(String(raw ?? ''));
    if (!raw || !Number.isFinite(t)) throw badRequest(`${name} must be a date-time (ISO 8601)`, [{ field: name, message: 'is required' }]);
    return t;
  };
  const from = read('from'); const to = read('to'); const prevFrom = read('prevFrom'); const prevTo = read('prevTo');
  if (!(from < to) || !(prevFrom < prevTo)) throw badRequest('Each period must end after it starts');
  if (prevTo > from) throw badRequest('The comparison period must end before the current one starts');
  if (to - from > MAX_PERIOD_MS || prevTo - prevFrom > MAX_PERIOD_MS) throw badRequest('A period can be at most 62 days');
  const sql = (t) => formatSqlDateTime(new Date(t));
  return { current: [sql(from), sql(to)], previous: [sql(prevFrom), sql(prevTo)] };
}

/** Percentage change, or null when there is nothing to compare with (previous period empty). */
export const changePct = (current, previous) => (previous > 0 ? Math.round(((current - previous) / previous) * 1000) / 10 : null);

const ACTIVITY_TYPES = ['leads', 'cold_calls', 'deals', 'comments', 'call_history', 'pool_batch_items'];

export async function loadDashboard({ db, schema }, scope, periods) {
  const [cFrom, cTo] = periods.current;
  const [pFrom, pTo] = periods.previous;
  const inPeriod = (col) => `SUM(CASE WHEN ${col} >= ? AND ${col} < ? THEN 1 ELSE 0 END)`;
  const notArchived = (table) => (schema.has(table, 'archived_at') ? ` AND ${table}.archived_at IS NULL` : '');

  // leads: total, per status (for "new" and "potential"), added in each period - one grouped query
  const leadScope = scope.sqlIn('leads.user_id');
  const leadStatus = schema.coalesce('leads', ['status_id', 'statusId']);
  const leadRows = await db.rows(
    `SELECT ${leadStatus} AS status_id, COUNT(*) AS n, ${inPeriod('leads.created_at')} AS cur, ${inPeriod('leads.created_at')} AS prev
       FROM leads WHERE ${leadScope.sql}${notArchived('leads')} GROUP BY ${leadStatus}`,
    [cFrom, cTo, pFrom, pTo, ...leadScope.params],
  );
  const statusNames = new Map((await db.rows('SELECT id, name FROM statuses')).map((s) => [Number(s.id), s.name]));
  const leads = { total: 0, current: 0, previous: 0, newLeads: 0, potential: 0 };
  for (const r of leadRows) {
    const n = Number(r.n);
    const name = statusNames.get(Number(r.status_id)) ?? '';
    leads.total += n; leads.current += Number(r.cur ?? 0); leads.previous += Number(r.prev ?? 0);
    if (name === 'New Lead') leads.newLeads += n;
    if (isPotentialName(name)) leads.potential += n;
  }

  const ccScope = scope.sqlIn('cold_calls.user_id');
  const cc = await db.one(
    `SELECT COUNT(*) AS n, ${inPeriod('cold_calls.created_at')} AS cur, ${inPeriod('cold_calls.created_at')} AS prev
       FROM cold_calls WHERE ${ccScope.sql}${notArchived('cold_calls')}`,
    [cFrom, cTo, pFrom, pTo, ...ccScope.params],
  );

  const dealScope = scope.sqlIn('deals.user_id');
  const created = schema.coalesce('deals', ['created_at', 'createdAt']);
  const money = (cond) => `SUM(CASE WHEN ${cond} THEN COALESCE(deals.commission, 0) ELSE 0 END)`;
  const d = await db.one(
    `SELECT COUNT(*) AS n, SUM(COALESCE(deals.commission, 0)) AS commission,
            SUM(CASE WHEN deals.status = 'approved' THEN 1 ELSE 0 END) AS closed,
            ${inPeriod(created)} AS cur, ${inPeriod(created)} AS prev,
            ${money(`${created} >= ? AND ${created} < ?`)} AS cur_commission, ${money(`${created} >= ? AND ${created} < ?`)} AS prev_commission
       FROM deals WHERE ${dealScope.sql}`,
    [cFrom, cTo, pFrom, pTo, cFrom, cTo, pFrom, pTo, ...dealScope.params],
  );

  const num = (v) => Number(v ?? 0);
  const kpi = (total, current, previous) => ({ total, current, previous, changePct: changePct(current, previous) });

  // recent activity: real audit entries about sales work, by people the caller may see (administrators: everyone)
  let activity = [];
  if (schema.hasTable('activity_logs')) {
    const actors = scope.sqlIn('a.user_id');
    const rows = await db.rows(
      `SELECT a.id, a.action, a.entity_type, a.entity_id, a.summary, a.created_at, a.user_id, u.name AS user_name
         FROM activity_logs a LEFT JOIN users u ON u.id = a.user_id
        WHERE a.entity_type IN (${ACTIVITY_TYPES.map(() => '?').join(', ')}) AND ${actors.sql}
        ORDER BY a.id DESC LIMIT 8`,
      [...ACTIVITY_TYPES, ...actors.params],
    );
    activity = rows.map((r) => ({
      id: Number(r.id), action: r.action, entityType: r.entity_type, entityId: r.entity_id === null ? null : Number(r.entity_id),
      summary: r.summary ?? '', userId: r.user_id === null ? null : Number(r.user_id), userName: r.user_name ?? null,
      at: toIso(r.created_at) || null,
    }));
  }

  return {
    leads: { ...kpi(leads.total, leads.current, leads.previous), newLeads: leads.newLeads, potential: leads.potential },
    coldCalls: kpi(num(cc?.n), num(cc?.cur), num(cc?.prev)),
    deals: { ...kpi(num(d?.n), num(d?.cur), num(d?.prev)), closed: num(d?.closed) },
    commission: kpi(num(d?.commission), num(d?.cur_commission), num(d?.prev_commission)),
    activity,
  };
}
