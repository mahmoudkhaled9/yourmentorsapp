import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../support/harness.js';

/**
 * Lead / cold-call removal policy (Phase 1A):
 *  - agents archive their own records; team leaders (and above) archive and restore inside their team;
 *  - an archived record is read-only and hidden from the working lists, but keeps ALL of its history;
 *  - only administrators delete permanently, only archived records, never a record that has history;
 *  - every archive / restore / delete is in the audit log with the person who did it.
 */
let app; let T; let A1; let A2; let T2; let B; let statuses;
before(async () => {
  app = await startTestApp();
  T = await app.createUser({ role: 'team_leader' });
  A1 = await app.createUser({ teamLeaderId: T.id });
  A2 = await app.createUser({ teamLeaderId: T.id });
  T2 = await app.createUser({ role: 'team_leader' });
  B = await app.createUser({ teamLeaderId: T2.id });
  statuses = (await app.api.get('/api/statuses', app.adminToken)).body;
});
after(async () => { await app?.stop(); });

const newLead = async (token = A1.token, extra = {}) => {
  const r = await app.api.post('/api/leads', { name: `Archive ${Math.random().toString(36).slice(2, 7)}`, phone: app.uniquePhone(), ...extra }, token);
  assert.equal(r.status, 200, r.text);
  return r.body.id;
};
const ids = async (path, token) => (await app.api.get(path, token)).body.map((x) => x.id);
const logsFor = (table, id) => app.ctx.db.rows('SELECT action, user_id FROM activity_logs WHERE entity_type = ? AND entity_id = ? ORDER BY id', [table, id]);

/** Everything linked to a lead, read straight from the database. */
async function historyOf(leadId) {
  const one = async (sql) => Number((await app.ctx.db.one(sql, [leadId])).n);
  return {
    comments: await one("SELECT COUNT(*) AS n FROM comments WHERE entity_id = ? AND (entity_type IS NULL OR entity_type <> 'cold_call')"),
    calls: await one('SELECT COUNT(*) AS n FROM call_history WHERE lead_id = ?'),
    followUps: await one('SELECT COUNT(*) AS n FROM calendar_events WHERE lead_id = ?'),
    requirements: await one('SELECT COUNT(*) AS n FROM lead_requirement_destinations WHERE lead_id = ?'),
    deals: Number((await app.ctx.db.one(`SELECT COUNT(*) AS n FROM deals WHERE ${['lead_id', 'leadId'].filter((c) => app.ctx.schema.has('deals', c)).map((c) => `${c} = ?`).join(' OR ')}`,
      ['lead_id', 'leadId'].filter((c) => app.ctx.schema.has('deals', c)).map(() => leadId))).n),
  };
}

test('an agent archives their own lead: hidden from the working list, listed under archived, still readable with its history', async () => {
  const id = await newLead();
  assert.equal((await app.api.post(`/api/leads/${id}/archive`, {}, A2.token)).status, 404, 'another agent of the same team: not visible');
  const r = await app.api.post(`/api/leads/${id}/archive`, {}, A1.token);
  assert.equal(r.status, 200, r.text);
  assert.ok(r.body.item.archivedAt, 'archivedAt is returned');
  assert.equal(r.body.item.archivedById, A1.id);
  assert.ok(!(await ids('/api/leads', A1.token)).includes(id), 'gone from the working list');
  assert.ok(!(await ids('/api/leads', T.token)).includes(id));
  assert.ok((await ids('/api/leads?archived=1', A1.token)).includes(id), 'listed under archived for the owner');
  assert.ok((await ids('/api/leads?archived=1', T.token)).includes(id), 'and for the team leader');
  assert.ok(!(await ids('/api/leads?archived=1', T2.token)).includes(id), 'not for another team');
  assert.ok(!(await ids('/api/leads?archived=1', A1.token)).some((x) => !x), 'only archived ones');
  assert.equal((await app.api.get(`/api/leads/${id}`, A1.token)).status, 200, 'the record itself stays readable');
  assert.equal((await app.api.post(`/api/leads/${id}/archive`, {}, A1.token)).status, 409, 'already archived');
});

test('an archived lead is read-only: no edit, reassignment, call or comment until it is restored', async () => {
  const id = await newLead();
  await app.api.post(`/api/leads/${id}/archive`, {}, A1.token);
  const edit = await app.api.put(`/api/leads/${id}`, { name: 'Changed' }, T.token);
  assert.equal(edit.status, 409);
  assert.equal(edit.body.code, 'ARCHIVED');
  assert.equal((await app.api.post('/api/leads/bulk-assign', { ids: [id], assignedToId: A2.id }, T.token)).status, 409);
  assert.equal((await app.api.post(`/api/leads/${id}/call-actions`, { statusId: statuses[1].id, notes: 'x' }, A1.token)).status, 409);
  assert.equal((await app.api.post('/api/comments', { entityType: 'lead', entityId: id, content: 'x' }, A1.token)).status, 409);
  assert.equal((await app.api.post(`/api/leads/${id}/restore`, {}, T.token)).status, 200);
  assert.equal((await app.api.put(`/api/leads/${id}`, { name: 'Changed' }, T.token)).status, 200, 'editable again after restore');
});

test('restore: team leaders inside their team only; agents never; the lead comes back with all of its history', async () => {
  const opts = (await app.api.get('/api/lead-options', A1.token)).body;
  const id = await newLead(A1.token, { requirements: { destinationIds: [opts.destinations[0].id], purpose: 'investment' } });
  await app.api.post('/api/comments', { entityType: 'lead', entityId: id, content: 'first contact' }, A1.token);
  const call = await app.api.post(`/api/leads/${id}/call-actions`, { statusId: statuses[2].id, notes: 'call back', followUpAt: '2026-12-15T10:00:00Z' }, A1.token);
  assert.equal(call.status, 201, call.text);
  const deal = await app.api.post('/api/deals', { leadId: id, leadName: 'Archive deal', agentId: A1.id, amount: 1000000 }, app.adminToken);
  assert.equal(deal.status, 200, deal.text);
  const before = await historyOf(id);
  assert.deepEqual(Object.values(before).map((n) => n > 0), [true, true, true, true, true], JSON.stringify(before));
  const fieldsBefore = (await app.api.get(`/api/leads/${id}`, A1.token)).body;

  assert.equal((await app.api.post(`/api/leads/${id}/archive`, {}, T.token)).status, 200, 'team leader archives');
  assert.deepEqual(await historyOf(id), before, 'archiving touches no history');
  const activity = await app.api.get(`/api/leads/${id}/activity`, T.token);
  assert.equal(activity.status, 200, 'history is still readable while archived');

  assert.equal((await app.api.post(`/api/leads/${id}/restore`, {}, A1.token)).status, 403, 'agents cannot restore');
  assert.equal((await app.api.post(`/api/leads/${id}/restore`, {}, T2.token)).status, 404, 'another team cannot see it');
  const restored = await app.api.post(`/api/leads/${id}/restore`, {}, T.token);
  assert.equal(restored.status, 200, restored.text);
  assert.equal(restored.body.item.archivedAt, null);
  assert.deepEqual(await historyOf(id), before, 'restored with every comment, call, follow-up, requirement and deal');
  const fieldsAfter = (await app.api.get(`/api/leads/${id}`, A1.token)).body;
  const keep = ({ archivedAt, archivedById, updatedAt, ...rest }) => rest;
  assert.deepEqual(keep(fieldsAfter), keep(fieldsBefore), 'the lead itself is unchanged');
  assert.ok((await ids('/api/leads', A1.token)).includes(id), 'back in the working list');
  assert.equal((await app.api.post(`/api/leads/${id}/restore`, {}, T.token)).status, 409, 'not archived any more');
});

test('permanent delete: administrators only, archived records only, refused while any history exists', async () => {
  const withHistory = await newLead();
  await app.api.post('/api/comments', { entityType: 'lead', entityId: withHistory, content: 'keep' }, A1.token);
  await app.api.post(`/api/leads/${withHistory}/call-actions`, { statusId: statuses[1].id, notes: 'n' }, A1.token);
  assert.equal((await app.api.del(`/api/leads/${withHistory}`, app.adminToken)).status, 409, 'not archived yet');
  await app.api.post(`/api/leads/${withHistory}/archive`, {}, A1.token);
  assert.equal((await app.api.del(`/api/leads/${withHistory}`, T.token)).status, 403, 'team leader: no permanent delete');
  assert.equal((await app.api.del(`/api/leads/${withHistory}`, A1.token)).status, 403, 'agent: no permanent delete');
  const refused = await app.api.del(`/api/leads/${withHistory}`, app.adminToken);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'HAS_HISTORY');
  assert.ok(refused.body.details.history.comments >= 1 && refused.body.details.history.calls === 1, JSON.stringify(refused.body.details));
  assert.equal((await app.ctx.db.rows('SELECT id FROM leads WHERE id = ?', [withHistory])).length, 1, 'still there');

  const clean = await newLead();
  await app.api.post(`/api/leads/${clean}/archive`, {}, A1.token);
  assert.equal((await app.api.del(`/api/leads/${clean}`, app.adminToken)).status, 200);
  assert.equal((await app.ctx.db.rows('SELECT id FROM leads WHERE id = ?', [clean])).length, 0);
  // bulk delete is all-or-nothing: one record with history stops the whole request
  const clean2 = await newLead();
  await app.api.post(`/api/leads/${clean2}/archive`, {}, A1.token);
  assert.equal((await app.api.post('/api/leads/bulk-delete', { ids: [clean2, withHistory] }, app.adminToken)).status, 409);
  assert.equal((await app.ctx.db.rows('SELECT id FROM leads WHERE id = ?', [clean2])).length, 1, 'nothing deleted');
});

test('audit trail: archive, restore and delete are logged with the person who did them', async () => {
  const id = await newLead();
  await app.api.post(`/api/leads/${id}/archive`, {}, A1.token);
  await app.api.post(`/api/leads/${id}/restore`, {}, T.token);
  await app.api.post(`/api/leads/${id}/archive`, {}, T.token);
  await app.api.del(`/api/leads/${id}`, app.adminToken);
  const logs = await logsFor('leads', id);
  const admin = (await app.api.get('/api/auth/me', app.adminToken)).body;
  const adminId = admin.id ?? admin.user?.id;
  assert.deepEqual(logs.map((l) => [l.action, Number(l.user_id)]), [
    ['created', A1.id], ['archived', A1.id], ['restored', T.id], ['archived', T.id], ['deleted', Number(adminId)],
  ]);
});

test('bulk archive / restore follow the same rules; cold calls too', async () => {
  const a = await newLead();
  const b = await newLead();
  const foreign = await newLead(B.token);
  assert.equal((await app.api.post('/api/leads/bulk-archive', { ids: [a, foreign] }, T.token)).status, 404, 'all-or-nothing, scope-checked');
  assert.equal((await app.api.post('/api/leads/bulk-archive', { ids: [a, b] }, A1.token)).status, 200, 'agent: own leads');
  assert.equal((await app.api.post('/api/leads/bulk-restore', { ids: [a, b] }, A1.token)).status, 403);
  assert.equal((await app.api.post('/api/leads/bulk-restore', { ids: [a, b] }, T.token)).status, 200);
  assert.ok((await ids('/api/leads', A1.token)).includes(a));

  const cc = await app.api.post('/api/cold-calls', { name: 'Cold archive', phone: app.uniquePhone() }, A1.token);
  assert.equal((await app.api.post(`/api/cold-calls/${cc.body.id}/archive`, {}, A1.token)).status, 200);
  assert.ok(!(await ids('/api/cold-calls', A1.token)).includes(cc.body.id));
  assert.ok((await ids('/api/cold-calls?archived=1', T.token)).includes(cc.body.id));
  assert.equal((await app.api.put(`/api/cold-calls/${cc.body.id}`, { name: 'x' }, A1.token)).status, 409);
  assert.equal((await app.api.post(`/api/cold-calls/${cc.body.id}/restore`, {}, T.token)).status, 200);
});
