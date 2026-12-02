import test from 'node:test';
import assert from 'node:assert/strict';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { createOTP } from '@better-auth/utils/otp';
import { base32 } from '@better-auth/utils/base32';
import { createAuth } from '../backend/auth.mjs';
import { createApp } from '../backend/api.mjs';

test('password recovery revokes sessions and preserves optional authenticator protection', async (t) => {
  let resetLink;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const message = JSON.parse(options.body);
    assert.deepEqual(message.to, ['recovery@example.test']);
    resetLink = new URL(message.text.match(/https:\/\/\S+/)[0]);
    return new Response('{}');
  });
  const store = Object.fromEntries(['user', 'account', 'session', 'verification', 'twoFactor', 'rateLimit'].map(name => [name, []]));
  const origin = 'https://hyper-timer.pages.dev';
  const env = { BETTER_AUTH_SECRET: 'test-only-secret-used-for-hypertimer-engineering', API_URL: origin,
    ALLOWED_ORIGINS: origin, PASSWORD_RESET_URL: origin + '/', RESEND_API_KEY: 'test', PASSWORD_RESET_FROM: 'test@example.test' };
  const auth = createAuth(memoryAdapter(store), env);
  const app = createApp({ auth, origins: [origin], signupsEnabled: true,
    pool: { query: async () => ({ rows: [{ ready: true }] }) } });
  let ip = 1;
  const send = (path, body, headers = {}) => app.request(origin + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin,
      'X-Forwarded-For': `192.0.2.${ip++}`, ...headers }, body: JSON.stringify(body)
  });
  const path = '/auth/';
  const email = 'recovery@example.test', password = 'unique-test-password';
  assert.equal((await send(path + 'sign-up/email', { name: 'Test', email, password })).status, 200);
  const login = await send(path + 'sign-in/email', { email, password });
  assert.equal(login.status, 200);
  const authorization = { Authorization: 'Bearer ' + login.headers.get('set-auth-token') };
  const enable = await send(path + 'two-factor/enable', { password }, authorization);
  assert.equal(enable.status, 200);
  const { totpURI, backupCodes } = await enable.json();
  const code = await createOTP(base32.decode(new URL(totpURI).searchParams.get('secret'))).totp();
  const enabled = await send(path + 'two-factor/verify-totp', { code }, authorization);
  assert.equal(enabled.status, 200, await enabled.clone().text());
  const pending = await send(path + 'sign-in/email', { email, password });
  assert.equal((await pending.json()).twoFactorRedirect, true);
  assert.equal(pending.headers.get('set-auth-token'), null);
  const challenge = { 'X-Two-Factor-Challenge': pending.headers.get('X-Two-Factor-Challenge') };
  assert.ok(challenge['X-Two-Factor-Challenge']);
  assert.equal((await send(path + 'two-factor/verify-totp', { code })).ok, false);
  const verified = await send(path + 'two-factor/verify-backup-code', { code: backupCodes[0] }, challenge);
  assert.equal(verified.status, 200, await verified.clone().text());
  assert.ok(verified.headers.get('set-auth-token'));
  assert.equal((await send(path + 'two-factor/verify-backup-code', { code: backupCodes[0] }, challenge)).ok, false);
  assert.equal((await send(path + 'request-password-reset', { email })).status, 200);
  assert.equal(resetLink.origin, origin);
  const token = new URLSearchParams(resetLink.hash.slice(1)).get('resetPassword');
  const newPassword = 'new-unique-password';
  assert.equal((await send(path + 'reset-password', { token, newPassword })).status, 200);
  assert.equal(store.session.length, 0);
  assert.equal((await send(path + 'reset-password', { token, newPassword })).ok, false);
  assert.equal((await send(path + 'sign-in/email', { email, password })).ok, false);
  const fresh = await send(path + 'sign-in/email', { email, password: newPassword });
  assert.equal((await fresh.json()).twoFactorRedirect, true);
  const completed = await send(path + 'two-factor/verify-totp', { code },
    { 'X-Two-Factor-Challenge': fresh.headers.get('X-Two-Factor-Challenge') });
  assert.equal(completed.status, 200);
  const session = { Authorization: 'Bearer ' + completed.headers.get('set-auth-token') };
  assert.equal((await send(path + 'two-factor/disable', { password: newPassword }, session)).status, 200);
  const withoutFactor = await send(path + 'sign-in/email', { email, password: newPassword });
  assert.equal((await withoutFactor.json()).twoFactorRedirect, undefined);
  assert.ok(withoutFactor.headers.get('set-auth-token'));
});
