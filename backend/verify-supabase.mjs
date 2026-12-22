import pg from 'pg';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const quote = name => '"' + name.replaceAll('"', '""') + '"';

// Compare server-side row digests, never JS-parsed timestamps, bigint or JSON numbers.
export async function inventory(client, schema) {
  const { rows: tables } = await client.query(`
    SELECT c.relname AS name, c.relkind AS kind,
      array_agg(json_build_array(a.attname, format_type(a.atttypid, a.atttypmod),
        a.attnotnull) ORDER BY a.attname COLLATE "C") AS columns
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
    WHERE n.nspname=$1 AND c.relkind IN ('r','p','f','m','S')
    GROUP BY c.oid ORDER BY c.relname COLLATE "C"`, [schema]);
  for (const name of ['user','account','session','verification','timer_accounts','migration_state']) {
    if (!tables.some(t => t.name === name)) throw new Error('Missing required table ' + name);
  }
  for (const table of tables) {
    if (table.kind !== 'r') throw new Error('Review non-table object ' + table.name);
    const relation = quote(schema) + '.' + quote(table.name);
    const { rows } = await client.query(`
      SELECT encode(sha256(convert_to(to_jsonb(t)::text, 'UTF8')), 'hex') AS digest
      FROM ${relation} t`);
    table.digests = rows.map(r => r.digest).sort();
  }
  return tables;
}

export function compare(source, target) {
  if (source.length !== target.length) throw new Error('Different table inventories');
  for (const [i, table] of source.entries()) {
    if (!isDeepStrictEqual(table, target[i])) throw new Error('Mismatch in ' + table.name);
  }
}

async function snapshot(url, schema) {
  if (!url) throw new Error('Missing database URL');
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 15000 });
  await client.connect();
  try {
    await client.query(`BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
      SET LOCAL TIME ZONE 'UTC'; SET LOCAL DateStyle='ISO, YMD';
      SET LOCAL row_security=off; SET LOCAL extra_float_digits=3`);
    return await inventory(client, schema);
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const source = await snapshot(process.env.NEON_SOURCE_URL, 'public');
    const target = await snapshot(process.env.SUPABASE_TARGET_URL, 'hyper_timer');
    compare(source, target);
    console.log('Matched tables:', source.length, 'rows:', source.reduce((n,t)=>n+t.digests.length,0));
  } catch (error) {
    // Driver errors may include connection details. Only print known validation messages.
    console.error('Verification failed. Keep traffic on the source.',
      /^(Missing required table |Review non-table object |Mismatch in |Different table inventories|Missing database URL)/.test(error.message)
        ? error.message : error.code || 'Database error');
    process.exitCode = 1;
  }
}
