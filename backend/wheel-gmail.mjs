import { createRemoteJWKSet, jwtVerify } from 'jose';
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

import { parseTriggerDelivery } from '@neon/functions/hono';
import { createGmailDecisions, decisionEmail, decisionSettings } from './wheel-gmail-decisions.mjs';

const googleKeys = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));
export const MAIL_REVIEW_ORIGIN = 'https://mail-review-deck.egga22.chatgpt.site';
const REVIEW_AAD = 'mail-review-gmail-read:v1';
const REVIEW_HASH = /^[A-Za-z0-9_-]{43}$/;
const SCOPE = 'https://www.googleapis.com/auth/gmail.metadata';
const READ_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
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

function reviewBody(part, mimeType, depth = 0) {
  if (!part || part.filename || depth > 12 || /^attachment\b/i.test(
    part.headers?.find(header => header.name.toLowerCase() === 'content-disposition')?.value || '')) return '';
  if (part.mimeType === mimeType && typeof part.body?.data === 'string') {
    const bytes = Buffer.from(part.body.data.slice(0, 48_000), 'base64url');
    const type = part.headers?.find(header => header.name.toLowerCase() === 'content-type')?.value;
    const charset = /charset\s*=\s*"?([^";\s]+)/i.exec(type || '')?.[1] || 'utf-8';
    try { return new TextDecoder(charset).decode(bytes); }
    catch { return bytes.toString('utf8'); }
  }
  for (const child of part.parts || []) {
    const text = reviewBody(child, mimeType, depth + 1);
    if (text.trim()) return text;
  }
  return '';
}

export function addWheelGmail(app, { pool, auth, origins, env = process.env, fetcher = fetch }) {
  const decisions = createGmailDecisions(fetcher);
  const id = env.WHEEL_GOOGLE_CLIENT_ID;
  const secret = env.WHEEL_GOOGLE_CLIENT_SECRET;
  const callback = env.WHEEL_GOOGLE_REDIRECT_URI;
  const topic = env.WHEEL_GMAIL_TOPIC;
  const pushAudience = env.WHEEL_PUBSUB_AUDIENCE;
  const pushAccount = env.WHEEL_PUBSUB_SERVICE_ACCOUNT;
  const pushEnabled = !!(topic && pushAudience && pushAccount);
  const key = Buffer.from(env.WHEEL_GMAIL_KEY || '', 'base64');
  const configured = !!(id && secret && callback?.startsWith('https://') && key.length === 32);
  const decisionKey = configured ? Buffer.from(hkdfSync('sha256', key, '', 'wheel-gmail-decision-key:v1', 32)) : null;
  const decisionContext = (userId, timerId) => JSON.stringify([userId, timerId]);
  const validTimerId = value => typeof value === 'string' && value.length > 0 && value.length <= 128;
  const validApiKey = value => typeof value === 'string' && /^[\w-]{16,512}$/.test(value);
  const exampleScope = 'user_id = $1 AND gmail_address = $2 AND timer_id = $3 AND label_id = $4';
  const triggerHash = (connection, body) => stateHash(JSON.stringify([
    connection.gmail_address, body.label, body.since, body.cutoff, body.decision.model, body.decision.prompt
  ]));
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
      WHERE gmail_address = $1 AND (history_signal IS NULL OR ${pool.d1 ? '(length(history_signal),history_signal) < (length($2),$2)' : 'history_signal < $2::numeric'})`,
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
      'DELETE FROM wheel_gmail_oauth WHERE state_hash = $1 AND expires_at > now() RETURNING user_id, verifier, read_messages', [cookie]);
    const pending = rows[0];
    if (!pending || !await userAllowed(pending.user_id)) return c.text('Gmail connection expired.', 400);
    try {
      const result = await token({ grant_type: 'authorization_code', code, code_verifier: pending.verifier, redirect_uri: callback });
      const scopes = result.scope?.split(' ') || [];
      const granted = pending.read_messages ? scopes.includes(READ_SCOPE) : scopes.includes(SCOPE);
      if (!result.refresh_token || !granted) return c.text('The requested Gmail access was not granted.', 400);
      const profile = await gmail('/profile', result.access_token);
      if (typeof profile.emailAddress !== 'string') throw new Error('Gmail address unavailable.');
      await pool.query(`INSERT INTO wheel_gmail_connections(user_id, refresh_ciphertext, gmail_address, read_messages) VALUES ($1, $2, $3, $4)
        ON CONFLICT (user_id) DO UPDATE SET refresh_ciphertext = EXCLUDED.refresh_ciphertext,
          gmail_address = EXCLUDED.gmail_address, read_messages = EXCLUDED.read_messages, history_signal = NULL, watch_expires_at = NULL`,
      [pending.user_id, seal(result.refresh_token, key, pending.user_id), profile.emailAddress.toLowerCase(), !!pending.read_messages]);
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

  app.post('/api/wheel/background/:proof', async c => {
    const proof = env.WHEEL_BACKGROUND_TOKEN;
    if (!configured || !proof || proof.length < 32 ||
        !timingSafeEqual(Buffer.from(stateHash(c.req.param('proof'))), Buffer.from(stateHash(proof)))) {
      return c.body(null, 404);
    }
    const delivery = await parseTriggerDelivery(c.req.raw);
    if (!delivery.ok || delivery.invocation.type !== 'schedule') return c.body(null, 403);
    const { rows } = pool.d1 ? await pool.due(Date.now()-600000) : await pool.query(`WITH due AS (
      SELECT k.user_id, k.timer_id, timer->'wheel' AS wheel, c.refresh_ciphertext, c.gmail_address
      FROM wheel_gmail_decision_keys k
      JOIN wheel_gmail_connections c ON c.user_id = k.user_id AND c.read_messages
      JOIN timer_accounts a ON a.user_id = k.user_id
      CROSS JOIN LATERAL jsonb_array_elements(coalesce(a.payload->'timers', '[]')) timer
      WHERE k.scan_after <= now() AND timer->>'id' = k.timer_id AND timer->>'style' = 'wheel'
        AND timer->'wheel'->'gmailDecision' IS NOT NULL
        AND lower(trim(a.role_original #>> '{}')) IN ('owner', 'beta tester')
        AND CASE WHEN (timer->'wheel'->>'cutoff') ~ '^[0-9]{1,16}$'
          THEN (timer->'wheel'->>'cutoff')::bigint >= $1 ELSE false END
      ORDER BY k.scan_after LIMIT 12 FOR UPDATE OF k SKIP LOCKED
    )
    UPDATE wheel_gmail_decision_keys k SET scan_after = now() + interval '2 minutes'
    FROM due WHERE (k.user_id, k.timer_id) = (due.user_id, due.timer_id)
    RETURNING due.*, k.ciphertext, k.match_at, k.match_trigger`, [Date.now() - 10 * 60_000]);
    const results = await Promise.allSettled(rows.map(row => {
      const { gmailDecision: decision, startedAt: since, cutoff } = row.wheel;
      if (!decisionSettings(decision) || !labelId(decision.label) || !Number.isSafeInteger(since) ||
          !Number.isSafeInteger(cutoff) || since < 0 || cutoff < since) return null;
      return scanDecision({ userId: row.user_id, connection: row, credential: row,
        body: { timerId: row.timer_id, label: decision.label, decision, since, cutoff } });
    }));
    return c.json({ checked: results.length, failed: results.filter(result => result.status === 'rejected').length });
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
    const readMessages = c.req.query('read') === 'true';
    const verifier = randomBytes(32).toString('base64url');
    const userId = c.get('wheelUser');
    await pool.query('DELETE FROM wheel_gmail_oauth WHERE expires_at <= now() OR user_id = $1', [userId]);
    await pool.query(`INSERT INTO wheel_gmail_oauth(state_hash, user_id, verifier, expires_at, read_messages)
      VALUES ($1, $2, $3, now() + interval '10 minutes', $4)`, [stateHash(state), userId, verifier, readMessages]);
    const url = new URL(AUTH_URL);
    url.search = new URLSearchParams({
      client_id: id, redirect_uri: callback, scope: readMessages ? READ_SCOPE : SCOPE, response_type: 'code', access_type: 'offline',
      prompt: 'consent', state, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256'
    });
    return c.json({ url: String(url), bind: new URL('/api/wheel/bind', callback).href });
  });

  app.post('/api/wheel/mail-review-grant', async c => {
    const body = await c.req.json().catch(() => null);
    if (typeof body?.challenge !== 'string' || !REVIEW_HASH.test(body.challenge)) {
      return fail(c, 400, 'Invalid Mail Review connection request.');
    }
    const userId = c.get('wheelUser');
    const { rows: [connection] } = await pool.query(
      'SELECT read_messages, refresh_ciphertext FROM wheel_gmail_connections WHERE user_id = $1', [userId]);
    if (!connection?.read_messages) return fail(c, 409, 'Enable Gmail message access in Hyper-Timer’s Wheel settings first.');
    const issuedAt = Date.now();
    const grant = seal(JSON.stringify({
      userId, challenge: body.challenge, issuedAt, expiry: issuedAt + 30 * 60_000,
      gmailConnection: stateHash(connection.refresh_ciphertext)
    }), decisionKey, REVIEW_AAD);
    return c.json({ grant: Buffer.from(grant, 'base64').toString('base64url') });
  });

  app.post('/api/mail-review/messages', async c => {
    if (!configured || c.req.header('origin') !== MAIL_REVIEW_ORIGIN) return c.body(null, 403);
    const body = await c.req.json().catch(() => null);
    if (typeof body?.verifier !== 'string' || !REVIEW_HASH.test(body.verifier) ||
        (body.page !== undefined && (typeof body.page !== 'string' || body.page.length > 512))) {
      return fail(c, 400, 'Invalid Mail Review request.');
    }
    const grant = c.req.header('authorization')?.match(/^Bearer ([A-Za-z0-9_-]{1,1000})$/)?.[1];
    let session;
    try {
      session = JSON.parse(unseal(grant || '', decisionKey, REVIEW_AAD));
    } catch { return fail(c, 401, 'Connect to Hyper-Timer again.'); }
    const challenge = createHash('sha256').update(body.verifier).digest('base64url');
    if (session.expiry < Date.now() || session.challenge !== challenge || !await userAllowed(session.userId)) {
      return fail(c, 401, 'Connect to Hyper-Timer again.');
    }
    const { rows: [connection] } = await pool.query(
      'SELECT read_messages, refresh_ciphertext, gmail_address FROM wheel_gmail_connections WHERE user_id = $1', [session.userId]);
    if (!connection?.read_messages || stateHash(connection.refresh_ciphertext) !== session.gmailConnection) {
      return fail(c, 401, 'The Gmail connection changed. Connect again.');
    }
    try {
      const access = await messageAccess(unseal(connection.refresh_ciphertext, key, session.userId));
      const now = session.issuedAt;
      const start = new Date(now);
      const day = start.getUTCDate();
      start.setUTCDate(1);
      start.setUTCMonth(start.getUTCMonth() - 3);
      start.setUTCDate(Math.min(day, new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0)).getUTCDate()));
      const parameters = new URLSearchParams({
        q: `after:${Math.floor(+start / 1000) - 1} before:${Math.ceil(now / 1000) + 1} -in:sent -in:drafts -in:chats`,
        maxResults: '50'
      });
      if (body.page) parameters.set('pageToken', body.page);
      const result = await gmail('/messages?' + parameters, access);
      const messages = result.messages || [];
      const emails = [];
      for (let i = 0; i < messages.length; i += 10) {
        const batch = await Promise.all(messages.slice(i, i + 10).map(async ({ id, threadId }) => {
          const data = await gmail('/messages/' + encodeURIComponent(id) +
            '?format=full&fields=internalDate,snippet,labelIds,payload', access);
          if (!Array.isArray(data.labelIds) || data.labelIds.some(label => ['SENT', 'DRAFT', 'CHAT'].includes(label))) return null;
          const header = name => data.payload?.headers?.find(item => item.name.toLowerCase() === name)?.value || '';
          const at = Number(data.internalDate);
          const plain = reviewBody(data.payload, 'text/plain').trim();
          const html = plain ? '' : reviewBody(data.payload, 'text/html').trim();
          return {
            id: 'gmail:' + id, messageId: header('message-id'), at, from: header('from').slice(0, 400),
            subject: header('subject').slice(0, 500), received: true,
            body: plain || html || String(data.snippet || ''), bodyFormat: html ? 'html' : plain ? 'text' : 'snippet',
            threadId: typeof threadId === 'string' && /^[\w-]{1,128}$/.test(threadId) ? threadId : id,
            rating: null
          };
        }));
        emails.push(...batch.filter(email => email && email.at >= +start && email.at <= now));
      }
      return c.json({ emails, mailbox: connection.gmail_address, next: result.nextPageToken ?? null });
    } catch {
      return fail(c, 502, 'Gmail could not load this page. Try again or reconnect Gmail in Hyper-Timer.');
    }
  });

  async function decisionCredential(userId, timerId) {
    const { rows } = await pool.query(`SELECT ciphertext, match_trigger, match_at FROM wheel_gmail_decision_keys
      WHERE user_id = $1 AND timer_id = $2`, [userId, timerId]);
    return rows[0];
  }

  async function messageAccess(refresh) {
    return (await token({ grant_type: 'refresh_token', refresh_token: refresh })).access_token;
  }

  async function readDecisionEmail(access, label, id) {
    const data = await gmail('/messages/' + encodeURIComponent(id) + '?format=full&fields=labelIds,snippet,payload', access);
    if (!data.labelIds?.includes(label)) throw new Error('Email no longer has this label.');
    return decisionEmail(data);
  }

  async function examplesFor(scope) {
    const { rows } = await pool.query(
      `SELECT message_id, email, embedding, interesting, revision FROM wheel_gmail_examples
        WHERE ${exampleScope} ORDER BY created_at, message_id`, scope);
    return rows;
  }

  async function scanDecision({ body, userId, connection, credential }) {
    const { timerId, label, since, cutoff, decision, continuedSince = since } = body;
    const trigger = triggerHash(connection, { ...body, since: continuedSince });
    if (credential.match_trigger === trigger && credential.match_at != null) return Number(credential.match_at);
    const scope = [userId, connection.gmail_address, timerId, label];
    const examples = await examplesFor(scope);
    if (!examples.length) return null;
    const apiKey = unseal(credential.ciphertext, decisionKey, decisionContext(userId, timerId));
    const access = await messageAccess(unseal(connection.refresh_ciphertext, key, userId));
    const through = Math.min(cutoff, Date.now());
    if (through < continuedSince) return null;
    const query = `after:${Math.floor(continuedSince / 1000) - 1} before:${Math.ceil(through / 1000) + 1}`;
    const candidates = [];
    let page;
    do {
      const parameters = new URLSearchParams({ labelIds: label, q: query, maxResults: '50' });
      if (page) parameters.set('pageToken', page);
      const result = await gmail('/messages?' + parameters, access);
      const messages = result.messages || [];
      for (let index = 0; index < messages.length; index += 10) {
        const batch = await Promise.all(messages.slice(index, index + 10).map(async message => ({
          id: message.id, at: await metadata(access, message)
        })));
        candidates.push(...batch.filter(({ at }) => at >= continuedSince && at <= through));
      }
      page = result.nextPageToken;
    } while (page);

    candidates.sort((a, b) => a.at - b.at);
    for (const { id, at } of candidates) {
      if (!examples.some(example => example.message_id !== id)) continue;
      if (!await decisions.check({ scope, id, settings: decision, key: apiKey, examples,
        read: () => readDecisionEmail(access, label, id) })) continue;
      const result = pool.d1 ? await pool.match(userId,timerId,credential.ciphertext,trigger,at,connection.refresh_ciphertext,since,cutoff,decision) : await pool.query(`UPDATE wheel_gmail_decision_keys k
        SET match_trigger = $4, match_at = CASE WHEN k.match_trigger = $4 THEN least(k.match_at, $5) ELSE $5 END
        FROM wheel_gmail_connections c, timer_accounts a
        WHERE k.user_id = $1 AND k.timer_id = $2 AND k.ciphertext = $3 AND c.user_id = k.user_id
          AND c.refresh_ciphertext = $6 AND c.read_messages AND a.user_id = k.user_id
          AND lower(trim(a.role_original #>> '{}')) IN ('owner', 'beta tester')
          AND (a.payload->'timers') @> $7::jsonb RETURNING k.match_at`,
      [userId, timerId, credential.ciphertext, trigger, at, connection.refresh_ciphertext, JSON.stringify([
        { id: timerId, style: 'wheel', wheel: { startedAt: since, cutoff, gmailDecision: decision } }
      ])]);
      if (result.rows[0]) return Number(result.rows[0].match_at);
      throw new Error('Timer or credentials changed during evaluation.');
    }
    return null;
  }

  app.post('/api/wheel/decision-key', async c => {
    const userId = c.get('wheelUser');
    const body = await c.req.json().catch(() => null);
    if (!validTimerId(body?.timerId)) return fail(c, 400, 'Choose a Wheel timer.');
    const { timerId, apiKey } = body;
    if (apiKey === null) {
      await pool.query('DELETE FROM wheel_gmail_decision_keys WHERE user_id = $1 AND timer_id = $2', [userId, timerId]);
      return c.json({ configured: false });
    }
    if (apiKey === undefined) return c.json({ configured: !!await decisionCredential(userId, timerId) });
    if (!validApiKey(apiKey)) return fail(c, 400, 'Enter a valid OpenAI API key for this timer.');
    const stored = await pool.query(`INSERT INTO wheel_gmail_decision_keys (user_id, timer_id, ciphertext)
      SELECT user_id, $2, $3 FROM wheel_gmail_connections WHERE user_id = $1 AND read_messages
      ON CONFLICT (user_id, timer_id) DO UPDATE SET ciphertext = EXCLUDED.ciphertext, scan_after = now()`,
    [userId, timerId, seal(apiKey, decisionKey, decisionContext(userId, timerId))]);
    if (!stored.rowCount) return fail(c, 409, 'Enable Gmail message access before saving the key.');
    return c.json({ configured: true });
  });

  async function decisionAction(c, { action, body, userId, connection, refresh }) {
    const { timerId, label, decision, messageId, interesting, since, cutoff, continuedSince = since } = body;
    if (!validTimerId(timerId)) {
      return fail(c, 400, 'Choose a Wheel timer.');
    }
    const credential = action === 'decision-history' ? null : await decisionCredential(userId, timerId);
    if (action !== 'decision-history' && !credential) {
      return fail(c, 409, 'Save an OpenAI API key for this Wheel timer.');
    }
    const classify = action === 'matches' || action === 'decision-test';
    if (classify && !decisionSettings(decision)) return fail(c, 400, 'Enter a decision model and criteria.');
    if (action === 'matches' &&
        (!Number.isSafeInteger(since) || since < 0 || !Number.isSafeInteger(cutoff) ||
          !Number.isSafeInteger(continuedSince) || continuedSince < since || cutoff < continuedSince)) {
      return fail(c, 400, 'Invalid timer start or cutoff.');
    }
    if ((action === 'decision-rate' || action === 'decision-test') &&
        (typeof messageId !== 'string' || !/^[\w-]{1,128}$/.test(messageId))) {
      return fail(c, 400, 'Choose an email from this label.');
    }
    if (action === 'matches') {
      try {
        return c.json({ earliest: await scanDecision({ body, userId, connection, credential }) });
      } catch {
        return fail(c, 502, 'Email decision failed. Check this timer’s API key, model access, and OpenAI usage.');
      }
    }
    const scope = [userId, connection.gmail_address, timerId, label];
    const access = await messageAccess(refresh);
    const read = id => readDecisionEmail(access, label, id);

    if (action === 'decision-history') {
      const page = typeof body.page === 'string' && body.page.length <= 512 ? body.page : undefined;
      const { messages = [], nextPageToken } = await list(access, label, 20, page);
      const ids = messages.map(message => message.id);
      const { rows } = await pool.query(
        `SELECT message_id, interesting FROM wheel_gmail_examples WHERE ${exampleScope} AND message_id ${pool.d1 ? 'IN (SELECT value FROM json_each($5))' : '= ANY($5::text[])'}`,
        [...scope, ids]);
      const ratings = new Map(rows.map(row => [row.message_id, row.interesting]));
      const matches = await Promise.all(messages.map(async message => ({
        ...await metadata(access, message, true), id: message.id, interesting: ratings.get(message.id)
      })));
      return c.json({ matches, nextPage: nextPageToken ?? null });
    }

    try {
      const apiKey = unseal(credential.ciphertext, decisionKey, decisionContext(userId, timerId));
      if (action === 'decision-rate') {
        if (typeof interesting !== 'boolean') return fail(c, 400, 'Choose a rating.');
        const email = await read(messageId);
        const { rows: [old] } = await pool.query(
          `SELECT email, embedding FROM wheel_gmail_examples WHERE ${exampleScope} AND message_id = $5`, [...scope, messageId]);
        const sameEmail = old && Object.keys(email).every(key => email[key] === old.email[key]);
        const embedding = sameEmail ? old.embedding : await decisions.embed(email, apiKey);
        const saved = await pool.query(`INSERT INTO wheel_gmail_examples
          (user_id, gmail_address, timer_id, label_id, message_id, email, embedding, interesting, revision)
          SELECT user_id, gmail_address, $3, $4, $5, $6, $7, $8, $9
          FROM wheel_gmail_connections WHERE user_id = $1 AND gmail_address = $2 AND refresh_ciphertext = $10 AND read_messages
          ON CONFLICT (user_id, gmail_address, timer_id, label_id, message_id) DO UPDATE
          SET email = EXCLUDED.email, embedding = EXCLUDED.embedding, interesting = EXCLUDED.interesting, revision = EXCLUDED.revision`,
        [...scope, messageId, JSON.stringify(email), embedding, interesting, randomUUID(), connection.refresh_ciphertext]);
        if (!saved.rowCount) return fail(c, 409, 'Gmail connection changed. Refresh and try again.');
        return c.json({ interesting });
      }

      const examples = await examplesFor(scope);
      if (!examples.some(example => example.message_id !== messageId)) {
        return fail(c, 409, 'Rate a different historical email before testing this one.');
      }
      return c.json({ interesting: await decisions.check({ scope, id: messageId, settings: decision,
        key: apiKey, examples, read: () => read(messageId) }) });
    } catch {
      return fail(c, 502, 'Email decision failed. Check this timer’s API key, model access, and OpenAI usage.');
    }
  }

  app.on(['GET', 'POST'], '/api/wheel/:action', async c => {
    const action = c.req.param('action');
    if (!['labels', 'test', 'validate', 'matches', 'disconnect', 'decision-history', 'decision-rate', 'decision-test'].includes(action) ||
        (action === 'labels' ? c.req.method !== 'GET' : c.req.method !== 'POST')) {
      return fail(c, 404, 'Unknown Gmail action.');
    }
    const userId = c.get('wheelUser');
    const { rows } = await pool.query('SELECT refresh_ciphertext, history_signal, watch_expires_at, read_messages, gmail_address FROM wheel_gmail_connections WHERE user_id = $1', [userId]);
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
      if (action.startsWith('decision-') || (action === 'matches' && body.decision)) {
        if (!connection.read_messages) return fail(c, 409, 'Enable Gmail message access for AI decisions first.');
        return await decisionAction(c, { action, body, userId, connection, refresh });
      }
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
        return c.json({ readMessages: !!connection.read_messages, labels: labels.filter(label => label.type === 'user').map(({ id, name }) => ({ id, name })) });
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

  return async (userId, label, decision) => {
    if (!await userAllowed(userId)) throw new Error('Gmail Wheel access required. Use RSS for this account.');
    if (!labelId(label)) throw new Error('Choose a custom Gmail label.');
    if (!configured) throw new Error('Gmail connection is awaiting service setup.');
    const { rows: [connection] } = await pool.query(
      'SELECT refresh_ciphertext, read_messages FROM wheel_gmail_connections WHERE user_id = $1', [userId]);
    if (!connection) throw new Error('Connect a Gmail account to use Wheel.');
    if (decision && !connection.read_messages) throw new Error('Enable Gmail message access in Hyper-Timer first.');
    try {
      const refresh = unseal(connection.refresh_ciphertext, key, userId);
      const { access_token: access } = await token({ grant_type: 'refresh_token', refresh_token: refresh });
      await gmail('/labels/' + encodeURIComponent(label), access);
    } catch {
      throw new Error('Could not verify the Gmail label. Check the label and Gmail connection.');
    }
  };
}
