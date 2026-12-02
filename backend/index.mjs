import pg from 'pg';
import { attachDatabasePool } from '@neon/functions';
import { createAuth } from './auth.mjs';
import { createApp } from './api.mjs';
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 5 });
attachDatabasePool(pool);
const auth = createAuth(pool, process.env);
const { API_URL, MCP_ENABLED } = process.env;
const mcp = MCP_ENABLED !== 'false' ? { apiUrl: API_URL, oauth: {} } : null;
export default createApp({
  pool, auth, mcp, openaiAppsChallenge: process.env.OPENAI_APPS_CHALLENGE,
  origins: process.env.ALLOWED_ORIGINS.split(',').map(s => s.trim()),
  signupsEnabled: process.env.SIGNUPS_ENABLED === 'true'
});
