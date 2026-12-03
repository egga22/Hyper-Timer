import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../backend/api.mjs';

const api = 'https://timers.example.test';
const requestId = '9ea5d131-5e04-43ce-96d1-5441022f0549';

function fixture(mcp = {}) {
  const keys = new Map();
  const boards = new Map([
    ['owner', { role_original: 'Owner', revision: 1, timers: [] }],
    ['beta', { role_original: 'Beta Tester', revision: 1, timers: [
      { id: 'beta-only', name: 'Other timer' }, { id: 'beta-wheel', name: 'Beta Wheel', style: 'wheel' }
    ] }],
    ['standard', { role_original: 'Standard', revision: 1, timers: [
      { id: 'retained-wheel', name: 'Previously authorized Wheel', style: 'wheel' }
    ] }]
  ]);
  const pool = {
    async query(sql, [user, ...values] = []) {
      const board = boards.get(user);
      if (sql.startsWith('SELECT role_original FROM timer_accounts')) return { rows: board ? [board] : [] };
      if (sql.includes('migration_state')) return { rows: [{ ready: true }] };
      if (sql.startsWith("SELECT payload->'timers'") || sql.startsWith('SELECT 1 FROM timer_accounts')) return { rows: board ? [board] : [] };
      if (sql.startsWith('SELECT user_id AS')) {
        const key = keys.get(user);
        return { rows: key ? [key] : [] };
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
        const change = JSON.parse(patch);
        if (change.timers) board.timers = change.timers;
        if (change.templates) board.templates = change.templates;
        return { rows: [{ revision: ++board.revision }] };
      }
      throw new Error('Unexpected query');
    }
  };
  const auth = { api: { async getSession({ headers }) {
    const id = headers.get('authorization')?.replace(/^Bearer /, '');
    return boards.has(id) ? { user: { id } } : null;
  } } };
  const app = createApp({ pool, auth, origins: [api], mcp: { apiUrl: api, ...mcp } });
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
  assert.equal((await createKey('signed-out', 'timers:write')).status, 401);
  const standardKey = await createKey('standard', 'timers:write');
  assert.equal(standardKey.status, 201);
  const standard = await connect((await standardKey.json()).key);
  t.after(async () => { await standard.close(); });
  await assert.rejects(connect('owner'), /valid Hyper-Timer connection/);
  const { key } = await (await createKey('owner', 'timers:write')).json();
  const { key: readKey } = await (await createKey('beta', 'timers:read')).json();
  const owner = await connect(key);
  const beta = await connect(readKey);
  t.after(async () => { await Promise.all([owner.close(), beta.close()]); });

  const call = (client, name, args = {}) => client.callTool({ name, arguments: args });
  const { tools } = await owner.listTools();
  assert.equal(tools.find(tool => tool.name === 'delete_timer').annotations.destructiveHint, true);
  assert.equal(tools.find(tool => tool.name === 'list_timers').annotations.readOnlyHint, true);
  assert.equal(tools.find(tool => tool.name === 'create_timer').annotations.readOnlyHint, false);
  const args = { requestId, name: 'Focus', durationSeconds: 120 };
  assert.equal((await call(beta, 'create_timer', args)).isError, true);
  const standardCreated = (await call(standard, 'create_timer', args)).structuredContent;
  const standardChanged = (await call(standard, 'update_timer', {
    id: standardCreated.timer.id, revision: standardCreated.revision, changes: { name: 'Standard focus' }
  })).structuredContent;
  assert.equal(standardChanged.timer.name, 'Standard focus');
  const standardList = (await call(standard, 'list_timers')).structuredContent;
  assert.deepEqual(standardList.timers.map(timer => timer.name), ['Previously authorized Wheel', 'Standard focus']);
  assert.equal((await call(standard, 'get_timer', { id: 'retained-wheel' })).structuredContent.timer.id, 'retained-wheel');
  assert.equal((await call(standard, 'update_timer', {
    id: 'retained-wheel', revision: standardList.revision, changes: { name: 'Renamed' }
  })).structuredContent.timer.name, 'Renamed');
  assert.equal((await call(standard, 'update_wheel_forecast', {
    id: 'retained-wheel', revision: String(boards.get('standard').revision),
    forecast: { version: 1, start: '2026-12-01T00:00:00Z', intervals: [], tailRatePerHour: 1 }
  })).isError, true);
  assert.equal(boards.get('standard').timers[0].name, 'Renamed');
  const created = (await call(owner, 'create_timer', args)).structuredContent;
  assert.equal(created.timer.durationSeconds, 120);
  assert.deepEqual((await call(beta, 'list_timers')).structuredContent.timers.map(timer => timer.id), ['beta-only', 'beta-wheel']);
  assert.equal((await call(beta, 'get_timer', { id: 'beta-wheel' })).structuredContent.timer.name, 'Beta Wheel');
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
  saved.completed = true;
  const readDeadline = async () => (await call(owner, 'get_timer', { id: deadline.timer.id })).structuredContent.timer;
  assert.equal((await readDeadline()).completed, false);
  assert.equal((await call(owner, 'list_timers')).structuredContent.timers.find(timer => timer.id === saved.id).completed, false);
  saved.completed = false;
  saved.targetMs = Date.now() - 1000;
  assert.equal((await readDeadline()).completed, true);
  saved.targetMs = Date.parse(end);
  saved.paused = true;
  saved.pausedAt = Date.now();
  saved.leftWhenPaused = 600_000;
  assert.equal((await readDeadline()).completed, false);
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
  assert.deepEqual((await call(beta, 'list_timers')).structuredContent.timers.map(timer => timer.id), ['beta-only', 'beta-wheel']);
  assert.equal((await call(beta, 'get_timer', { id: 'beta-wheel' })).structuredContent.timer.id, 'beta-wheel');
});

test('OpenAI can verify the server domain without a cloud session or database', async () => {
  const pool = { query() { throw new Error('The challenge route queried the database'); } };
  const path = '/.well-known/openai-apps-challenge';
  const response = await createApp({ pool, origins: [], openaiAppsChallenge: 'exact-challenge-token' }).request(path);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/plain/);
  assert.equal(await response.text(), 'exact-challenge-token');
  const malformed = await createApp({ pool, origins: [], openaiAppsChallenge: 'invalid\ntoken' }).request(path);
  assert.equal(malformed.status, 404);
  assert.equal((await createApp({ pool, origins: [] }).request(path)).status, 404);
});


test('MCP creates and reads Smart and Chance timers with their native settings', async t => {
  let marketReads = 0;
  let feedReads = 0;
  const marketUrl = 'https://api.manifold.markets/v0/market/market-id';
  const { keysApi, connect, boards } = fixture({
    async fetchMarket(url, options) {
      assert.equal(url.href, marketUrl);
      assert.equal(options.redirect, 'error');
      marketReads++;
      return Response.json({ answers: [
        { midpoint: Date.parse('2099-01-04T12:00:00Z'), prob: .25 },
        { midpoint: Date.parse('2099-01-08T12:00:00Z'), prob: .75 }
      ] });
    },
    async prepareRss({ url }) {
      feedReads++;
      return { url, title: '', baseline: ['a'.repeat(64)] };
    }
  });
  const { key } = await (await keysApi('standard', { action: 'create', label: 'Agent', scope: 'timers:write' })).json();
  const client = await connect(key);
  t.after(() => client.close());
  const call = (name, args) => client.callTool({ name, arguments: args });

  const smartArgs = { requestId, name: 'Market deadline', mode: 'smart', smart: { marketUrl } };
  const smart = (await call('create_timer', smartArgs)).structuredContent;
  assert.equal(smart.timer.mode, 'smart');
  assert.equal(smart.timer.target, '2099-01-07T08:00:00.000Z');
  assert.deepEqual(smart.timer.smart, { method: 'manifold', marketUrl });
  assert.equal((await call('create_timer', smartArgs)).structuredContent.revision, smart.revision);
  assert.equal(marketReads, 1);
  assert.equal((await call('get_timer', { id: smart.timer.id })).structuredContent.timer.smart.marketUrl, marketUrl);

  const chanceId = 'da2c90ea-b1ed-490e-8724-3f2b016adc2a';
  const cutoff = new Date(Date.now() + 3 * 3_600_000).toISOString();
  const chanceArgs = { requestId: chanceId, name: 'Announcement', mode: 'chance', chance: {
    cutoff, intervalSeconds: 3600, confirmation: { source: 'rss', url: 'https://example.com/feed' }
  } };
  const created = (await call('create_timer', chanceArgs)).structuredContent;
  const saved = boards.get('standard').timers.find(timer => timer.id === created.timer.id);
  assert.equal(saved.mode, 'datetime');
  assert.equal(saved.style, 'wheel');
  assert.equal(saved.targetMs, Date.parse(cutoff));
  assert.equal(saved.wheel.nextAt, saved.start + 3_600_000);
  assert.equal(saved.wheel.total, 1000);
  assert.deepEqual(saved.wheel.rss.baseline, ['a'.repeat(64)]);
  assert.equal((await call('get_timer', { id: saved.id })).structuredContent.timer.wheel.confirmationSource, 'rss');
  assert.equal((await call('create_timer', chanceArgs)).structuredContent.revision, created.revision);
  assert.equal(feedReads, 1);

  const newId = 'a993366a-30bf-48bb-8081-9d7ac7c1a2fb';
  assert.equal((await call('create_timer', { ...smartArgs, requestId: newId, durationSeconds: 10 })).isError, true);
  assert.equal((await call('create_timer', {
    ...smartArgs, requestId: newId, smart: { marketUrl: 'https://example.com/market' }
  })).isError, true);
  const denied = await call('create_timer', { ...chanceArgs, requestId: newId,
    chance: { ...chanceArgs.chance, confirmation: { source: 'gmail', label: 'Label_42' } }
  });
  assert.match(denied.content[0].text, /Gmail Wheel access required/);
  assert.equal(String(boards.get('standard').revision), created.revision);
});


test('MCP saves editor settings and manages templates and timers on the same account', async t => {
  const { keysApi, connect } = fixture();
  const { key } = await (await keysApi('standard', { action: 'create', label: 'Agent', scope: 'timers:write' })).json();
  const client = await connect(key);
  t.after(() => client.close());
  const call = (name, args) => client.callTool({ name, arguments: args });
  const settings = { style: 'ring', color2: '#ff0000', fullscreenText: 'large',
    loopConfig: { enabled: true }, triggers: [{ type: 'interval', intervalSec: 30, action: 'tts' }] };
  const template = (await call('create_template', { requestId, name: 'Focus preset', durationSeconds: 120, settings })).structuredContent;
  const id = template.template.id;
  assert.equal((await call('list_templates', {})).structuredContent.templates[0].id, id);
  const renamed = (await call('update_template', { id, revision: template.revision, name: 'Focus ring' })).structuredContent;
  assert.equal((await call('get_template', { id })).structuredContent.template.name, 'Focus ring');
  const created = (await call('create_timer', { requestId, name: 'Focus', templateId: id })).structuredContent;
  assert.equal(created.timer.style, 'ring');
  assert.equal(created.timer.durationSeconds, 120);
  assert.equal(created.timer.settings.triggers[0].intervalSec, 30);
  assert.equal(created.timer.settings.fullscreenText, 'large');
  assert.equal(created.timer.looping, true);
  assert.equal((await call('delete_timer', { id: created.timer.id, revision: renamed.revision })).isError, true);
  const deleted = (await call('delete_timer', { id: created.timer.id, revision: created.revision })).structuredContent;
  assert.equal((await call('get_timer', { id: created.timer.id })).isError, true);
  assert.equal((await call('delete_template', { id, revision: deleted.revision })).structuredContent.deletedId, id);
  assert.deepEqual((await call('list_templates', {})).structuredContent.templates, []);

  const partialId = '8bf4b004-3a26-4e92-9e33-a513a0ac404d';
  const partial = (await call('create_template', { requestId: partialId, name: 'Ring only',
    fields: { f_style: 'ring', fullscreenText: 'extra' }
  })).structuredContent;
  const applied = (await call('create_timer', { requestId: partialId, name: 'From partial',
    templateId: partial.template.id, durationSeconds: 90
  })).structuredContent;
  assert.equal(applied.timer.style, 'ring');
  assert.equal(applied.timer.settings.fullscreenText, 'extra');
  assert.equal(applied.timer.durationSeconds, 90);

});
