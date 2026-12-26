import { endpoint } from './http.mjs';
import { DatabaseSync } from 'node:sqlite';
import { schema,tables,digest,verify } from './snapshot.mjs';

// D1's export API needs a write-capable credential. Never send it to the
// signed download URL. Do not log the URL or persist plaintext SQL.
export async function exportD1(token) {
  let bookmark;
  for(let i=0;i<40;i++) {
    const response=await fetch(endpoint.replace(/query$/,'export'),{
      method:'POST', redirect:'error',signal:AbortSignal.timeout(30000),
      headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
      body:JSON.stringify({output_format:'polling',current_bookmark:bookmark})
    });
    const {result,success}=await response.json();
    if(!success || result.status==='error') throw Error('Export unavailable');
    if(result.status==='complete') {
      const url=new URL(result.result.signed_url);
      if(url.protocol!=='https:') throw Error('Invalid download URL');
      const file=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(90000)});
      if(!file.ok) throw Error('Export download failed');
      return fromSql(await file.text());
    }
    bookmark=result.at_bookmark;
    await new Promise(resolve=>setTimeout(resolve,1500));
  }
  throw Error('Export timeout');
}

export function fromSql(sql) {
  const db=new DatabaseSync(':memory:',{allowExtension:false});
  try {
    db.exec('PRAGMA trusted_schema=OFF; BEGIN;'+sql+'\nCOMMIT;');
    const layout=db.prepare("SELECT m.name AS t,p.name AS c FROM sqlite_schema m JOIN pragma_table_info(m.name) p WHERE m.type='table' AND m.name NOT GLOB '_cf_*' AND m.name NOT GLOB 'sqlite_*'").all();
    if(digest(layout.map(r=>[r.t,r.c]))!==digest(Object.entries(tables).flatMap(([t,cols])=>cols.map(c=>[t,c])))) throw Error('Unexpected export schema');
    const data={};
    for(const [name,cols] of Object.entries(tables)) {
      data[name]=db.prepare('SELECT * FROM "'+name+'"').all().map(row=>cols.map(c=>row[c]));
    }
    const snapshot={source:'d1-export',date:new Date().toISOString(),schema,data};
    verify(snapshot);
    return snapshot;
  } finally { db.close(); }
}
