import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { addWheelGmail } from '../backend/wheel-gmail.mjs';

const googleOrigin = 'https://api.example.test';
const webOrigin = 'https://timer.example.test';
const state = 'w'.repeat(43);

test('Wheel OAuth uses a per-session flow, PKCE, and an origin-checked binding', async () => {
  const app = new Hono();
  const calls = [];
  const pool = { query: async (sql, values) => {
    calls.push({ sql, values });
    if (sql.startsWith('SELECT role')) return { rows: [{ role_original: values[0] === 'owner' ? 'Owner' : 'Standard' }] };
    return { rows: [] };
  } };
  const auth = { api: { getSession: async ({ headers }) => {
    const id = headers.get('authorization');
    return id ? { user: { id } } : null;
  } } };
  addWheelGmail(app, { pool, auth, origins: [webOrigin], env: {
    WHEEL_GOOGLE_CLIENT_ID: 'client-id',
    WHEEL_GOOGLE_CLIENT_SECRET: 'synthetic-secret',
    WHEEL_GOOGLE_REDIRECT_URI: googleOrigin + '/api/wheel/callback',
    WHEEL_GMAIL_KEY: Buffer.alloc(32, 9).toString('base64')
  } });

  assert.equal((await app.request('/api/wheel/labels')).status, 401);
  assert.equal((await app.request('/api/wheel/labels', { headers: { authorization: 'standard' } })).status, 403);
  const response = await app.request('/api/wheel/connect?state=' + state, { method: 'POST', headers: { authorization: 'owner' } });
  assert.equal(response.status, 200);
  const { url, bind } = await response.json();
  assert.equal(new URL(url).searchParams.get('code_challenge_method'), 'S256');
  assert.equal(new URL(url).searchParams.get('scope'), 'https://www.googleapis.com/auth/gmail.metadata');
  assert.equal(new URL(url).searchParams.has('client_secret'), false);
  assert.equal(calls.at(-1).values[1], 'owner');
  assert.notEqual(calls.at(-1).values[0], state);

  assert.equal((await app.request(bind, { method: 'POST', body: new URLSearchParams({ state, url }) })).status, 403);
  const bound = await app.request(bind, { method: 'POST', headers: { origin: webOrigin }, body: new URLSearchParams({ state, url }) });
  assert.equal(bound.status, 303);
  assert.match(bound.headers.get('set-cookie'), /Secure; HttpOnly; Path=\/; SameSite=Lax/);
  assert.equal((await app.request('/api/wheel/callback?state=' + state + '&code=example')).status, 400);
});

test('AI Gmail access explicitly requests read-only consent', async () => {
  const app = new Hono();
  addWheelGmail(app, {
    pool: { query: async sql => ({ rows: sql.startsWith('SELECT role') ? [{ role_original: 'Beta Tester' }] : [] }) },
    auth: { api: { getSession: async () => ({ user: { id: 'beta' } }) } },
    origins: [webOrigin],
    env: {
      WHEEL_GOOGLE_CLIENT_ID: 'client-id', WHEEL_GOOGLE_CLIENT_SECRET: 'synthetic-secret',
      WHEEL_GOOGLE_REDIRECT_URI: googleOrigin + '/api/wheel/callback',
      WHEEL_GMAIL_KEY: Buffer.alloc(32, 9).toString('base64')
    }
  });
  const response = await app.request('/api/wheel/connect?read=true&state=' + state, { method: 'POST' });
  assert.equal(response.status, 200);
  const { url } = await response.json();
  assert.equal(new URL(url).searchParams.get('scope'), 'https://www.googleapis.com/auth/gmail.readonly');
});
