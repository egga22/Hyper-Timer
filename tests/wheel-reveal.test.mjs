import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Hono } from 'hono';
import { addWheelReveal } from '../backend/wheel-reveal.mjs';

test('Wheel reveal shares the winning result and timestamp across devices', async () => {
  const at = Date.now() - 100;
  const wheel = { nextAt: at, startedAt: at - 5000, cutoff: at + 5000, label: 'Label_1',
    anchor: at - 5000, interval: 5000, schedule: '' };
  const headers = { Authorization: 'Bearer session', 'Content-Type': 'application/json' };
  const auth = { api: { getSession: ({ headers }) => headers.has('Authorization') ? { user: { id: 'account' } } : null } };
  let record;
  const pool = { async query(sql, [user, id, spin, trigger, earliest, buffer]) {
    assert.equal(user, 'account');
    if (id !== 'wheel') return { rows: [] };
    if (sql.startsWith('SELECT')) return { rows: [{ wheel, role_original: 'Owner', reveal: record }] };
    assert.equal(buffer, 600);
    if (record?.trigger !== trigger) record = { at: spin, trigger, earliest, revealAt: Date.now() + buffer };
    return { rows: [{ reveal: record }] };
  } };
  const app = new Hono();
  addWheelReveal(app, { pool, auth });
  let checks = 0;
  app.post('/api/wheel/matches', async c => {
    assert.equal(c.req.header('Authorization'), 'Bearer session');
    const since = checks < 2 ? wheel.startedAt : at - 50;
    assert.deepEqual(await c.req.json(), { label: wheel.label, since, cutoff: wheel.cutoff });
    const check = checks++;
    if (check === 0) await new Promise(resolve => setTimeout(resolve, 25));
    return c.json({ earliest: check === 0 ? at : null });
  });
  const send = (body, authenticated = true) => app.request('/api/wheel/reveal', {
    method: 'POST', headers: authenticated ? headers : {}, body: JSON.stringify({ id: 'wheel', at, ...body })
  });
  assert.equal((await send({}, false)).status, 401);
  assert.equal((await send({ id: 'missing' })).status, 404);
  assert.equal((await send({ at: at + 1 })).status, 409);
  assert.deepEqual(await (await send({ readOnly: true })).json(), { reveal: null });
  const results = await Promise.all([send(), send()].map(async response => (await response).json()));
  assert.deepEqual(results, [{ reveal: record }, { reveal: record }]);
  assert.equal(record.earliest, null);
  assert.deepEqual(await (await send({ readOnly: true })).json(), { reveal: record });
  assert.equal(checks, 2);
  assert.equal((await send({ continuedSince: wheel.startedAt - 1 })).status, 400);
  assert.deepEqual(await (await send({ continuedSince: at - 50, readOnly: true })).json(), { reveal: null });
  assert.equal((await send({ continuedSince: at - 50 })).status, 200);
  assert.equal(checks, 3);
});
