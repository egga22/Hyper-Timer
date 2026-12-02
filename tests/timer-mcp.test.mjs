import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../backend/api.mjs';

const api = 'https://timers.example.test';
const requestId = '9ea5d131-5e04-43ce-96d1-5441022f0549';

function fixture() {
  const keys = new Map();
  const boards = new Map([
    ['owner', { role_original: 'Owner', revision: 1, timers: [] }],
    ['beta', { role_original: 'Beta Tester', revision: 1, timers: [{ id: 'beta-only', name: 'Other timer' }] }],
    ['standard', { role_original: 'Standard', revision: 1, timers: [] }]
  ]);
  const pool = {
    async query(sql, [user, ...values] = []) {
      const board = boards.get(user);
      if (sql.includes('migration_state')) return { rows: [{ ready: true }] };
      if (sql.startsWith('SELECT role_original')) return { rows: board ? [board] : [] };
      if (sql.startsWith('SELECT k.user_id')) {
        const key = keys.get(user);
        return { rows: key ? [{ ...key, role_original: boards.get(key.userId).role_original }] : [] };
      }
      if (sql.startsWith('INSERT INTO timer_mcp_keys')) {
        const [hash, userId, label, scope] = values;
        keys.set(hash, { id: user, userId, label, scope });
        return { rows: [] };
      }
      if (sql.startsWith('DELETE FROM timer_mcp_keys')) {
        for (const [hash, key] of keys) {
          if (key.userId === user && key.id === values[0]) keys.delete(hash);
        }
        return { rows: [] };
      }
      if (sql.startsWith('SELECT id, label, scope')) {
        return { rows: [...keys.values()].filter(key => key.userId === user)
          .map(({ id, label, scope }) => ({ id, label, scope })) };
      }
      if (sql.startsWith('UPDATE timer_accounts')) {
        const [patch, revision, hash] = values;
        if (String(board.revision) !== revision || keys.get(hash)?.userId !== user) return { rows: [] };
        board.timers = JSON.parse(patch).timers;
        return { rows: [{ revision: ++board.revision }] };
      }
      throw new Error('Unexpected query');
    }
  };
  const auth = { api: { async getSession({ headers }) {
    const id = headers.get('authorization')?.replace(/^Bearer /, '');
    return boards.has(id) ? { user: { id } } : null;
  } } };
  const app = createApp({ pool, auth, origins: [api], mcp: { apiUrl: api } });
  const keysApi = (user, body) => app.request(api + '/api/mcp/keys', {
    method: body ? 'POST' : 'GET',
    headers: { authorization: 'Bearer ' + user, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  async function connect(key) {
    const client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(api + '/mcp'), {
      fetch: (input, init) => app.request(input, init),
      requestInit: { headers: { authorization: 'Bearer ' + key } }
    }));
    return client;
  }
  return { keysApi, connect, boards };
}

test('MCP credentials isolate boards and support scoped, revision-checked timer changes', async t => {
  const { keysApi, connect, boards } = fixture();
  const createKey = (account, scope) => keysApi(account, { action: 'create', label: 'Agent', scope });
  assert.equal((await createKey('standard', 'timers:write')).status, 403);
  await assert.rejects(connect('owner'), /valid Hyper-Timer connection/);
  const { key } = await (await createKey('owner', 'timers:write')).json();
  const { key: readKey } = await (await createKey('beta', 'timers:read')).json();
  const owner = await connect(key);
  const beta = await connect(readKey);
  t.after(async () => { await Promise.all([owner.close(), beta.close()]); });

  const call = (client, name, args = {}) => client.callTool({ name, arguments: args });
  const { tools } = await owner.listTools();
  assert.equal(tools.length, 5);
  assert.equal(tools.find(tool => tool.name === 'list_timers').annotations.readOnlyHint, true);
  assert.equal(tools.find(tool => tool.name === 'create_timer').annotations.readOnlyHint, false);
  const args = { requestId, name: 'Focus', durationSeconds: 120 };
  assert.equal((await call(beta, 'create_timer', args)).isError, true);
  const created = (await call(owner, 'create_timer', args)).structuredContent;
  assert.equal(created.timer.durationSeconds, 120);
  assert.deepEqual((await call(beta, 'list_timers')).structuredContent.timers.map(timer => timer.id), ['beta-only']);
  assert.equal((await call(beta, 'get_timer', { id: created.timer.id })).isError, true);
  assert.equal((await call(owner, 'create_timer', args)).structuredContent.revision, created.revision);

  const edit = { id: created.timer.id, revision: created.revision, changes: { name: 'Deep focus' } };
  const revised = (await call(owner, 'update_timer', edit)).structuredContent;
  assert.equal(revised.timer.name, 'Deep focus');
  assert.equal(revised.timer.start, created.timer.start);
  assert.equal((await call(owner, 'update_timer', edit)).isError, true);
  assert.equal(boards.get('owner').timers.length, 1);
  const end = new Date(Date.now() + 600_000).toISOString();
  const deadline = (await call(owner, 'create_timer', {
    requestId: 'da2c90ea-b1ed-490e-8724-3f2b016adc2a', name: 'Deadline', target: end
  })).structuredContent;
  const saved = boards.get('owner').timers[1];
  saved.paused = true;
  saved.pausedAt = Date.now();
  saved.leftWhenPaused = 600_000;
  const extended = new Date(saved.pausedAt + 900_000).toISOString();
  await call(owner, 'update_timer', {
    id: deadline.timer.id, revision: deadline.revision, changes: { target: extended }
  });
  assert.equal(boards.get('owner').timers[1].leftWhenPaused, 900_000);

  const listing = await (await keysApi('owner')).json();
  assert.equal(listing.keys.length, 1);
  assert.equal(JSON.stringify(listing).includes(key), false);
  const action = { action: 'revoke', id: listing.keys[0].id };
  await keysApi('beta', action);
  assert.ok((await call(owner, 'list_timers')).structuredContent);
  await keysApi('owner', action);
  await assert.rejects(call(owner, 'list_timers'), /valid Hyper-Timer connection/);
  boards.get('beta').role_original = 'Standard';
  await assert.rejects(call(beta, 'list_timers'), /valid Hyper-Timer connection/);
});
