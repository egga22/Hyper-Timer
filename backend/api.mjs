import { addWheelReveal } from './wheel-reveal.mjs';
import { addTimerMcp } from './timer-mcp.mjs';
import { addWheelGmail, MAIL_REVIEW_ORIGIN } from './wheel-gmail.mjs';
import { addWheelRss, readWorkerFeed } from './wheel-rss.mjs';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { bodyLimit } from 'hono/body-limit';

const WRITABLE = new Set(['timers', 'templates', 'last_modified', 'Settings', 'preferences']);
const AUTH_ROUTES = new Set(['/auth/sign-in/email', '/auth/sign-up/email', '/auth/sign-out', '/auth/get-session', '/auth/change-password',
  '/auth/request-password-reset', '/auth/reset-password', '/auth/two-factor/enable', '/auth/two-factor/disable',
  '/auth/two-factor/verify-totp', '/auth/two-factor/verify-backup-code']);
const FACTOR_VERIFY = new Set(['/auth/two-factor/verify-totp', '/auth/two-factor/verify-backup-code']);
const FACTOR_COOKIE = /^(?:__Secure-)?better-auth\.two_factor$/;
export function validatePatch(body) {
  if (!body || Array.isArray(body) || typeof body !== 'object' || !Object.keys(body).length) throw new Error('Invalid update');
  if (Object.keys(body).some(k => !WRITABLE.has(k))) throw new Error('Protected or unknown field');
  for (const key of ['timers', 'templates']) if (key in body && !Array.isArray(body[key])) throw new Error('Invalid ' + key);
  for (const key of ['Settings', 'preferences']) if (key in body && (!body[key] || typeof body[key] !== 'object' || Array.isArray(body[key]))) throw new Error('Invalid settings');
  if ('last_modified' in body && (typeof body.last_modified !== 'string' || !Number.isFinite(Date.parse(body.last_modified)))) throw new Error('Invalid timestamp');
  return body;
}
export function safeAccount(row) {
  // Explicit allowlist: legacy data may contain other sensitive fields.
  return { _id: row.legacy_id, email: row.email_original, Role: row.role_original,
    timers: row.payload.timers ?? [], templates: row.payload.templates ?? [], Settings: row.payload.Settings ?? row.payload.settings ?? row.payload.preferences,
    preferences: row.payload.preferences, last_modified: row.payload.last_modified, revision: String(row.revision) };
}
export function createApp({ pool, auth, origins, signupsEnabled = false, mcp = null, openaiAppsChallenge, env, jobs }) {
  const app = new Hono();
  const mcpOrigin = mcp?.oauth ? new URL(mcp.apiUrl).origin : null;
  const accountResponse = row => mcp ? { ...safeAccount(row), agentConnections: true } : safeAccount(row);
  app.use('*', async (c, next) => {
    const origin = c.req.header('origin');
    const consent = c.req.path === '/mcp/oauth/authorize' && origin === mcpOrigin;
    const mailReview = c.req.path === '/api/mail-review/messages' && origin === MAIL_REVIEW_ORIGIN;
    if (origin && !consent && !mailReview && !origins.includes(origin)) return c.json({ error: 'Origin not allowed' }, 403);
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    await next();
  });
  app.use('*', cors({ origin: (origin, c) => origins.includes(origin) ||
    (c.req.path === '/api/mail-review/messages' && origin === MAIL_REVIEW_ORIGIN) ? origin : null, allowHeaders: ['Content-Type', 'Authorization', 'If-Match', 'X-Two-Factor-Challenge'],
    exposeHeaders: ['set-auth-token', 'X-Two-Factor-Challenge'], allowMethods: ['GET', 'POST', 'PATCH', 'OPTIONS'] }));
  app.use('*', bodyLimit({ maxSize: 20 * 1024 * 1024, onError: c => c.json({ error: 'Account payload too large' }, 413) }));
  app.get('/health', c => c.json({ ok: true, now: Date.now() }));
  app.get('/.well-known/openai-apps-challenge', c =>
    typeof openaiAppsChallenge === 'string' && openaiAppsChallenge.length && !/[\r\n]/.test(openaiAppsChallenge)
      ? c.text(openaiAppsChallenge) : c.notFound());
  app.use('*', async (c, next) => {
    if (c.req.path === '/health') return next();
    const { rows } = await pool.query('SELECT ready FROM migration_state WHERE id = true');
    if (!rows[0]?.ready) return c.json({ error: 'Cloud service is being prepared. Local timers remain available.' }, 503);
    await next();
  });
  app.all('/auth/*', async c => {
    if (!AUTH_ROUTES.has(c.req.path)) return c.json({ error: 'Not found' }, 404);
    if (c.req.path === '/auth/sign-up/email' && !signupsEnabled) return c.json({ error: 'Signup is temporarily unavailable' }, 503);
    let request = c.req.raw;
    const challenge = c.req.header('X-Two-Factor-Challenge');
    if (challenge) {
      const [name, value] = challenge.split('=');
      if (!FACTOR_VERIFY.has(c.req.path) || !FACTOR_COOKIE.test(name) ||
          !value || challenge.length > 512 || !/^[\w.%+/-]+$/.test(value) || challenge !== `${name}=${value}`) {
        return c.json({ error: 'Invalid sign-in challenge.' }, 400);
      }
      const headers = new Headers(request.headers);
      headers.delete('Authorization');
      headers.set('Cookie', challenge);
      request = new Request(request, { headers });
    }
    const response = await auth.handler(request);
    if (c.req.path === '/auth/sign-in/email') {
      const factor = response.headers.getSetCookie().map(cookie => cookie.split(';', 1)[0])
        .find(cookie => FACTOR_COOKIE.test(cookie.split('=', 1)[0]) && cookie.split('=')[1]);
      if (factor) {
        const headers = new Headers(response.headers);
        headers.delete('set-auth-token');
        headers.set('X-Two-Factor-Challenge', factor);
        return new Response(response.body, { status: response.status, headers });
      }
    }
    return response;
  });
  app.use('/account', async (c, next) => {
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) return c.json({ error: 'Please log in' }, 401);
    c.set('userId', session.user.id);
    await next();
  });
  app.get('/account', async c => {
    if (c.req.query('revisionOnly') === 'true') {
      const { rows } = await pool.query('SELECT revision FROM timer_accounts WHERE user_id = $1', [c.get('userId')]);
      return c.json({ revision: rows[0] ? String(rows[0].revision) : null });
    }
    const { rows } = await pool.query('SELECT * FROM timer_accounts WHERE user_id = $1', [c.get('userId')]);
    if (!rows[0]) {
      // A new authenticated signup gets Standard only. Existing imports always have a row.
      const session = await auth.api.getSession({ headers: c.req.raw.headers });
      await pool.query(`INSERT INTO timer_accounts(user_id,legacy_id,email_original,role_original,payload)
        VALUES($1,$1,$2,'"Standard"'::jsonb,'{"timers":[]}'::jsonb) ON CONFLICT DO NOTHING`, [c.get('userId'), session.user.email]);
      const result = await pool.query('SELECT * FROM timer_accounts WHERE user_id = $1', [c.get('userId')]);
      return c.json(accountResponse(result.rows[0]));
    }
    return c.json(accountResponse(rows[0]));
  });
  app.patch('/account', async c => {
    let body;
    try { body = validatePatch(await c.req.json()); } catch { return c.json({ error: 'Invalid update or protected field' }, 400); }
    const revision = c.req.header('if-match');
    if (!revision || !/^\d+$/.test(revision)) return c.json({ error: 'Sync before saving' }, 428);
    const { rows } = pool.d1 ? await pool.patch(c.get('userId'),body,revision) : await pool.query(`UPDATE timer_accounts SET payload = payload || $2::jsonb, revision = revision + 1, updated_at = now()
      WHERE user_id = $1 AND revision = $3::bigint RETURNING *`, [c.get('userId'), JSON.stringify(body), revision]);
    if (!rows[0]) return c.json({ error: 'Cloud data changed. Sync before saving again.' }, 409);
    return c.json(accountResponse(rows[0]));
  });
  app.on(['GET', 'POST'], '/api/wheel/playback', async c => {
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) return c.json({ error: 'Please log in' }, 401);
    const userId = session.user.id;
    const { rows: accounts } = await pool.query(
      "SELECT payload->'wheelPlayback' AS playback FROM timer_accounts WHERE user_id = $1", [userId]);
    if (!accounts[0]) return c.json({ error: 'Cloud timer board not found' }, 404);
    if (c.req.method === 'GET') return c.json({ playback: accounts[0].playback ?? {} });

    const body = await c.req.json().catch(() => null);
    if (typeof body?.id !== 'string' || !body.id || body.id.length > 128 || typeof body.paused !== 'boolean') {
      return c.json({ error: 'Invalid Wheel playback state' }, 400);
    }
    // Update only playback state so concurrent timer edits retain their normal revision checks.
    const { rows } = pool.d1 ? await pool.playback(userId,body.id,body.paused) : await pool.query(`UPDATE timer_accounts
      SET payload = jsonb_set(payload, '{wheelPlayback}',
        CASE WHEN $3::boolean THEN coalesce(payload->'wheelPlayback', '{}') || jsonb_build_object($2::text, true)
          ELSE coalesce(payload->'wheelPlayback', '{}') - $2::text END)
      WHERE user_id = $1 AND (payload->'timers') @> jsonb_build_array(jsonb_build_object('id', $2::text, 'style', 'wheel'))
      RETURNING user_id`, [userId, body.id, body.paused]);
    if (!rows.length) return c.json({ error: 'Wheel timer not found' }, 404);
    return c.json({ paused: body.paused });
  });
  addWheelReveal(app, { pool, auth });
  const prepareRss = addWheelRss(app, { auth, readFeed: env?.DB ? readWorkerFeed : undefined });
  const validateGmail = addWheelGmail(app, { pool, auth, origins, env, jobs });
  if (mcp) addTimerMcp(app, { pool, auth, prepareRss, validateGmail, ...mcp });
  app.onError((error, c) => (error.code === 'D1_QUOTA' ||
    (pool.d1 && /daily (?:row )?(?:read|write)s? limit/i.test(error.message)))
    ? c.json({ error: 'Cloud sync reached its daily limit. Local timers remain available. Try again after midnight UTC.' }, 503)
    : c.json({ error: 'Cloud request failed. Your local data is retained.' }, 500));
  return app;
}
