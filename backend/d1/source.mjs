import pg from 'pg';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { dir, tables, schema, save, replicate } from './snapshot.mjs';

export function sourceClient() {
  const url=new URL(readFileSync(dir+'/source','utf8').trim());
  url.searchParams.set('sslmode','verify-full');
  return new pg.Client({connectionString:url.href,connectionTimeoutMillis:20000});
}
export async function capture(client) {
  const {rows:fields}=await client.query(`SELECT table_name AS t,column_name AS c,udt_name AS type FROM information_schema.columns WHERE table_schema='public'`);
  if(fields.length!==Object.values(tables).flat().length) throw Error('Unexpected PostgreSQL columns');
  const data={}, raw={};
  for(const [name,cols] of Object.entries(tables)) {
    const types=cols.map(col=>fields.find(f=>f.t===name&&f.c===col)?.type);
    if(types.includes(undefined)) throw Error('Schema mismatch '+name);
    const projection=cols.map((c,i)=>types[i]==='_float4' ? 'array_to_json("'+c+'")::text' : '"'+c+'"::text');
    const {rows}=await client.query({text:'SELECT '+projection.join(',')+' FROM public."'+name+'"',rowMode:'array'});
    raw[name]=rows;
    data[name]=rows.map(row=>row.map((v,i)=>{
      if(v===null)return null;
      switch(types[i]) {
        case 'bool': return Number(v==='true');
        case 'int4': case 'int8':
          if(!Number.isSafeInteger(Number(v))) throw Error('Integer precision loss');
          return Number(v);
        case 'timestamptz': return v.replace(' ','T').replace(/\+00$/,'Z');
        case 'jsonb': case 'text': case 'numeric': case 'uuid': case '_float4': return v;
        default: throw Error('Unsupported source type');
      }
    }));
  }
  if(!data.timer_accounts.length || !data.migration_state[0]?.[1])throw Error('Wrong source or unavailable');
  return {source:'neon',date:new Date().toISOString(),schema,data,fields,raw};
}
export async function snapshotSource() {
  const client=sourceClient();
  try {
    await client.connect();
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL TIME ZONE 'UTC'; SET LOCAL row_security=off; SET LOCAL extra_float_digits=3");
    return await capture(client);
  } finally { await client.end(); }
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try { replicate(save(await snapshotSource())); }
  catch(e) { console.error('Source backup failed',e.code??e.name,e.stack.split('\n')[1]); process.exitCode=1; }
}
