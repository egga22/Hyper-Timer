import { createRemoteJWKSet, jwtVerify } from 'jose';
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const googleKeys = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));
const SCOPE = 'https://www.googleapis.com/auth/gmail.metadata';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const API_URL = 'https://gmail.googleapis.com/gmail/v1/users/me';
const stateHash = state => createHash('sha256').update(state).digest('hex');

function seal(value, key, userId) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(userId));
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64');
}

function unseal(value, key, userId) {
  const bytes = Buffer.from(value, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
  decipher.setAuthTag(bytes.subarray(12, 28));
  decipher.setAAD(Buffer.from(userId));
  return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
}

export function isWheelRole(role) {
  return typeof role === 'string' && ['owner', 'beta tester'].includes(role.trim().toLowerCase());
}

function labelId(value) {
  return typeof value === 'string' && /^Label_[A-Za-z0-9_-]{1,100}$/.test(value);
}

export function addWheelGmail(app, { pool, auth, origins, env = process.env, fetcher = fetch }) {
  const id = env.WHEEL_GOOGLE_CLIENT_ID;
  const secret = env.WHEEL_GOOGLE_CLIENT_SECRET;
  const callback = env.WHEEL_GOOGLE_REDIRECT_URI;
  const topic = env.WHEEL_GMAIL_TOPIC;
  const pushAudience = env.WHEEL_PUBSUB_AUDIENCE;
  const pushAccount = env.WHEEL_PUBSUB_SERVICE_ACCOUNT;
  const pushEnabled = !!(topic && pushAudience && pushAccount);
  const key = Buffer.from(env.WHEEL_GMAIL_KEY || '', 'base64');
  const configured = !!(id && secret && callback?.startsWith('https://') && key.length === 32);
  const fail = (c, code, message) => c.json({ error: message }, code);

  async function userAllowed(userId) {
    const { rows } = await pool.query('SELECT role_original FROM timer_accounts WHERE user_id = $1', [userId]);
    return isWheelRole(rows[0]?.role_original);
  }

  async function token(parameters) {
    const response = await fetcher(TOKEN_URL, {
      method: 'POST', body: new URLSearchParams({ client_id: id, client_secret: secret, ...parameters }),
      signal: AbortSignal.timeout(10000)
    });
    const result = await response.json();
    if (!response.ok) throw new Error('Gmail needs to be reconnected.');
    return result;
  }

  async function gmail(path, access) {
    const response = await fetcher(API_URL + path, {
      headers: { Authorization: `Bearer ${access}` }, signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) throw new Error('Gmail could not verify the selected label.');
    return response.json();
  }

  async function list(access, label, size, page) {
    const parameters = new URLSearchParams({ labelIds: label, maxResults: String(size) });
    if (page) parameters.set('pageToken', page);
    return gmail('/messages?' + parameters, access);
  }

  async function metadata(access, message, headers = false) {
    const fields = headers ? 'internalDate,payload(headers)' : 'internalDate';
    const parameters = new URLSearchParams({ format: 'metadata', fields });
    if (headers) {
      parameters.append('metadataHeaders', 'From');
      parameters.append('metadataHeaders', 'Subject');
    }
    const data = await gmail('/messages/' + encodeURIComponent(message.id) + '?' + parameters, access);
    const at = Number(data.internalDate);
    if (!Number.isSafeInteger(at)) throw new Error('Gmail returned an invalid message date.');
    if (!headers) return at;
    const header = name => data.payload?.headers?.find(item => item.name.toLowerCase() === name)?.value || '';
    return { at, from: header('from'), subject: header('subject') };
  }

  async function watch(access, userId) {
    const response = await fetcher(API_URL + '/watch', {
      method: 'POST', headers: { Authorization: `Bearer ${access}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ topicName: topic }), signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) throw new Error('Gmail push could not be configured.');
    const data = await response.json();
    const expiration = Number(data.expiration);
    if (!Number.isSafeInteger(expiration)) throw new Error('Invalid Gmail watch expiration.');
    await pool.query('UPDATE wheel_gmail_connections SET watch_expires_at = $2 WHERE user_id = $1', [userId, expiration]);
  }

  app.post('/api/wheel/push', async c => {
    if (!pushEnabled) return c.body(null, 404);
    try {
      const credential = c.req.header('authorization')?.match(/^Bearer (\S+)$/)?.[1];
      if (!credential) return c.body(null, 401);
      const { payload } = await jwtVerify(credential, googleKeys, {
        issuer: ['https://accounts.google.com', 'accounts.google.com'],
        audience: pushAudience, algorithms: ['RS256'], requiredClaims: ['iat', 'exp']
      });
      if (payload.email !== pushAccount || payload.email_verified !== true) return c.body(null, 403);
    } catch { return c.body(null, 403); }
    let change;
    try {
      const { message } = await c.req.json();
      change = JSON.parse(Buffer.from(message.data, 'base64').toString());
      if (typeof change.emailAddress !== 'string' || !/^\d{1,24}$/.test(String(change.historyId))) return c.body(null, 400);
    } catch { return c.body(null, 400); }
    await pool.query(`UPDATE wheel_gmail_connections SET history_signal = $2::numeric
      WHERE gmail_address = $1 AND (history_signal IS NULL OR history_signal < $2::numeric)`,
    [change.emailAddress.toLowerCase(), String(change.historyId)]);
    return c.body(null, 204);
  });

  app.post('/api/wheel/renew', async c => {
    const renewalKey = env.WHEEL_RENEWAL_KEY;
    const correct = renewalKey && renewalKey.length >= 32 &&
      timingSafeEqual(Buffer.from(stateHash(c.req.header('authorization') || '')),
        Buffer.from(stateHash(`Bearer ${renewalKey}`)));
    if (!configured || !pushEnabled || !correct) return c.body(null, 403);
    const { rows } = await pool.query(`SELECT c.user_id, c.refresh_ciphertext
      FROM wheel_gmail_connections c JOIN timer_accounts a ON c.user_id = a.user_id
      WHERE lower(trim(a.role_original #>> '{}')) IN ('owner', 'beta tester')
        AND coalesce(c.watch_expires_at, 0) < $1
      ORDER BY coalesce(c.watch_expires_at, 0) LIMIT 25`, [Date.now() + 2 * 86400000]);
    const results = await Promise.allSettled(rows.map(async row => {
      const refresh = unseal(row.refresh_ciphertext, key, row.user_id);
      const access = (await token({ grant_type: 'refresh_token', refresh_token: refresh })).access_token;
      await watch(access, row.user_id);
    }));
    return c.json({ renewed: results.filter(result => result.status === 'fulfilled').length,
      needsAttention: results.filter(result => result.status === 'rejected').length });
  });

  app.get('/api/wheel/callback', async c => {
    if (!configured) return c.text('Gmail setup is incomplete.', 503);
    const state = c.req.query('state');
    const code = c.req.query('code');
    const cookie = c.req.header('cookie')?.match(/(?:^|;\s*)__Host-wheel-oauth=([A-Za-z0-9_-]+)(?:;|$)/)?.[1];
    if (!state || !code || stateHash(state) !== cookie) return c.text('Gmail connection was cancelled or expired.', 400);
    c.header('Set-Cookie', '__Host-wheel-oauth=; Secure; HttpOnly; Path=/; SameSite=Lax; Max-Age=0');
    const { rows } = await pool.query(
      'DELETE FROM wheel_gmail_oauth WHERE state_hash = $1 AND expires_at > now() RETURNING user_id, verifier', [cookie]);
    const pending = rows[0];
    if (!pending || !await userAllowed(pending.user_id)) return c.text('Gmail connection expired.', 400);
    try {
      const result = await token({ grant_type: 'authorization_code', code, code_verifier: pending.verifier, redirect_uri: callback });
      if (!result.refresh_token || !result.scope?.split(' ').includes(SCOPE)) return c.text('Gmail metadata access was not granted.', 400);
      const profile = await gmail('/profile', result.access_token);
      if (typeof profile.emailAddress !== 'string') throw new Error('Gmail address unavailable.');
      await pool.query(`INSERT INTO wheel_gmail_connections(user_id, refresh_ciphertext, gmail_address) VALUES ($1, $2, $3)
        ON CONFLICT (user_id) DO UPDATE SET refresh_ciphertext = EXCLUDED.refresh_ciphertext,
          gmail_address = EXCLUDED.gmail_address, history_signal = NULL, watch_expires_at = NULL`,
      [pending.user_id, seal(result.refresh_token, key, pending.user_id), profile.emailAddress.toLowerCase()]);
      if (pushEnabled) await watch(result.access_token, pending.user_id).catch(() => {});
      return c.text('Gmail connected. Close this tab and choose Refresh labels in Hyper Timer.');
    } catch {
      return c.text('Gmail could not be connected. Try again from Hyper Timer.', 502);
    }
  });

  app.post('/api/wheel/bind', async c => {
    if (!configured || !origins.includes(c.req.header('origin'))) return c.text('Origin not allowed.', 403);
    const { state, url } = await c.req.parseBody();
    if (!/^[A-Za-z0-9_-]{43}$/.test(state || '') || typeof url !== 'string') return c.text('Invalid connection request.', 400);
    const destination = new URL(url);
    if (destination.origin + destination.pathname !== AUTH_URL || destination.searchParams.get('state') !== state ||
        destination.searchParams.get('client_id') !== id || destination.searchParams.get('redirect_uri') !== callback) {
      return c.text('Invalid connection request.', 400);
    }
    c.header('Set-Cookie', `__Host-wheel-oauth=${stateHash(state)}; Secure; HttpOnly; Path=/; SameSite=Lax; Max-Age=600`);
    return c.redirect(destination.href, 303);
  });

  app.use('/api/wheel/*', async (c, next) => {
    if (!configured) return fail(c, 503, 'Gmail connection is awaiting service setup.');
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) return fail(c, 401, 'Sign in to Hyper Timer first.');
    if (!await userAllowed(session.user.id)) return fail(c, 403, 'Wheel requires Owner or Beta Tester access.');
    c.set('wheelUser', session.user.id);
    await next();
  });

  app.post('/api/wheel/connect', async c => {
    const state = c.req.query('state');
    if (!/^[A-Za-z0-9_-]{43}$/.test(state || '')) return fail(c, 400, 'Invalid connection request.');
    const verifier = randomBytes(32).toString('base64url');
    const userId = c.get('wheelUser');
    await pool.query('DELETE FROM wheel_gmail_oauth WHERE expires_at <= now() OR user_id = $1', [userId]);
    await pool.query(`INSERT INTO wheel_gmail_oauth(state_hash, user_id, verifier, expires_at)
      VALUES ($1, $2, $3, now() + interval '10 minutes')`, [stateHash(state), userId, verifier]);
    const url = new URL(AUTH_URL);
    url.search = new URLSearchParams({
      client_id: id, redirect_uri: callback, scope: SCOPE, response_type: 'code', access_type: 'offline',
      prompt: 'consent', state, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256'
    });
    return c.json({ url: String(url), bind: new URL('/api/wheel/bind', callback).href });
  });

  app.on(['GET', 'POST'], '/api/wheel/:action', async c => {
    const action = c.req.param('action');
    if (!['labels', 'test', 'validate', 'matches', 'disconnect'].includes(action) ||
        (action === 'labels' ? c.req.method !== 'GET' : c.req.method !== 'POST')) {
      return fail(c, 404, 'Unknown Gmail action.');
    }
    const userId = c.get('wheelUser');
    const { rows } = await pool.query('SELECT refresh_ciphertext, history_signal, watch_expires_at FROM wheel_gmail_connections WHERE user_id = $1', [userId]);
    if (!rows[0]) return fail(c, 404, 'Connect a Gmail account to use Wheel.');
    const refresh = unseal(rows[0].refresh_ciphertext, key, userId);
    if (action === 'disconnect') {
      await pool.query('DELETE FROM wheel_gmail_connections WHERE user_id = $1', [userId]);
      await fetcher('https://oauth2.googleapis.com/revoke', {
        method: 'POST', body: new URLSearchParams({ token: refresh }), signal: AbortSignal.timeout(10000)
      }).catch(() => {});
      return c.json({ ok: true });
    }
    try {
      const body = action === 'labels' ? {} : await c.req.json().catch(() => ({}));
      if (action !== 'labels' && !labelId(body.label)) return fail(c, 400, 'Choose a custom Gmail label.');
      const connection = rows[0];
      const checkedAt = Date.now();
      let since;
      let cutoff;
      if (action === 'matches') {
        since = body.since;
        cutoff = body.cutoff;
        if (!Number.isSafeInteger(since) || since < 0 || !Number.isSafeInteger(cutoff) || cutoff < since) {
          return fail(c, 400, 'Invalid timer start or cutoff.');
        }
        const cache = await pool.query(`SELECT dates FROM wheel_gmail_label_cache WHERE user_id = $1
          AND label_id = $2 AND refresh_ciphertext = $3 AND history_signal IS NOT DISTINCT FROM $4::numeric
          AND checked_at >= $5`, [userId, body.label, connection.refresh_ciphertext, connection.history_signal, checkedAt - 45000]);
        if (cache.rows[0]) {
          const earliest = cache.rows[0].dates.find(at => at >= since && at <= cutoff) ?? null;
          return c.json({ earliest });
        }
      }
      const access = (await token({ grant_type: 'refresh_token', refresh_token: refresh })).access_token;
      if (pushEnabled && Number(connection.watch_expires_at) < checkedAt + 86400000) await watch(access, userId).catch(() => {});
      if (action === 'labels') {
        const { labels = [] } = await gmail('/labels', access);
        return c.json({ labels: labels.filter(label => label.type === 'user').map(({ id, name }) => ({ id, name })) });
      }
      if (action === 'validate') {
        await gmail('/labels/' + encodeURIComponent(body.label), access);
        return c.json({ ok: true });
      }
      if (action === 'test') {
        const { messages = [] } = await list(access, body.label, 8);
        return c.json({ matches: await Promise.all(messages.map(message => metadata(access, message, true))) });
      }
      const matches = [];
      let page;
      do {
        const result = await list(access, body.label, 50, page);
        const messages = result.messages || [];
        for (let i = 0; i < messages.length; i += 10) {
          const dates = await Promise.all(messages.slice(i, i + 10).map(message => metadata(access, message)));
          matches.push(...dates);
        }
        page = result.nextPageToken;
      } while (page);
      matches.sort((a, b) => a - b);
      await pool.query(`INSERT INTO wheel_gmail_label_cache(user_id, label_id, refresh_ciphertext, history_signal, checked_at, dates)
        SELECT user_id, $2, $3, $4, $5, $6 FROM wheel_gmail_connections WHERE user_id = $1 AND refresh_ciphertext = $3
        ON CONFLICT (user_id, label_id) DO UPDATE SET refresh_ciphertext = EXCLUDED.refresh_ciphertext,
          history_signal = EXCLUDED.history_signal, checked_at = EXCLUDED.checked_at, dates = EXCLUDED.dates
        WHERE wheel_gmail_label_cache.checked_at <= EXCLUDED.checked_at`,
      [userId, body.label, connection.refresh_ciphertext, connection.history_signal, checkedAt, JSON.stringify(matches)]);
      return c.json({ earliest: matches.find(at => at >= since && at <= cutoff) ?? null });
    } catch {
      return fail(c, 502, 'Gmail could not be checked. Try again or reconnect Gmail.');
    }
  });
}
