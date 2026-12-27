import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import worker from '../backend/index.mjs';

const website = 'https://timer.example';
const api = 'https://api.example';
function fixture() {
  const state = { ready: 0, scans: 0, renewals: 0 };
  const DB = {
    prepare(sql) {
      return {
        async first() {
          assert.match(sql, /FROM migration_state/);
          return { ready: state.ready };
        },
        bind() {
          return { async all() {
            if (state.quota) throw new Error('D1_ERROR: exceeded daily row read limit');
            if (sql.includes('FROM migration_state')) return { results: [{ ready: state.ready }], meta: {} };
            if (sql.includes('FROM wheel_gmail_decision_keys')) state.scans++;
            else if (sql.includes('FROM wheel_gmail_connections')) state.renewals++;
            else throw new Error('Unexpected query');
            return { results: [], meta: {} };
          } };
        }
      };
    },
    batch() { throw new Error('Unexpected batch'); },
    exec() { throw new Error('Unexpected exec'); }
  };
  const env = {
    DB, API_URL: api, ALLOWED_ORIGINS: website, BETTER_AUTH_SECRET: crypto.randomUUID(),
    WHEEL_GOOGLE_CLIENT_ID: 'synthetic', WHEEL_GOOGLE_CLIENT_SECRET: 'synthetic',
    WHEEL_GOOGLE_REDIRECT_URI: api + '/api/wheel/callback',
    WHEEL_GMAIL_KEY: Buffer.alloc(32, 9).toString('base64'),
    WHEEL_GMAIL_TOPIC: 'test', WHEEL_PUBSUB_AUDIENCE: api + '/api/wheel/push',
    WHEEL_PUBSUB_SERVICE_ACCOUNT: 'test@example.com'
  };
  return { env, state };
}

test('Worker schedules only run on an active database and renew expiring watches hourly', async () => {
  const { env, state } = fixture();
  const tick = minute => worker.scheduled({ scheduledTime: Date.UTC(2026, 11, 27, 15, minute) }, env);
  await assert.rejects(tick(0), /not ready/);
  assert.equal(state.scans, 0);
  assert.equal(state.renewals, 0);
  state.ready = 1;
  await tick(31);
  assert.equal(state.scans, 1);
  assert.equal(state.renewals, 0);
  await tick(0);
  assert.equal(state.scans, 2);
  assert.equal(state.renewals, 1);
});

test('Worker refuses a missing database, disallowed web origins and unsigned Gmail notifications', async () => {
  const { env, state } = fixture();
  const send = (path, origin = website, method = 'GET') =>
    worker.fetch(new Request(api + path, { headers: { Origin: origin }, method }), env);
  assert.throws(() => worker.fetch(new Request(api), {}), /D1 binding/);
  assert.equal((await send('/account')).status, 503);
  state.ready = 1;
  assert.equal((await send('/account', 'https://untrusted.example')).status, 403);
  assert.equal((await send('/api/wheel/push', website, 'POST')).status, 401);
  assert.equal((await (await send('/.well-known/oauth-authorization-server')).json()).issuer, api);
  state.quota = true;
  const response = await send('/account');
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /Local timers remain available/);
});

test('Both clients use the same Worker with public-only fetch and redirect rejection', () => {
  const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
  const config = JSON.parse(read('backend/wrangler.jsonc'));
  const apiUrl = read('cloud-config.js').match(/HYPER_TIMER_API_URL = '([^']+)'/)[1];
  assert.equal(new URL(apiUrl).hostname.split('.')[0], config.name);
  assert.equal(JSON.parse(read('chatgpt-plugin/mcp.json')).mcpServers['hyper-timer'].url, apiUrl + '/mcp');
  assert.deepEqual(config.triggers.crons, ['* * * * *']);
  assert.equal(config.d1_databases[0].binding, 'DB');
  assert.ok(config.compatibility_flags.includes('global_fetch_strictly_public'));
  assert.ok(config.compatibility_flags.includes('fetch_redirect_error'));
});
