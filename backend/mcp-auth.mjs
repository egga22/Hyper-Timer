import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

// Pin the published ChatGPT client metadata identity and its stable callback.
const CHATGPT_CLIENT_ID = 'https://chatgpt.com/oauth/client.json';
const CHATGPT_CALLBACK = 'https://chatgpt.com/connector_platform_oauth_redirect';

const AUTHORIZE_PATH = '/mcp/oauth/authorize';
const TOKEN_PATH = '/mcp/oauth/token';
const RESOURCE_METADATA_PATH = '/.well-known/oauth-protected-resource/mcp';
const READ = 'timers:read';
const WRITE = 'timers:write';
const OFFLINE = 'offline_access';
const SCOPES = [READ, WRITE, OFFLINE];
const ACCESS_SECONDS = 3600;
const PKCE_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const PKCE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

const hash = value => createHash('sha256').update(value).digest('hex');
const generateToken = () => randomBytes(32).toString('base64url');
const escapeHtml = value => value.replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[char]);

async function formParameters(request) {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/x-www-form-urlencoded') {
    return null;
  }
  const body = await request.text();
  if (body.length > 16_384) return null;
  const params = new URLSearchParams(body);
  return new Set(params.keys()).size === params.size ? params : null;
}

function oauthError(c, error, description, status = 400) {
  return c.json({ error, error_description: description }, status);
}

export function addMcpOAuth(app, { pool, oauth, verifyKey }) {
  const issuer = new URL(oauth.apiUrl).origin;
  const resource = issuer + '/mcp';
  const resourceMetadata = issuer + RESOURCE_METADATA_PATH;
  const {
    clientId = CHATGPT_CLIENT_ID, clientSecret, redirectUri = CHATGPT_CALLBACK
  } = oauth;
  const chatgptPublicClient = clientId === CHATGPT_CLIENT_ID && redirectUri === CHATGPT_CALLBACK && !clientSecret;
  const callback = redirectUri && new URL(redirectUri);
  if (!clientId || (!chatgptPublicClient && !clientSecret) || callback?.protocol !== 'https:' || callback.hash ||
      callback.username || callback.password) {
    throw new Error('Timer MCP OAuth requires a client ID, secret, and exact HTTPS redirect URI without a fragment');
  }
  const callbackOrigin = callback.origin;
  const challenge = `Bearer resource_metadata="${resourceMetadata}"`;

  const protectedResource = c => c.json({
    resource,
    authorization_servers: [issuer],
    scopes_supported: SCOPES,
    bearer_methods_supported: ['header']
  });
  app.get(RESOURCE_METADATA_PATH, protectedResource);
  app.get('/.well-known/oauth-protected-resource', protectedResource);
  app.get('/.well-known/oauth-authorization-server', c => c.json({
    issuer,
    authorization_response_iss_parameter_supported: true,
    authorization_endpoint: issuer + AUTHORIZE_PATH,
    token_endpoint: issuer + TOKEN_PATH,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    ...(chatgptPublicClient && { client_id_metadata_document_supported: true }),
    token_endpoint_auth_methods_supported: chatgptPublicClient ? ['none'] : ['client_secret_basic', 'client_secret_post'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: SCOPES
  }));

  function authorizationRequest(params) {
    if (!params || new Set(params.keys()).size !== params.size ||
        params.get('client_id') !== clientId || params.get('redirect_uri') !== redirectUri) {
      return null;
    }
    const state = params.get('state');
    const codeChallenge = params.get('code_challenge');
    const scopes = [...new Set((params.get('scope') ?? READ).trim().split(/ +/))];
    const request = { state, codeChallenge, scopes };
    if (state?.length > 1024) return null;
    if (params.get('response_type') !== 'code') return { ...request, error: 'unsupported_response_type' };
    if (params.get('resource') !== resource) return { ...request, error: 'invalid_target' };
    if (params.get('code_challenge_method') !== 'S256' || !PKCE_CHALLENGE.test(codeChallenge ?? '')) {
      return { ...request, error: 'invalid_request' };
    }
    if (scopes.some(scope => !SCOPES.includes(scope)) || !scopes.some(scope => scope === READ || scope === WRITE)) {
      return { ...request, error: 'invalid_scope' };
    }
    return request;
  }

  function redirect(c, request, result) {
    const callback = new URL(redirectUri);
    for (const [key, value] of Object.entries(result)) callback.searchParams.set(key, value);
    if (request.state !== null) callback.searchParams.set('state', request.state);
    callback.searchParams.set('iss', issuer);
    return c.redirect(callback.href, 303);
  }

  function consentPage(c, request, message = '', status = 200) {
    const fields = {
      client_id: clientId,
      redirect_uri: redirectUri,
      resource,
      response_type: 'code',
      code_challenge: request.codeChallenge,
      code_challenge_method: 'S256',
      scope: request.scopes.join(' ')
    };
    if (request.state !== null) fields.state = request.state;
    const hidden = Object.entries(fields)
      .map(([name, value]) => `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`)
      .join('\n');
    const permissions = request.scopes.includes(WRITE) ? 'View, create, update, and delete your cloud timers and templates.'
      : 'View your cloud timers and templates.';
    const duration = request.scopes.includes(OFFLINE)
      ? '<p>This client can renew access while its connection key is valid.</p>' : '';
    c.header('Content-Security-Policy',
      `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${callbackOrigin}; frame-ancestors 'none'; base-uri 'none'`);
    c.header('X-Frame-Options', 'DENY');
    c.header('Referrer-Policy', 'same-origin');
    c.header('Cache-Control', 'no-store');
    return c.html(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect Hyper-Timer</title>
<style>
  body { font: 1rem/1.5 system-ui, sans-serif; color-scheme: light dark; margin: 3rem auto; padding: 0 1rem; max-width: 36rem; }
  input, button { font: inherit; padding: .5rem; } input { display: block; box-sizing: border-box; width: 100%; margin: .5rem 0 1rem; }
</style></head>
<body><main><h1>Connect Hyper-Timer</h1><p>This client is requesting permission to:</p><p><strong>${permissions}</strong></p>
${duration}
<p>Generate a connection key in Hyper-Timer, then paste it here.</p>
${message ? `<p role="alert">${escapeHtml(message)}</p>` : ''}
<form method="post" action="${AUTHORIZE_PATH}" autocomplete="off">
${hidden}
<label for="key">Hyper-Timer connection key</label>
<input id="key" name="key" type="password" maxlength="256" autocomplete="off" required>
<button name="decision" value="allow">Authorize</button>
<button name="decision" value="deny" formnovalidate>Cancel</button>
</form></main></body></html>`, status);
  }

  app.get(AUTHORIZE_PATH, c => {
    const request = authorizationRequest(new URL(c.req.url).searchParams);
    if (!request) return oauthError(c, 'invalid_request', 'Invalid OAuth client or callback.');
    if (request.error) return redirect(c, request, { error: request.error });
    return consentPage(c, request);
  });

  app.post(AUTHORIZE_PATH, async c => {
    if (c.req.header('origin') !== issuer) return oauthError(c, 'invalid_request', 'Invalid consent origin.', 403);
    const params = await formParameters(c.req.raw);
    const request = authorizationRequest(params);
    if (!request) return oauthError(c, 'invalid_request', 'Invalid OAuth client or callback.');
    if (request.error) return redirect(c, request, { error: request.error });
    if (params.get('decision') !== 'allow') return redirect(c, request, { error: 'access_denied' });
    const key = params.get('key')?.trim() ?? '';
    const principal = key && key.length <= 256 ? await verifyKey(key) : null;
    if (!principal || (request.scopes.includes(WRITE) && principal.scope !== WRITE)) {
      return consentPage(c, request, 'Enter an active connection key that allows the requested timer access.', 403);
    }
    const code = generateToken();
    const { rows } = await pool.query(`INSERT INTO timer_mcp_oauth_grants
      (code_hash, key_hash, client_id, redirect_uri, scope, code_challenge, expires_at)
      SELECT $1, key_hash, $3, $4, $5, $6, now() + interval '5 minutes'
      FROM timer_mcp_keys WHERE key_hash = $2 AND expires_at > now()
      RETURNING code_hash`,
    [hash(code), principal.keyHash, clientId, redirectUri, request.scopes.join(' '), request.codeChallenge]);
    if (!rows.length) return consentPage(c, request, 'This connection key has expired or been revoked.', 403);
    return redirect(c, request, { code });
  });

  function authenticateClient(c, params) {
    let id = params.get('client_id');
    let secret = params.get('client_secret');
    const authorization = c.req.header('authorization');
    if (chatgptPublicClient) return id === clientId && secret === null && !authorization;
    if (authorization) {
      const match = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(authorization);
      if (!match || id !== null || secret !== null) return false;
      try {
        const credentials = Buffer.from(match[1], 'base64').toString('utf8');
        const separator = credentials.indexOf(':');
        if (separator < 0) return false;
        id = decodeURIComponent(credentials.slice(0, separator).replace(/\+/g, ' '));
        secret = decodeURIComponent(credentials.slice(separator + 1).replace(/\+/g, ' '));
      } catch { return false; }
    }
    return id === clientId && secret !== null &&
      timingSafeEqual(Buffer.from(hash(secret), 'hex'), Buffer.from(hash(clientSecret), 'hex'));
  }

  app.post(TOKEN_PATH, async c => {
    c.header('Cache-Control', 'no-store');
    c.header('Pragma', 'no-cache');
    const params = await formParameters(c.req.raw);
    if (!params) return oauthError(c, 'invalid_request', 'Expected form-encoded OAuth parameters.');
    if (!authenticateClient(c, params)) {
      if (!chatgptPublicClient) c.header('WWW-Authenticate', 'Basic realm="Hyper-Timer"');
      return oauthError(c, 'invalid_client', 'Invalid OAuth client credentials.', 401);
    }
    const grantType = params.get('grant_type');
    if (grantType !== 'authorization_code' && grantType !== 'refresh_token') {
      return oauthError(c, 'unsupported_grant_type', 'Use the authorization code or refresh token grant.');
    }
    const target = params.get('resource');
    if (target !== resource && (target !== null || grantType === 'authorization_code')) {
      return oauthError(c, 'invalid_target', 'Select the Hyper-Timer MCP resource.');
    }

    const accessToken = generateToken();
    const refreshToken = generateToken();
    const credentialHashes = [hash(accessToken), hash(refreshToken), clientId, redirectUri];
    const offlineCheck = pool.d1 ? "instr(' ' || oauth_grant.scope || ' ', ' ' || $7 || ' ') > 0" : "$7 = ANY (string_to_array(oauth_grant.scope, ' '))";
    const returning = pool.d1 ? 'scope' : 'oauth_grant.scope';
    const tokenUpdate = `UPDATE timer_mcp_oauth_grants AS oauth_grant
      SET access_hash = $1, access_expires_at = now() + interval '1 hour',
        refresh_hash = CASE WHEN ${offlineCheck} THEN $2 END,
        refresh_expires_at = CASE WHEN ${offlineCheck} THEN now() + interval '30 days' END
      FROM timer_mcp_keys AS connection
      WHERE oauth_grant.key_hash = connection.key_hash AND connection.expires_at > now()
        AND oauth_grant.client_id = $3 AND oauth_grant.redirect_uri = $4`;
    let rows;
    if (grantType === 'authorization_code') {
      const code = params.get('code') ?? '';
      const verifier = params.get('code_verifier') ?? '';
      if (!PKCE_CHALLENGE.test(code) || !PKCE_VERIFIER.test(verifier) || params.get('redirect_uri') !== redirectUri) {
        return oauthError(c, 'invalid_grant', 'Invalid authorization code, PKCE verifier, or callback.');
      }
      const codeChallenge = createHash('sha256').update(verifier).digest('base64url');
      ({ rows } = await pool.query(`${tokenUpdate}
          AND oauth_grant.code_hash = $5 AND oauth_grant.code_challenge = $6
          AND oauth_grant.access_hash IS NULL AND oauth_grant.expires_at > now()
        RETURNING ${returning}`, [...credentialHashes, hash(code), codeChallenge, OFFLINE]));
    } else {
      const refresh = params.get('refresh_token') ?? '';
      if (!PKCE_CHALLENGE.test(refresh)) return oauthError(c, 'invalid_grant', 'Invalid refresh token.');
      const requestedScopes = params.get('scope');
      ({ rows } = await pool.query(`${tokenUpdate}
          AND oauth_grant.refresh_hash = $5 AND oauth_grant.refresh_expires_at > now()
          AND ${pool.d1 ? `($6 IS NULL OR (
            NOT EXISTS (SELECT value FROM json_each($6) EXCEPT SELECT value FROM json_each('["'||replace(oauth_grant.scope,' ','","')||'"]'))
            AND NOT EXISTS (SELECT value FROM json_each('["'||replace(oauth_grant.scope,' ','","')||'"]') EXCEPT SELECT value FROM json_each($6))))` :
            `($6::text IS NULL OR string_to_array($6, ' ') @> string_to_array(oauth_grant.scope, ' ')
            AND string_to_array($6, ' ') <@ string_to_array(oauth_grant.scope, ' '))`}
        RETURNING ${returning}`, [...credentialHashes, hash(refresh), pool.d1 && requestedScopes!==null ? JSON.stringify(requestedScopes.split(' ')) : requestedScopes, OFFLINE]));
    }
    if (!rows.length) return oauthError(c, 'invalid_grant', 'Invalid, expired, or already used OAuth credential.');
    const scope = rows[0].scope;
    return c.json({
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: ACCESS_SECONDS,
      scope,
      ...(scope.split(' ').includes(OFFLINE) ? { refresh_token: refreshToken } : {})
    });
  });

  return {
    challenge,
    async verifyToken(token) {
      if (typeof token !== 'string' || !PKCE_CHALLENGE.test(token)) return null;
      const { rows } = await pool.query(`SELECT key_hash, scope FROM timer_mcp_oauth_grants
        WHERE access_hash = $1 AND access_expires_at > now() AND client_id = $2 AND redirect_uri = $3`,
      [hash(token), clientId, redirectUri]);
      const grant = rows[0];
      if (!grant) return null;
      const principal = await verifyKey(grant.key_hash, { hashed: true });
      if (!principal) return null;
      const mayWrite = principal.scope === WRITE && grant.scope.split(' ').includes(WRITE);
      return { ...principal, scope: mayWrite ? WRITE : READ };
    }
  };
}
