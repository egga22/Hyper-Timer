import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { getMigrations } from 'better-auth/db/migration';
import { createAuth } from '../backend/auth.mjs';
import { copy } from '../backend/copy-supabase.mjs';
import { inventory, compare } from '../backend/verify-supabase.mjs';

test('detect missing rows and same-count edits', () => {
  const source = [{name:'account', digests:['one','two']}];
  for (const digests of [['one'], ['one','other']]) {
    assert.throws(() => compare(source, [{name:'account', digests}]), /Mismatch/);
  }
  assert.throws(() => compare(source, []), /inventories/);
});

const host = process.env.HT_TEST_SOCKET;
test('copy Better Auth and timers atomically between disposable Postgres databases', {skip: !host}, async () => {
  assert.ok(host.startsWith('/'));
  const config = { host, user:'postgres', database:'postgres', max:1 };
  const admin = new pg.Client(config);
  await admin.connect();
  const env = { API_URL:'http://localhost:8787', ALLOWED_ORIGINS:'http://localhost:8787', BETTER_AUTH_SECRET:randomUUID() };
  const credentials = { email:'test@example.test', password:randomUUID() };
  const databases = [];
  try {
    for (const schema of ['public','hyper_timer']) {
      const database = 'test_' + randomUUID().replaceAll('-', '');
      await admin.query('CREATE DATABASE ' + database);
      const pool = new pg.Pool({...config, database, options:'-c search_path=' + schema});
      databases.push({database, pool});
      if (schema !== 'public') await pool.query('CREATE SCHEMA hyper_timer');
      const auth = createAuth(pool, env);
      const { runMigrations } = await getMigrations(auth.options);
      await runMigrations();
      await pool.query(await readFile(new URL('../backend/schema.sql',import.meta.url),'utf8'));
    }
    const [{pool:source},{pool:target}] = databases;
    const {user} = await createAuth(source,env).api.signUpEmail({body:{...credentials,name:'Test'}});
    await source.query(`INSERT INTO timer_accounts(user_id,legacy_id,email_original,role_original,payload,revision)
      VALUES ($1,$1,$2,'"Owner"','{"timers":[{"id":"one","value":9007199254740993}]}',9007199254740993)`,[user.id,credentials.email]);
    await source.query('UPDATE migration_state SET ready=true');
    await target.query(`CREATE FUNCTION damage() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN NEW.payload='{}'; RETURN NEW; END $$;
      CREATE TRIGGER damage BEFORE INSERT ON timer_accounts FOR EACH ROW EXECUTE FUNCTION damage()`);
    // Pin each transaction to a dedicated connection.
    const run = async () => {
      const a = await source.connect(), b = await target.connect();
      try { await copy(a,b); } finally { a.release(); b.release(); }
    };
    await assert.rejects(run(), /Mismatch in timer_accounts/);
    assert.equal((await target.query('SELECT * FROM "user"')).rowCount,0);
    await target.query('DROP TRIGGER damage ON timer_accounts');
    await run();
    compare(await inventory(source,'public'),await inventory(target,'hyper_timer'));
    await assert.rejects(run(), /Destination contains data/);
    const login = await createAuth(target,env).api.signInEmail({body:credentials});
    assert.equal(login.user.id,user.id);
  } finally {
    for (const {database,pool} of databases) {
      await pool.end();
      await admin.query('DROP DATABASE ' + database);
    }
    await admin.end();
  }
});
