import { createStore } from './store.mjs';
import { createAuth } from '../auth.mjs';
import { createApp } from '../api.mjs';

export function application(env,db=env.DB,jobs) {
  return createApp({
    env, jobs, pool:createStore(db), auth:createAuth(db,env),
    mcp:env.MCP_ENABLED!=='false'?{apiUrl:env.API_URL,oauth:{}}:null,
    openaiAppsChallenge:env.OPENAI_APPS_CHALLENGE,
    origins:env.ALLOWED_ORIGINS.split(',').map(s=>s.trim()),
    signupsEnabled:env.SIGNUPS_ENABLED==='true'
  });
}
