import pg from 'pg';
import { pathToFileURL } from 'node:url';
import { compare, inventory } from './verify-supabase.mjs';

const quote = name => '"' + name.replaceAll('"', '""') + '"';

// Only use with a freshly initialized, private schema and a frozen source.
export async function copy(source, target) {
  await source.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  let committed = false;
  try {
    await target.query('BEGIN');
    for (const client of [source, target]) {
      await client.query(`SET LOCAL TIME ZONE 'UTC'; SET LOCAL DateStyle='ISO, YMD';
        SET LOCAL row_security=off; SET LOCAL extra_float_digits=3`);
    }
    const tables = await inventory(source, 'public');
    if (!tables.find(t => t.name === 'timer_accounts').digests.length ||
        !(await source.query('SELECT 1 FROM public.migration_state WHERE id AND ready')).rowCount) {
      throw new Error('Expected active production accounts');
    }
    const dest = await inventory(target, 'hyper_timer');
    if (dest.some(t => t.digests.length && t.name !== 'migration_state')) {
      throw new Error('Destination contains data');
    }
    compare(tables.map(t => ({ ...t, digests: [] })), dest.map(t => ({ ...t, digests: [] })));
    const { rows: dependencies } = await target.query(`
      SELECT child.relname AS child, parent.relname AS parent
      FROM pg_constraint fk JOIN pg_class child ON child.oid=fk.conrelid
      JOIN pg_class parent ON parent.oid=fk.confrelid
      WHERE fk.contype='f' AND child.relnamespace='hyper_timer'::regnamespace`);
    const pending = new Set(tables.map(t => t.name));
    await target.query('LOCK TABLE ' + [...pending].map(n => 'hyper_timer.' + quote(n)).join(',') + ' IN ACCESS EXCLUSIVE MODE');
    await target.query('DELETE FROM hyper_timer.migration_state WHERE NOT ready AND imported_at IS NULL AND verified_at IS NULL');
    while (pending.size) {
      const name = [...pending].find(n => !dependencies.some(d => d.child === n && pending.has(d.parent)));
      if (!name) throw new Error('Cyclic dependencies');
      const table = quote(name);
      // Keep PostgreSQL values in their text format, including arrays, JSON and timestamps.
      await source.query(`DECLARE batch NO SCROLL CURSOR FOR SELECT row_to_json(t)::text AS data FROM public.${table} t`);
      for (;;) {
        const { rows } = await source.query('FETCH 20 FROM batch');
        if (!rows.length) break;
        await target.query(`INSERT INTO hyper_timer.${table}
          SELECT * FROM json_populate_recordset(NULL::hyper_timer.${table}, $1::json)`,
          ['[' + rows.map(row => row.data).join(',') + ']']);
      }
      await source.query('CLOSE batch');
      pending.delete(name);
    }
    compare(tables, await inventory(target, 'hyper_timer'));
    await target.query('COMMIT');
    committed = true;
  } finally {
    await source.query('ROLLBACK').catch(() => {});
    if (!committed) await target.query('ROLLBACK');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { NEON_SOURCE_URL, SUPABASE_TARGET_URL } = process.env;
  if (!NEON_SOURCE_URL || !SUPABASE_TARGET_URL || NEON_SOURCE_URL === SUPABASE_TARGET_URL) {
    throw new Error('Separate source and destination connections required');
  }
  const clients = [NEON_SOURCE_URL, SUPABASE_TARGET_URL].map(connectionString =>
    new pg.Client({ connectionString, connectionTimeoutMillis: 15000 }));
  try {
    for (const client of clients) await client.connect();
    await copy(...clients);
    console.log('Copy committed. Verify again before cutover.');
  } catch (error) {
    console.error('Copy failed. Keep traffic on the source.', error.code || 'Check schema and data');
    process.exitCode = 1;
  } finally {
    await Promise.allSettled(clients.map(c => c.end()));
  }
}
