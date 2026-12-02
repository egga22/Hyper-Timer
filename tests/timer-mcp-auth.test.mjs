import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { Hono } from 'hono';
import { addMcpOAuth } from '../backend/mcp-auth.mjs';

const origin = 'https://timers.example';
const resource = origin + '/mcp';
const authorizationPath = '/mcp/oauth/authorize';
const tokenPath = '/mcp/oauth/token';
const verifier = 'm'.repeat(64);
const redirectUri = 'https://chatgpt.com/connector_platform_oauth_redirect';
const digest = (value, encoding = 'hex') => createHash('sha256').update(value).digest(encoding);

function fixture(client = { clientId: 'chatgpt', clientSecret: 'secret-test', redirectUri }) {
  const app = new Hono();
  const keys = new Map(['timers:write', 'timers:read'].map(scope => {
    const key = `test-${scope}`;
    return [digest(key), { keyHash: digest(key), userId: 'account-1', scope }];
  }));
  const grants = new Map();
  const query = async (sql, params) => {
    let row;
    if (sql.includes('INSERT INTO timer_mcp_oauth_grants')) {
      const [codeHash, keyHash, clientId, callback, scope, codeChallenge] = params;
      if (keys.has(keyHash)) {
        row = { codeHash, keyHash, clientId, callback, scope, codeChallenge };
        grants.set(codeHash, row);
      }
    } else if (sql.includes('UPDATE timer_mcp_oauth_grants')) {
      const [accessHash, refreshHash, clientId, callback, identifier, challengeOrScope] = params;
      const refresh = sql.includes('oauth_grant.refresh_hash = $5');
      row = refresh
        ? [...grants.values()].find(grant => grant.refreshHash === identifier &&
          (!challengeOrScope || challengeOrScope === grant.scope))
        : grants.get(identifier);
      if (!row || row.clientId !== clientId || row.callback !== callback || !keys.has(row.keyHash) ||
          (!refresh && (row.codeChallenge !== challengeOrScope || row.accessHash))) {
        row = null;
      } else {
        row.accessHash = accessHash;
        row.refreshHash = row.scope.includes('offline_access') ? refreshHash : undefined;
      }
    } else if (sql.includes('WHERE access_hash')) {
      const [accessHash, clientId, callback] = params;
      const grant = [...grants.values()].find(item =>
        item.accessHash === accessHash && item.clientId === clientId && item.callback === callback);
      if (grant) row = { key_hash: grant.keyHash, scope: grant.scope };
    } else {
      assert.fail(`Unexpected OAuth query ${sql}`);
    }
    return { rows: row ? [row] : [] };
  };
  const { verifyToken, challenge } = addMcpOAuth(app, {
    pool: { query },
    oauth: { apiUrl: origin, ...client },
    verifyKey: async (key, { hashed = false } = {}) => keys.get(hashed ? key : digest(key)) ?? null
  });
  return { app, keys, grants, challenge, verifyToken };
}

function authorizationParameters(overrides = {}) {
  return new URLSearchParams({
    client_id: 'chatgpt', redirect_uri: redirectUri, resource, response_type: 'code',
    code_challenge: digest(verifier, 'base64url'), code_challenge_method: 'S256',
    state: 'a"><script>alert(1)</script>', scope: 'timers:read offline_access', ...overrides
  });
}

function post(app, path, params, headers = {}) {
  return app.request(origin + path, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(params)
  });
}

function exchange(app, params) {
  return post(app, tokenPath, { client_id: 'chatgpt', client_secret: 'secret-test', resource, ...params });
}

test('MCP OAuth advertises its issuer, safely renders consent, and rejects invalid authorization requests', async () => {
  const { app, grants, challenge } = fixture();
  const metadataPath = '/.well-known/oauth-protected-resource/mcp';
  const metadata = await (await app.request(origin + metadataPath)).json();
  assert.equal(metadata.resource, resource);
  assert.deepEqual(metadata.authorization_servers, [origin]);
  assert.equal(challenge, `Bearer resource_metadata="${origin + metadataPath}"`);
  const issuer = await (await app.request(origin + '/.well-known/oauth-authorization-server')).json();
  assert.deepEqual(issuer.code_challenge_methods_supported, ['S256']);
  assert.equal(issuer.authorization_response_iss_parameter_supported, true);

  const authorize = overrides => app.request(`${origin + authorizationPath}?${authorizationParameters(overrides)}`);
  const page = await authorize();
  assert.equal(page.status, 200);
  assert.match(page.headers.get('Content-Security-Policy'), /frame-ancestors 'none'/);
  assert.equal(page.headers.get('Referrer-Policy'), 'same-origin');
  assert.doesNotMatch(await page.text(), /<script>/);
  assert.equal((await authorize({ redirect_uri: 'https://wrong.example/' })).status, 400);
  const invalid = await authorize({ resource: 'https://wrong.example/mcp' });
  assert.equal(new URL(invalid.headers.get('Location')).searchParams.get('error'), 'invalid_target');
  const consent = authorizationParameters({ decision: 'allow', key: 'test-timers:read', scope: 'timers:write' });
  assert.equal((await post(app, authorizationPath, consent)).status, 403);
  assert.equal((await post(app, authorizationPath, consent, { Origin: origin })).status, 403);
  assert.equal(grants.size, 0);
});

test('MCP OAuth authorization code is bound to PKCE, grants only requested access, and rotates credentials', async () => {
  const { app, keys, grants, verifyToken } = fixture();
  const params = authorizationParameters({ key: 'test-timers:write', decision: 'allow' });
  const approval = await post(app, authorizationPath, params, { Origin: origin });
  assert.equal(approval.status, 303);
  const callback = new URL(approval.headers.get('Location'));
  assert.equal(callback.searchParams.get('state'), params.get('state'));
  assert.equal(callback.searchParams.get('iss'), origin);
  const code = callback.searchParams.get('code');
  assert.ok(grants.has(digest(code)));
  const grant = { grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier };
  assert.equal((await exchange(app, { ...grant, client_secret: 'incorrect' })).status, 401);
  assert.equal((await exchange(app, { ...grant, code_verifier: 'n'.repeat(64) })).status, 400);
  const [first, second] = await Promise.all([exchange(app, grant), exchange(app, grant)]);
  const good = first.ok ? first : second;
  const replay = first.ok ? second : first;
  assert.equal(good.status, 200);
  assert.equal(replay.status, 400);
  const tokens = await good.json();
  assert.equal(tokens.scope, 'timers:read offline_access');
  assert.equal((await verifyToken(tokens.access_token)).scope, 'timers:read');
  const renewal = { grant_type: 'refresh_token', refresh_token: tokens.refresh_token };
  assert.equal((await exchange(app, { ...renewal, scope: 'timers:write offline_access' })).status, 400);
  const replacement = await (await exchange(app, renewal)).json();
  assert.ok(replacement.access_token);
  assert.notEqual(replacement.refresh_token, tokens.refresh_token);
  assert.equal((await exchange(app, renewal)).status, 400);
  assert.equal(await verifyToken(tokens.access_token), null);
  keys.delete(digest('test-timers:write'));
  assert.equal(await verifyToken(replacement.access_token), null);
});

test('ChatGPT can discover and connect through its shared client identity with PKCE', async () => {
  const { app, verifyToken } = fixture({});
  const clientId = 'https://chatgpt.com/oauth/client.json';
  const metadata = await (await app.request(origin + '/.well-known/oauth-authorization-server')).json();
  assert.equal(metadata.client_id_metadata_document_supported, true);
  assert.deepEqual(metadata.token_endpoint_auth_methods_supported, ['none']);
  const params = authorizationParameters({ client_id: clientId, scope: 'timers:write offline_access',
    decision: 'allow', key: 'test-timers:write' });
  const wrongCallback = new URLSearchParams(params);
  wrongCallback.set('redirect_uri', 'https://chatgpt.com/connector/oauth/another-id');
  assert.equal((await post(app, authorizationPath, wrongCallback, { Origin: origin })).status, 400);
  const approved = await post(app, authorizationPath, params, { Origin: origin });
  assert.equal(approved.status, 303);
  const callback = new URL(approved.headers.get('Location'));
  assert.equal(callback.origin + callback.pathname, redirectUri);
  assert.equal(callback.searchParams.get('iss'), origin);
  const grant = { client_id: clientId, resource, redirect_uri: redirectUri,
    grant_type: 'authorization_code', code: callback.searchParams.get('code'), code_verifier: verifier };
  assert.equal((await post(app, tokenPath, { ...grant, client_id: 'https://wrong.example/client.json' })).status, 401);
  assert.equal((await post(app, tokenPath, { ...grant, code_verifier: 'n'.repeat(64) })).status, 400);
  const token = await post(app, tokenPath, grant);
  assert.equal(token.status, 200);
  const access = await token.json();
  assert.equal((await verifyToken(access.access_token)).scope, 'timers:write');
  assert.ok(access.refresh_token);
});
