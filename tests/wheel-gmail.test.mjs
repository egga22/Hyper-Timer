import { createHash } from 'node:crypto';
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

test('saved credentials are encrypted and the scheduler stores a match without a browser session', async () => {
  const app = new Hono();
  const apiKey = 'synthetic-key-for-timer-one';
  const schedulerToken = 'x'.repeat(48);
  const at = Date.now() - 1000;
  const wheel = {
    startedAt: at - 10_000, cutoff: at + 60_000,
    gmailDecision: { label: 'Label_1', model: 'gpt-4.1-mini', prompt: 'A game announcement' }
  };
  let connection;
  let saved;
  let openaiCalls = 0;
  const pool = { async query(sql, values) {
    if (sql.startsWith('SELECT role')) return { rows: [{ role_original: 'Owner' }] };
    if (sql.startsWith('DELETE FROM wheel_gmail_oauth')) {
      return { rows: [{ user_id: 'owner', verifier: 'verifier', read_messages: true }] };
    }
    if (sql.startsWith('INSERT INTO wheel_gmail_connections')) {
      const [user_id, refresh_ciphertext, gmail_address, read_messages] = values;
      connection = { user_id, refresh_ciphertext, gmail_address, read_messages };
      return { rows: [] };
    }
    if (sql.startsWith('INSERT INTO wheel_gmail_decision_keys')) {
      const [user_id, timer_id, ciphertext] = values;
      assert.notEqual(ciphertext, apiKey);
      assert.equal(Buffer.from(ciphertext, 'base64').length, Buffer.byteLength(apiKey) + 28);
      saved = { user_id, timer_id, ciphertext };
      return { rowCount: 1 };
    }
    if (sql.startsWith('SELECT ciphertext')) {
      return { rows: saved?.user_id === values[0] && saved.timer_id === values[1] ? [saved] : [] };
    }
    if (sql.startsWith('WITH due')) return { rows: [{ ...connection, ...saved, wheel }] };
    if (sql.startsWith('SELECT message_id, email, embedding')) {
      return { rows: [{
        message_id: 'historical', email: { from: '', subject: 'Old game announcement', body: '' },
        embedding: Array(1536).fill(.01), interesting: true, revision: 'first'
      }] };
    }
    if (sql.startsWith('UPDATE wheel_gmail_decision_keys')) {
      assert.deepEqual(values.slice(0, 3), ['owner', 'one', saved.ciphertext]);
      saved.match_trigger = values[3];
      saved.match_at = values[4];
      return { rows: [saved] };
    }
    if (sql.startsWith('SELECT refresh_ciphertext') || sql.startsWith('SELECT read_messages')) return { rows: [connection] };
    if (sql.startsWith('DELETE FROM wheel_gmail_decision_keys')) {
      if (saved?.user_id === values[0] && saved.timer_id === values[1]) saved = undefined;
      return { rows: [] };
    }
    assert.fail(sql);
  } };
  const fetcher = async (url, options) => {
    if (String(url).includes('oauth2.googleapis.com/token')) {
      return Response.json({ access_token: 'access', refresh_token: 'refresh', scope: 'https://www.googleapis.com/auth/gmail.readonly' });
    }
    if (String(url).endsWith('/profile')) return Response.json({ emailAddress: 'owner@example.test' });
    if (String(url).includes('/messages?')) {
      const q = new URL(url).searchParams.get('q');
      const messages = [{ id: 'candidate', threadId: 'conversation' }];
      if (q.includes('-in:sent')) messages.push({ id: 'outgoing' });
      return Response.json({ messages });
    }
    if (String(url).includes('format=metadata')) return Response.json({ internalDate: String(at) });
    if (String(url).includes('/messages/outgoing?')) return Response.json({ labelIds: ['SENT'], internalDate: String(at) });
    if (String(url).includes('format=full')) return Response.json({
      labelIds: ['Label_1'], internalDate: String(at), snippet: 'New game',
      payload: { mimeType: 'text/plain', body: { data: Buffer.from('Hello!\n\nNew game').toString('base64url') } }
    });
    assert.equal(options.headers.Authorization, 'Bearer ' + apiKey);
    openaiCalls++;
    if (String(url).endsWith('/embeddings')) return Response.json({ data: [{ embedding: Array(1536).fill(.01) }] });
    return Response.json({ status: 'completed', output: [{ content: [{ type: 'output_text', text: '{"interesting":true}' }] }] });
  };
  addWheelGmail(app, { pool, fetcher, origins: [webOrigin], env: {
    WHEEL_GOOGLE_CLIENT_ID: 'client', WHEEL_GOOGLE_CLIENT_SECRET: 'secret',
    WHEEL_GOOGLE_REDIRECT_URI: googleOrigin + '/api/wheel/callback',
    WHEEL_GMAIL_KEY: Buffer.alloc(32, 9).toString('base64'), WHEEL_BACKGROUND_TOKEN: schedulerToken
  }, auth: { api: { getSession: async ({ headers }) => {
    const id = headers.get('authorization');
    return id ? { user: { id } } : null;
  } } } });
  const post = (path, body, user) => app.request('/api/wheel/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(user ? { authorization: user } : {}) },
    body: JSON.stringify(body)
  });
  const hash = createHash('sha256').update(state).digest('hex');
  assert.equal((await app.request('/api/wheel/callback?code=code&state=' + state, {
    headers: { cookie: '__Host-wheel-oauth=' + hash }
  })).status, 200);
  assert.deepEqual(await (await post('decision-key', { timerId: 'one', apiKey }, 'owner')).json(), { configured: true });
  assert.deepEqual(await (await post('decision-key', { timerId: 'one' }, 'another-user')).json(), { configured: false });
  assert.deepEqual(await (await post('decision-key', { timerId: 'two' }, 'owner')).json(), { configured: false });
  assert.equal((await post('background/wrong', {})).status, 404);
  assert.equal((await post('background/' + schedulerToken, {})).status, 403);
  const background = await app.request('/api/wheel/background/' + schedulerToken, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-neon-trigger-invocation-id': 'scheduled' },
    body: JSON.stringify({
      version: 1, invocation_id: 'scheduled', trigger: { id: 't', name: 'test', type: 'schedule' },
      data: { scheduled_at: new Date().toISOString() }
    })
  });
  assert.deepEqual(await background.json(), { checked: 1, failed: 0 });
  assert.equal(saved.match_at, at);
  const matches = await post('matches', {
    timerId: 'one', label: 'Label_1', decision: wheel.gmailDecision, since: wheel.startedAt, cutoff: wheel.cutoff
  }, 'owner');
  assert.deepEqual(await matches.json(), { earliest: at });
  assert.equal(openaiCalls, 2);
  const verifier = 'v'.repeat(43);
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const grantResponse = await post('mail-review-grant', { challenge }, 'owner');
  assert.equal(grantResponse.status, 200);
  const { grant } = await grantResponse.json();
  assert.match(grant, /^[\w-]+$/);
  const review = (proof, origin) => app.request('/api/mail-review/messages', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + grant, Origin: origin },
    body: JSON.stringify({ verifier: proof })
  });
  const site = 'https://mail-review-deck.egga22.chatgpt.site';
  assert.equal((await review(verifier, 'https://unrelated.example')).status, 403);
  assert.equal((await review('w'.repeat(43), site)).status, 401);
  assert.deepEqual(await (await review(verifier, site)).json(), {
    emails: [{ id: 'gmail:candidate', messageId: '', from: '', subject: '', body: 'Hello!\n\nNew game',
      bodyFormat: 'text', threadId: 'conversation', received: true, at, rating: null }],
    mailbox: 'owner@example.test',
    next: null
  });
  assert.deepEqual(await (await post('decision-key', { timerId: 'one', apiKey: null }, 'owner')).json(), { configured: false });
});
