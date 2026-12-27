import { application } from './d1/index.mjs';

const runtimes = new WeakMap();
function runtime(env) {
  if (!env.DB) throw new Error('D1 binding required');
  let current = runtimes.get(env);
  if (!current) {
    const jobs = {};
    current = { app: application(env, env.DB, jobs), jobs };
    runtimes.set(env, current);
  }
  return current;
}

export default {
  fetch(request, env, ctx) {
    return runtime(env).app.fetch(request, env, ctx);
  },
  async scheduled(event, env) {
    const { jobs } = runtime(env);
    const state = await env.DB.prepare('SELECT ready FROM migration_state WHERE id = 1').first();
    if (!state?.ready) throw new Error('Cloud service is not ready');
    const result = await jobs.scan();
    const minute = new Date(event.scheduledTime).getUTCMinutes();
    const renewal = minute === 0 ? await jobs.renew() : null;
    if (result.failed || renewal?.needsAttention) throw new Error('Gmail Wheel needs attention');
  }
};
