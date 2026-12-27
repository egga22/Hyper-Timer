import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes,createHash } from 'node:crypto';
import { application } from '../backend/d1/index.mjs';
import { createStore } from '../backend/d1/store.mjs';
import { schema, tables, pack, unpack, verify } from '../backend/d1/snapshot.mjs';
import { addMcpOAuth } from '../backend/mcp-auth.mjs';
import { Hono } from 'hono';

const origin='https://test.example';
function fixture(t) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(schema);
  const binding={
    prepare(sql) {
      const stmt=db.prepare(sql);
      return {bind(...args) {
        return {async all() {
          const results=stmt.all(...JSON.parse(JSON.stringify(args)));
          return {results,meta:db.prepare('SELECT changes() AS changes').get()};
        }};
      }};
    },
    exec:sql=>db.exec(sql),
    batch(){throw Error('Unexpected batch');}
  };
  const app=application({API_URL:origin,ALLOWED_ORIGINS:origin,BETTER_AUTH_SECRET:crypto.randomUUID(),SIGNUPS_ENABLED:'true'},binding);
  const send=(path,body,token,rev)=>app.request(origin+path,{
    method:rev?'PATCH':body?'POST':'GET',
    headers:{'Content-Type':'application/json',Origin:origin,...(token?{Authorization:'Bearer '+token}:{}),...(rev?{'If-Match':rev}:{})},
    body:body?JSON.stringify(body):undefined
  });
  return {db,send,pool:createStore(binding)};
}

test('D1 gates access, authenticates users and rejects stale or unauthorized writes',async t=>{
  const {db,send}=fixture(t);
  const data={email:'test@example.com',password:crypto.randomUUID(),name:'Test'};
  assert.equal((await send('/auth/sign-up/email',data)).status,503);
  db.exec('UPDATE migration_state SET ready=1');
  assert.equal((await send('/auth/sign-up/email',data)).status,200);
  assert.equal((await send('/auth/sign-in/email',{...data,password:'incorrect'})).status,401);
  const {token}=await (await send('/auth/sign-in/email',data)).json();
  assert.ok(token);
  const account=await (await send('/account',null,token)).json();
  assert.equal(account.Role,'Standard');
  const save=body=>send('/account',body,token,account.revision);
  assert.equal((await save({Role:'Owner'})).status,400);
  const responses=await Promise.all([save({timers:[{id:'one'}]}),save({timers:[{id:'two'}]})]);
  assert.deepEqual(responses.map(r=>r.status).sort(),[200,409]);
  assert.equal((await (await send('/account',null,token)).json()).timers.length,1);
  assert.equal((await send('/auth/sign-out',{},token)).status,200);
  assert.equal((await send('/account',null,token)).status,401);
});

function seed(db) {
  db.exec(`INSERT INTO user (id,name,email,createdAt,updatedAt) VALUES ('u','Tester','test@example.com','2026','2026');
    INSERT INTO timer_accounts(user_id,legacy_id,email_original,role_original,payload)
    VALUES ('u','l','test@example.com','"Owner"','{ "timers": [{"id":"t","style":"wheel","wheel":{"startedAt":1,"cutoff":10,"gmailDecision":{"label":"l"}}}],"extra":1.00 }');
    INSERT INTO wheel_gmail_connections(user_id,refresh_ciphertext,read_messages) VALUES ('u','refresh',1);
    INSERT INTO wheel_gmail_decision_keys(user_id,timer_id,ciphertext) VALUES ('u','t','key');
    UPDATE migration_state SET ready=1;`);
}
test('D1 preserves wheel state, guards credentials and verifies encrypted restores',async t=>{
  const {db,pool}=fixture(t);
  seed(db);
  assert.equal((await pool.due(1)).rows.length,1);
  assert.equal((await pool.due(1)).rows.length,0);
  const match=key=>pool.match('u','t',key,'trigger',5,'refresh',1,10,{label:'l'});
  assert.equal((await match('wrong')).rows.length,0);
  assert.equal((await match('key')).rows[0].match_at,5);
  await pool.playback('u','t',true);
  const [{wheel}]=(await pool.board('u','t')).rows;
  await pool.reveal('u','t',wheel,{trigger:'test',at:10},10);
  assert.equal((await pool.patch('u',{templates:[]},'1','revoked')).rows.length,0);
  const {payload}= (await pool.patch('u',{templates:[]},'1')).rows[0];
  assert.equal(payload.wheelPlayback.t,true);
  assert.equal(payload.wheelReveal.t.at,10);
  assert.equal(payload.extra,1);
  const key=randomBytes(32);
  const data=Object.fromEntries(Object.keys(tables).map(name=>[name,db.prepare('SELECT * FROM "'+name+'"').all().map(Object.values)]));
  const encrypted=pack({schema,data},key);
  verify(unpack(encrypted,key));
  encrypted[30]^=1;
  assert.throws(()=>unpack(encrypted,key));
});

test('D1 consumes OAuth grants once and refuses expanded refresh scopes',async t=>{
  const {db,pool}=fixture(t);
  seed(db);
  const app=new Hono();
  const redirectUri='https://example.com/redirect';
  const hash=(s,enc='hex')=>createHash('sha256').update(s).digest(enc);
  const code='c'.repeat(43),verifier='v'.repeat(64);
  db.exec("INSERT INTO timer_mcp_keys VALUES ('id','key','u','name','timers:read','2099')");
  db.prepare("INSERT INTO timer_mcp_oauth_grants(code_hash,key_hash,client_id,redirect_uri,scope,code_challenge,expires_at) VALUES (?,'key','client',?,'timers:read offline_access',?,'2099')").run(hash(code),redirectUri,hash(verifier,'base64url'));
  addMcpOAuth(app,{pool,oauth:{apiUrl:origin,clientId:'client',clientSecret:'test',redirectUri},verifyKey:async()=>null});
  const exchange=params=>app.request(origin+'/mcp/oauth/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({client_id:'client',client_secret:'test',resource:origin+'/mcp',...params})});
  const grant={grant_type:'authorization_code',code,redirect_uri:redirectUri,code_verifier:verifier};
  const response=await exchange(grant);
  assert.equal(response.status,200);
  assert.equal((await exchange(grant)).status,400);
  const {refresh_token}=await response.json();
  assert.ok(refresh_token);
  const refresh={grant_type:'refresh_token',refresh_token};
  assert.equal((await exchange({...refresh,scope:'timers:write offline_access'})).status,400);
  assert.equal((await exchange({...refresh,scope:'offline_access timers:read'})).status,200);
  assert.equal((await exchange(refresh)).status,400);
});
