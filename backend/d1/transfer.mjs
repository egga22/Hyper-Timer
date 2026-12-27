import { readFileSync } from 'node:fs';
import { request } from './http.mjs';
import { tables, dir, readD1, verify, digest, save, replicate, unpack } from './snapshot.mjs';
import { snapshotSource, sourceClient, capture } from './source.mjs';

const token=readFileSync(dir+'/d1-write','utf8').trim();
const names=Object.keys(tables).filter(name=>name!=='migration_state');
const quote=name=>'"'+name+'"';
const checkClosed=async()=>{
  const snapshot=await readD1(token);
  if(snapshot.data.migration_state[0]?.[1]!==0) throw Error('Refusing to modify an active database');
  return snapshot.data;
};
async function compare(source) {
  const target=await checkClosed();
  for(const name of Object.keys(tables)) {
    const rows=structuredClone(source.data[name]);
    if(name==='migration_state') rows[0][1]=0;
    if(digest(rows)!==digest(target[name])) throw Error('Mismatch: '+name);
  }
  console.log('Verified every field in',Object.keys(tables).length,'tables including',target.user.length,'users');
}
async function stage(source) {
  verify(source);
  const current=await checkClosed();
  for(const name of names) {
    // Staging can be resumed only when every existing row is part of this source.
    const expected=new Set(source.data[name].map(r=>JSON.stringify(r)));
    if(current[name].some(r=>!expected.has(JSON.stringify(r)))) throw Error('Unexpected staging data: '+name);
    const present=new Set(current[name].map(r=>JSON.stringify(r)));
    const missing=source.data[name].filter(r=>!present.has(JSON.stringify(r)));
    const size=Math.min(4,Math.floor(95/tables[name].length));
    while(missing.length) {
      const batch=missing.splice(0,size);
      const select='SELECT '+tables[name].map(()=>'?').join(',')+' WHERE (SELECT ready FROM migration_state WHERE id=1)=0';
      await request(token,'INSERT INTO '+quote(name)+' '+batch.map(()=>select).join(' UNION ALL '),batch.flat());
    }
  }
  await request(token,'UPDATE migration_state SET imported_at=?, verified_at=? WHERE ready=0',source.data.migration_state[0].slice(2));
  await compare(source);
}
async function freeze() {
  const client=sourceClient();
  try {
    await client.connect();
    await client.query("BEGIN; SET LOCAL lock_timeout='5s'; SET LOCAL TIME ZONE 'UTC'; SET LOCAL row_security=off; SET LOCAL extra_float_digits=3");
    await client.query('LOCK TABLE '+Object.keys(tables).map(quote).join(',')+' IN ACCESS EXCLUSIVE MODE');
    const source=await capture(client);
    await compare(source);
    const file=save(source);
    await client.query(`CREATE FUNCTION public.ht_d1_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Hyper Timer moved to D1'; END $$`);
    for(const name of names) await client.query('CREATE TRIGGER ht_d1_frozen BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON '+quote(name)+' FOR EACH STATEMENT EXECUTE FUNCTION public.ht_d1_frozen()');
    await client.query('UPDATE migration_state SET ready=false WHERE id=true');
    await client.query('COMMIT');
    console.log('Source frozen');
    replicate(file);
  } finally { await client.end(); }
}
async function activate(file) {
  const source=unpack(readFileSync(file),readFileSync(dir+'/key'));
  verify(source);
  const client=sourceClient();
  try {
    await client.connect();
    const {rows}=await client.query("SELECT ready,(SELECT count(*) FROM pg_trigger WHERE tgname='ht_d1_frozen') AS guards FROM migration_state WHERE id=true");
    if(rows[0].ready!==false || Number(rows[0].guards)!==names.length) throw Error('Missing freeze');
  } finally { await client.end(); }
  await compare(source);
  await request(token,'UPDATE migration_state SET ready=1 WHERE id=1 AND ready=0');
  const live=await readD1(token);
  verify(live);
  if(live.data.migration_state[0][1]!==1) throw Error('Activation failed');
  console.log('Activated D1');
}
try {
  switch(process.argv[2]) {
    case 'stage': await stage(await snapshotSource()); break;
    case 'freeze': await freeze(); break;
    case 'activate': await activate(process.argv[3]); break;
    default: throw Error('Specify stage, freeze or activate');
  }
} catch(e) { console.error(e.code??e.name, e.code?'':e.message,e.stack.split('\n')[1]); process.exitCode=1; }
