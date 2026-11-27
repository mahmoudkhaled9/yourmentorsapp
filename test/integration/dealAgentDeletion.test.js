import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../support/harness.js';
import { up as repairOrphanAgents } from '../../src/migrations/011_deal_orphan_agents.js';

/** Deals whose seller's account was deleted: every seller column is cleared, the seller name stays, the deal stays editable. */
let app;
before(async () => { app = await startTestApp(); });
after(async () => { await app?.stop(); });

const SELLER_COLS = ['user_id', 'agent_id', 'agentId'];
const sellerCols = () => SELLER_COLS.filter((c) => app.ctx.schema.has('deals', c));
const sellerIds = async (dealId) => {
  const row = await app.ctx.db.one(`SELECT ${sellerCols().map((c) => `\`${c}\``).join(', ')} FROM deals WHERE id = ?`, [dealId]);
  return sellerCols().map((c) => Number(row[c] ?? 0));
};
const newDeal = async (agentId) => {
  const r = await app.api.post('/api/deals', { leadName: `Client ${app.runTag} ${agentId}`, agentId, amount: 2000000 }, app.adminToken);
  assert.equal(r.status, 200, r.text);
  return r.body.id;
};
const dealView = async (id) => (await app.api.get('/api/deals', app.adminToken)).body.find((d) => d.id === id);

test('deleting an agent clears every seller column of their deals; the deal keeps the name and can still be edited', async () => {
  const agent = await app.createUser({ role: 'agent' });
  const dealId = await newDeal(agent.id);
  assert.ok((await sellerIds(dealId)).every((v) => v === agent.id), 'the deal points at the agent before');

  assert.equal((await app.api.del(`/api/users/${agent.id}`, app.adminToken)).status, 200);
  assert.ok((await sellerIds(dealId)).every((v) => v === 0), `no seller column still points at the deleted user: ${await sellerIds(dealId)}`);
  assert.equal((await dealView(dealId)).agentName, agent.name, 'the seller name stays on the deal as history');

  const edit = await app.api.put(`/api/deals/${dealId}`, { amount: 2500000 }, app.adminToken);
  assert.equal(edit.status, 200, edit.text);
  assert.equal((await dealView(dealId)).agentName, agent.name, 'editing does not erase the seller name');
});

test('an old deal that still points at a deleted user can be edited, and the startup repair clears it', async (t) => {
  const agent = await app.createUser({ role: 'agent' });
  const dealId = await newDeal(agent.id);
  const missing = 9_999_999;
  // the state the previous version left behind: seller ids of a user who no longer exists. A layout with a foreign
  // key on the seller column refuses that state outright, so there is nothing to repair there.
  try {
    await app.ctx.db.exec(`UPDATE deals SET ${sellerCols().map((c) => `\`${c}\` = ?`).join(', ')} WHERE id = ?`, [...sellerCols().map(() => missing), dealId]);
  } catch (err) {
    if (/FOREIGN KEY|foreign key/.test(String(err.message))) { t.skip('this layout has a foreign key on the deal seller: a missing seller cannot be stored'); return; }
    throw err;
  }

  const edit = await app.api.put(`/api/deals/${dealId}`, { amount: 3000000 }, app.adminToken);
  assert.equal(edit.status, 200, `no more "Unknown agent": ${edit.text}`);
  assert.equal((await dealView(dealId)).agentName, agent.name);

  await app.ctx.db.exec(`UPDATE deals SET ${sellerCols().map((c) => `\`${c}\` = ?`).join(', ')} WHERE id = ?`, [...sellerCols().map(() => missing), dealId]);
  await repairOrphanAgents({ db: app.ctx.db, logger: { info() {}, warn() {} } });
  assert.ok((await sellerIds(dealId)).every((v) => v === 0), 'the repair cleared the missing user');
  const kept = await newDeal(agent.id);
  await repairOrphanAgents({ db: app.ctx.db, logger: { info() {}, warn() {} } });
  assert.ok((await sellerIds(kept)).every((v) => v === agent.id), 'the repair leaves deals of existing users alone');
});

test('changing the seller of such a deal to an existing agent still works', async () => {
  const gone = await app.createUser({ role: 'agent' });
  const next = await app.createUser({ role: 'agent' });
  const dealId = await newDeal(gone.id);
  assert.equal((await app.api.del(`/api/users/${gone.id}`, app.adminToken)).status, 200);
  const r = await app.api.put(`/api/deals/${dealId}`, { agentId: next.id }, app.adminToken);
  assert.equal(r.status, 200, r.text);
  assert.equal((await dealView(dealId)).agentName, next.name);
  assert.ok((await sellerIds(dealId)).every((v) => v === next.id));
});
