import { createHash } from 'node:crypto';
import { isWheelRole } from './wheel-gmail.mjs';
import { parseWeeklyRules, spinTimes } from '../wheel/schedule.mjs';

const DELIVERY_WINDOW_MS = 600;

export function addWheelReveal(app, { pool, auth }) {
  app.post('/api/wheel/reveal', async c => {
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) return c.json({ error: 'Please log in' }, 401);
    const body = await c.req.json().catch(() => null);
    if (typeof body?.id !== 'string' || !body.id || body.id.length > 128 || !Number.isSafeInteger(body.at)) {
      return c.json({ error: 'Invalid scheduled Wheel spin' }, 400);
    }
    const { id, at } = body;
    const userId = session.user.id;
    const { rows: [board] } = pool.d1 ? await pool.board(userId,id) : await pool.query(
      `SELECT role_original, timer->'wheel' AS wheel, payload->'wheelReveal'->$2::text AS reveal
        FROM timer_accounts, jsonb_array_elements(coalesce(payload->'timers', '[]')) AS timer
        WHERE user_id = $1 AND timer->>'id' = $2 AND timer->>'style' = 'wheel'`, [userId, id]);
    const wheel = board?.wheel;
    if (!wheel) return c.json({ error: 'Wheel timer not found' }, 404);
    if (wheel.marble && String(board.role_original).trim().toLowerCase() !== 'owner') {
      return c.json({ error: 'Marble Race is available to the owner.' }, 403);
    }
    const { startedAt: since, cutoff, rss, label, gmailDecision } = wheel;
    const { continuedSince = since, rssSeen } = body;
    if (!Number.isSafeInteger(continuedSince) || continuedSince < since || continuedSince > Math.min(at, cutoff)) {
      return c.json({ error: 'Invalid Wheel trigger window' }, 400);
    }
    if (!rss && !isWheelRole(board.role_original)) return c.json({ error: 'Gmail Wheel access required' }, 403);
    const triggerSettings = gmailDecision ? [continuedSince, cutoff, label, rss, gmailDecision] : [continuedSince, cutoff, label, rss];
    if (rssSeen?.length) triggerSettings.push(rssSeen);
    const trigger = createHash('sha256').update(JSON.stringify(triggerSettings)).digest('hex');
    if (board.reveal?.at === at && board.reveal.trigger === trigger) return c.json({ reveal: board.reveal });
    if (body.readOnly === true) return c.json({ reveal: null });
    const schedule = { ...wheel, week: parseWeeklyRules(wheel.schedule) };
    const untilDue = at - Date.now();
    if (at < wheel.nextAt || untilDue > 1000 ||
        spinTimes(schedule, at - 1).next().value !== at) {
      return c.json({ error: 'Wheel spin is outside the current schedule' }, 409);
    }

    if (untilDue > 0) await new Promise(resolve => setTimeout(resolve, untilDue));

    // Use the existing trigger handlers so timing and credential checks stay identical.
    const action = rss ? (rss.sources || rss.rules || rss.ai) ? 'rss/v2/matches' : 'rss/matches' : 'matches';
    const request = new Request(new URL('/api/wheel/' + action, c.req.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: c.req.header('Authorization') || '' },
      body: JSON.stringify(rss ? { ...rss, since: continuedSince, cutoff, rssSeen, apiKey: body.apiKey }
        : gmailDecision ? { label: gmailDecision.label, since, continuedSince, cutoff, decision: gmailDecision, timerId: id }
        : { label, since: continuedSince, cutoff })
    });
    const response = await app.fetch(request);
    if (!response.ok) return c.json(await response.json(), response.status);
    const { earliest, matchId = null } = await response.json();

    // A single row update picks one result and timestamp across concurrent devices.
    // Keep just the most recent reveal per timer to bound storage.
    const { rows: [saved] } = pool.d1 ? await pool.reveal(userId,id,wheel,{at,trigger,earliest,matchId},DELIVERY_WINDOW_MS) : await pool.query(`UPDATE timer_accounts
      SET payload = jsonb_set(payload, '{wheelReveal}', coalesce(payload->'wheelReveal', '{}') ||
        jsonb_build_object($2::text, CASE
          WHEN payload->'wheelReveal'->$2::text->>'trigger' = $4
            AND (payload->'wheelReveal'->$2::text->>'at')::bigint >= $3::bigint
            THEN payload->'wheelReveal'->$2::text
          ELSE jsonb_build_object('at', $3::bigint, 'trigger', $4::text, 'earliest', $5::bigint, 'matchId', $8::text,
            'revealAt', floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint + $6::int)
        END))
      WHERE user_id = $1
        AND (payload->'timers') @> jsonb_build_array(jsonb_build_object('id', $2::text, 'style', 'wheel', 'wheel', $7::jsonb))
      RETURNING payload->'wheelReveal'->$2::text AS reveal`,
    [userId, id, at, trigger, earliest, DELIVERY_WINDOW_MS, JSON.stringify(wheel), matchId]);
    if (saved?.reveal?.at !== at) return c.json({ error: 'Wheel schedule changed. Sync the board and retry.' }, 409);
    return c.json({ reveal: saved.reveal });
  });
}
