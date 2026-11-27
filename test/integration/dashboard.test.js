import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../support/harness.js';

/**
 * Dashboard (Phase 1C): every number comes from the database, inside the caller's visibility, without archived
 * records; the period comparison uses the periods the browser sends; recent activity is real and scoped.
 */
let app; let T; let A1; let A2; let T2; let B; let statusId;
before(async () => {
  app = await startTestApp();
  T = await app.createUser({ role: 'team_leader' });
  A1 = await app.createUser({ teamLeaderId: T.id });
  A2 = await app.createUser({ teamLeaderId: T.id });
  T2 = await app.createUser({ role: 'team_leader' });
  B = await app.createUser({ teamLeaderId: T2.id });
  const statuses = (await app.api.get('/api/statuses', app.adminToken)).body;
  statusId = (name) => statuses.find((s) => s.name === name).id;
});
after(async () => { await app?.stop(); });

const HOUR = 3600000;
const now = Date.now();
const periods = {
  from: new Date(now - HOUR).toISOString(), to: new Date(now + HOUR).toISOString(),
  prevFrom: new Date(now - 49 * HOUR).toISOString(), prevTo: new Date(now - 47 * HOUR).toISOString(),
};
const qs = (p = periods) => new URLSearchParams(p).toString();
const dash = async (token, p) => app.api.get(`/api/dashboard?${qs(p)}`, token);
const sqlTime = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const lead = async (token, status, extra = {}) => {
  const r = await app.api.post('/api/leads', { name: `Dash ${Math.random().toString(36).slice(2, 7)}`, phone: app.uniquePhone(), statusId: statusId(status), ...extra }, token);
  assert.equal(r.status, 200, r.text);
  return r.body.id;
};

test('numbers are real, scoped and exclude archived records; the period comparison is exact', async () => {
  const empty = await dash(A1.token);
  assert.equal(empty.status, 200, empty.text);
  assert.deepEqual([empty.body.leads.total, empty.body.coldCalls.total, empty.body.deals.total, empty.body.commission.total], [0, 0, 0, 0], 'a new agent: zeros, nothing invented');
  assert.equal(empty.body.leads.changePct, null, 'nothing to compare with -> null, not a made-up percentage');

  const l1 = await lead(A1.token, 'New Lead');
  await lead(A1.token, 'Potential');
  await lead(A2.token, 'New Lead');
  const old = await lead(A1.token, 'Non potential');
  await app.ctx.db.exec('UPDATE leads SET created_at = ? WHERE id = ?', [sqlTime(now - 48 * HOUR), old]); // in the comparison period
  const archived = await lead(A1.token, 'Potential');
  await app.api.post(`/api/leads/${archived}/archive`, {}, A1.token);
  await lead(B.token, 'Potential'); // another team
  await app.api.post('/api/cold-calls', { name: 'Dash cold', phone: app.uniquePhone() }, A2.token);
  await app.api.post('/api/deals', { leadId: l1, leadName: 'Dash deal', agentId: A1.id, amount: 2000000, status: 'approved' }, app.adminToken);
  await app.api.post('/api/deals', { leadName: 'Dash deal B', agentId: B.id, amount: 3000000, status: 'pending' }, app.adminToken);

  const t = (await dash(T.token)).body;
  assert.equal(t.leads.total, 4, 'team T: 3 by A1 (one archived excluded) + 1 by A2; team B excluded');
  assert.equal(t.leads.newLeads, 2);
  assert.equal(t.leads.potential, 1, '"Non potential" is not potential; the archived one is not counted');
  assert.equal(t.leads.current, 3, 'added in the current period');
  assert.equal(t.leads.previous, 1, 'added in the comparison period');
  assert.equal(t.leads.changePct, 200);
  assert.equal(t.coldCalls.total, 1);
  assert.equal(t.deals.total, 1);
  assert.equal(t.deals.closed, 1);
  assert.equal(t.commission.total, 10000, '5,000 EGP per million for agents');
  assert.equal(t.commission.current, 10000);

  const a1 = (await dash(A1.token)).body;
  assert.equal(a1.leads.total, 3, 'an agent sees only their own');
  assert.equal(a1.coldCalls.total, 0);
  const t2 = (await dash(T2.token)).body;
  assert.equal(t2.leads.total, 1);
  assert.equal(t2.deals.total, 1);
  assert.equal(t2.deals.closed, 0);
  const admin = (await dash(app.adminToken)).body;
  assert.ok(admin.leads.total >= 5 && admin.deals.total >= 2, 'administrators see everything');

  // the numbers equal what the lists show (same scope rules)
  assert.equal((await app.api.get('/api/leads', T.token)).body.length, t.leads.total);
  assert.equal((await app.api.get('/api/deals', T.token)).body.length, t.deals.total);
});

test('recent activity is real audit history, limited to people the caller may see, without sign-ins or admin work', async () => {
  const id = await lead(A2.token, 'New Lead');
  await app.api.post('/api/comments', { entityType: 'lead', entityId: id, content: 'called the client' }, A2.token);
  await lead(B.token, 'New Lead');
  const t = (await dash(T.token)).body.activity;
  assert.ok(t.length > 0 && t.length <= 8);
  assert.ok(t.some((a) => a.userId === A2.id && a.entityType === 'comments'), 'the team member\'s comment');
  assert.ok(t.every((a) => [T.id, A1.id, A2.id].includes(a.userId)), 'only people in the team');
  assert.ok(t.every((a) => !['auth', 'users'].includes(a.entityType)), 'no sign-ins, no user administration');
  assert.ok(t.every((a) => a.at && !Number.isNaN(Date.parse(a.at)) && a.userName), 'real time and author');
  const admin = (await dash(app.adminToken)).body.activity;
  assert.ok(admin.some((a) => a.userId === B.id), 'administrators see every team');
  assert.ok(!(await dash(T2.token)).body.activity.some((a) => a.userId === A2.id), 'another team does not see it');
});

test('period input is validated', async () => {
  assert.equal((await app.api.get('/api/dashboard', A1.token)).status, 400, 'periods are required');
  assert.equal((await dash(A1.token, { ...periods, from: 'yesterday' })).status, 400);
  assert.equal((await dash(A1.token, { ...periods, prevTo: periods.to })).status, 400, 'comparison must end before the current period');
  assert.equal((await dash(A1.token, { ...periods, from: new Date(now - 90 * 86400000).toISOString(), prevFrom: new Date(now - 200 * 86400000).toISOString(), prevTo: new Date(now - 100 * 86400000).toISOString() })).status, 400, 'at most 62 days');
  assert.equal((await app.api.get(`/api/dashboard?${qs()}`)).status, 401, 'signed-in users only');
});
