import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { bodyLimit } from 'hono/body-limit';
import { isWheelRole } from './wheel-gmail.mjs';

const READ = 'timers:read';
export const WRITE = 'timers:write';
const keyPattern = /^htm_[A-Za-z0-9_-]{43}$/;
const hash = key => createHash('sha256').update(key).digest('hex');

export function addTimerMcpKeys(app, { pool, auth, mcpUrl }) {
  const keysPath = '/api/mcp/keys';
  const manageKeys = async (c, next) => {
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) return c.json({ error: 'Please log in.' }, 401);
    const { rows } = await pool.query('SELECT role_original FROM timer_accounts WHERE user_id = $1', [session.user.id]);
    if (!isWheelRole(rows[0]?.role_original)) return c.json({ error: 'Agent connections require Owner or Beta Tester access.' }, 403);
    c.set('mcpKeyOwner', session.user.id);
    await next();
  };
  app.use(keysPath, bodyLimit({ maxSize: 4096 }), manageKeys);
  app.get(keysPath, async c => {
    const { rows } = await pool.query(`SELECT id, label, scope, expires_at AS "expiresAt"
      FROM timer_mcp_keys WHERE user_id = $1 AND expires_at > now() ORDER BY expires_at DESC`, [c.get('mcpKeyOwner')]);
    return c.json({ url: mcpUrl, keys: rows });
  });
  app.post(keysPath, async c => {
    const body = await c.req.json().catch(() => null);
    const userId = c.get('mcpKeyOwner');
    if (body?.action === 'revoke' && typeof body.id === 'string' && body.id.length <= 36) {
      await pool.query('DELETE FROM timer_mcp_keys WHERE user_id = $1 AND id = $2', [userId, body.id]);
      return c.json({ revoked: true });
    }
    const label = typeof body?.label === 'string' ? body.label.trim() : '';
    if (body?.action !== 'create' || !label || label.length > 60 || ![READ, WRITE].includes(body.scope)) {
      return c.json({ error: 'Enter a key name and choose its permissions.' }, 400);
    }
    const key = 'htm_' + randomBytes(32).toString('base64url');
    await pool.query('DELETE FROM timer_mcp_keys WHERE user_id = $1 AND expires_at <= now()', [userId]);
    await pool.query(`INSERT INTO timer_mcp_keys (id, key_hash, user_id, label, scope, expires_at)
      VALUES ($1, $2, $3, $4, $5, now() + interval '90 days')`, [randomUUID(), hash(key), userId, label, body.scope]);
    return c.json({ key }, 201);
  });
  return async (key, { hashed = false } = {}) => {
    if (typeof key !== 'string' || !(hashed ? /^[a-f0-9]{64}$/ : keyPattern).test(key)) return null;
    const keyHash = hashed ? key : hash(key);
    const { rows } = await pool.query(`SELECT k.user_id AS "userId", k.scope, a.role_original
      FROM timer_mcp_keys k JOIN timer_accounts a ON k.user_id = a.user_id
      WHERE k.key_hash = $1 AND k.expires_at > now()`, [keyHash]);
    if (!isWheelRole(rows[0]?.role_original)) return null;
    return { userId: rows[0].userId, scope: rows[0].scope, keyHash };
  };
}
