import { request } from './http.mjs';
import { createCipheriv, createDecipheriv, randomBytes, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { gzipSync, gunzipSync } from 'node:zlib';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

export const dir = join(homedir(), '.local/share/hyper-timer-recovery');
export const schema = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
const q = name => '"' + name.replaceAll('"','""') + '"';
const layout = new DatabaseSync(':memory:');
layout.exec(schema);
export const tables = Object.fromEntries(layout.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY rowid").all()
  .map(({name}) => [name,layout.prepare('PRAGMA table_info('+q(name)+')').all().map(c=>c.name)]));
layout.close();

export function pack(snapshot,key) {
  const nonce=randomBytes(12), cipher=createCipheriv('aes-256-gcm',key,nonce);
  const body=Buffer.concat([cipher.update(gzipSync(JSON.stringify(snapshot))),cipher.final()]);
  return Buffer.concat([nonce,cipher.getAuthTag(),body]);
}
export function unpack(data,key) {
  const decipher=createDecipheriv('aes-256-gcm',key,data.subarray(0,12));
  decipher.setAuthTag(data.subarray(12,28));
  return JSON.parse(gunzipSync(Buffer.concat([decipher.update(data.subarray(28)),decipher.final()])));
}
export function digest(rows) {
  return createHash('sha256').update(JSON.stringify(rows.map(r=>JSON.stringify(r)).sort())).digest('hex');
}
export function restore(snapshot,db) {
  if(snapshot.schema!==schema || Object.keys(snapshot.data).length!==Object.keys(tables).length) throw Error('Schema mismatch');
  db.exec('PRAGMA foreign_keys=ON; BEGIN;'+schema+'DELETE FROM migration_state;');
  try {
    for(const [name,columns] of Object.entries(tables)) {
      const insert=db.prepare('INSERT INTO '+q(name)+' VALUES ('+columns.map(()=>'?').join(',')+')');
      for(const row of snapshot.data[name]) insert.run(...row);
      const rows=db.prepare('SELECT * FROM '+q(name)).all().map(row=>columns.map(c=>row[c]));
      if(digest(rows)!==digest(snapshot.data[name])) throw Error('Restore mismatch: '+name);
    }
    if(db.prepare('PRAGMA foreign_key_check').get() || db.prepare('PRAGMA integrity_check').get().integrity_check!=='ok') throw Error('Integrity failure');
    const state=db.prepare('SELECT ready FROM migration_state WHERE id=1').get();
    if(!state || state.ready && (!snapshot.data.timer_accounts.length || !snapshot.data.user.length)) throw Error('Missing accounts');
    db.exec('COMMIT');
  } catch(error) { db.exec('ROLLBACK'); throw error; }
}
export function verify(snapshot) {
  const db=new DatabaseSync(':memory:');
  try { restore(snapshot,db); } finally { db.close(); }
}
// One SELECT gives all tables the same SQLite snapshot. Check per-table row counts for truncation.
export async function readD1(token) {
  const parts=Object.entries(tables).map(([name,cols])=>
    "SELECT '"+name+"' AS t,json_array("+cols.map(q).join(',')+") AS item FROM "+q(name)+
    " UNION ALL SELECT '"+name+"',count(*) FROM "+q(name));
  parts.push("SELECT 'layout',json_array(m.name,p.name) FROM sqlite_schema m JOIN pragma_table_info(m.name) p WHERE m.type='table' AND m.name NOT GLOB '_cf_*' AND m.name NOT GLOB 'sqlite_*'");
  function union(terms) {
    if(terms.length<=4) return terms.join(' UNION ALL ');
    const groups=[];
    while(terms.length) groups.push('SELECT * FROM ('+terms.splice(0,4).join(' UNION ALL ')+' LIMIT -1 OFFSET 0)');
    return union(groups);
  }
  const [{results}]=await request(token,union(parts.map(p=>'SELECT * FROM ('+p+' LIMIT -1 OFFSET 0)')));
  const data=Object.fromEntries(Object.keys(tables).map(k=>[k,[]])), counts={}, columns=[];
  for(const {t,item} of results) {
    if(t==='layout') columns.push(JSON.parse(item));
    else if(typeof item==='number') counts[t]=item;
    else data[t].push(JSON.parse(item));
  }
  if(digest(columns)!==digest(Object.entries(tables).flatMap(([t,c])=>c.map(k=>[t,k])))) throw Error('D1 layout drift');
  for(const [t,rows] of Object.entries(data)) if(counts[t]!==rows.length) throw Error('Incomplete '+t);
  return {source:'d1',date:new Date().toISOString(),schema,data};
}
export function save(snapshot) {
  const key=readFileSync(join(dir,'key'));
  const folder=join(dir,'archives');
  mkdirSync(folder,{recursive:true,mode:0o700});
  const name=snapshot.source+'-'+snapshot.date.replaceAll(':','-')+'.htbak';
  const file=join(folder,name);
  const sealed=pack(snapshot,key);
  verify(unpack(sealed,key));
  writeFileSync(file,sealed,{mode:0o600,flag:'wx'});
  if(!readFileSync(file).equals(sealed)) throw Error('Backup write failed');
  console.log(name,'rows verified:',Object.values(snapshot.data).reduce((n,r)=>n+r.length,0));
  return file;
}
export function replicate(file) {
  const dest='gdrive:Hyper Timer Recovery/'+file.split('/').at(-1);
  const run=args=>execFileSync('rclone',[...args,'--retries','2'],{timeout:180000,maxBuffer:128*1024*1024});
  run(['copyto','--immutable',file,dest]);
  if(!run(['cat',dest]).equals(readFileSync(file))) throw Error('Drive verification failed');
  console.log('Encrypted Drive copy verified');
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const snapshot=await readD1(readFileSync(join(dir,'d1-read'),'utf8').trim());
  if(!snapshot.data.migration_state[0]?.[1]) throw Error('D1 is still in staging');
  replicate(save(snapshot));
}
