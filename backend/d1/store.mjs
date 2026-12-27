import { isDeepStrictEqual } from 'node:util';

const original = Symbol('original');
const jsonFields = new Set(['payload','role_original','playback','timers','templates','wheel','reveal','email','embedding','dates']);
const now = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const encode = v => typeof v === 'boolean' ? Number(v) : Array.isArray(v) ? JSON.stringify(v) : v;
export function createStore(db) {
  // Shared application queries only. Auth queries go straight through Better Auth.
  async function query(sql, values=[]) {
    const params=[];
    const statement=sql
      .replace(/now\(\) \+ interval '(\d+ (?:days|hour|minutes))'/g, (_,offset)=>"strftime('%Y-%m-%dT%H:%M:%fZ','now','+"+offset+"')")
      .replaceAll('now()',now)
      .replaceAll("role_original #>> '{}'", ()=>"role_original ->> '$'")
      .replaceAll('::numeric','').replaceAll('::jsonb','')
      .replace(/\$(\d+)/g,(_,i)=>{params.push(encode(values[Number(i)-1]));return '?';});
    const {results,meta}=await db.prepare(statement).bind(...params).all();
    const rows=results.map(row=>{
      const parsed={...row};
      if(row.payload) parsed[original]=row.payload;
      for(const [key,v] of Object.entries(row)) {
        if(v!==null && jsonFields.has(key)) parsed[key]=JSON.parse(v);
        if(key==='interesting'||key==='read_messages') parsed[key]=!!v;
      }
      return parsed;
    });
    return {rows,rowCount:meta.changes||rows.length};
  }

  // Wheel writes do not change the account revision. Guard the exact JSON as
  // well, so an edit cannot overwrite a concurrent reveal, pause or resume.
  async function mutate(userId, change, revision, keyHash) {
    for(let attempt=0;attempt<4;attempt++) {
      const row=(await query('SELECT * FROM timer_accounts WHERE user_id=$1',[userId])).rows[0];
      if(!row || (revision!==undefined && String(row.revision)!==String(revision))) break;
      const old=row[original];
      const next=change(row.payload);
      if(!next) break;
      const guard=keyHash!==undefined ? " AND EXISTS (SELECT 1 FROM timer_mcp_keys WHERE user_id=$1 AND key_hash=$5 AND expires_at>now() AND scope='timers:write')" : '';
      const bump=revision===undefined?'':',revision=revision+1,updated_at=now()';
      const saved=await query('UPDATE timer_accounts SET payload=$2'+bump+
        ' WHERE user_id=$1 AND revision=$3 AND payload=$4'+guard+' RETURNING *',
        [userId,JSON.stringify(next),row.revision,old,keyHash]);
      if(saved.rows.length) return saved;
    }
    return {rows:[],rowCount:0};
  }
  const wheelFor=(p,id)=>p.timers?.find(t=>t.id===id && t.style==='wheel');
  return {
    query, d1:true,
    async due(cutoff) {
      const {rows}=await query(`SELECT k.*, t.value->'wheel' AS wheel, c.refresh_ciphertext, c.gmail_address
        FROM wheel_gmail_decision_keys k JOIN wheel_gmail_connections c ON c.user_id=k.user_id AND c.read_messages
        JOIN timer_accounts a ON a.user_id=k.user_id JOIN json_each(a.payload,'$.timers') t
        WHERE k.scan_after<=now() AND t.value->>'id'=k.timer_id AND t.value->>'style'='wheel'
        AND t.value->'wheel'->'gmailDecision' IS NOT NULL AND lower(trim(a.role_original #>> '{}')) IN ('owner','beta tester')
        AND CAST(t.value->'wheel'->>'cutoff' AS INTEGER)>=$1 ORDER BY k.scan_after LIMIT 12`,[cutoff]);
      const claimed=await Promise.all(rows.map(async row=>{
        const claim=await query(`UPDATE wheel_gmail_decision_keys SET scan_after=now() + interval '2 minutes'
          WHERE user_id=$1 AND timer_id=$2 AND ciphertext=$3 AND scan_after<=now()
          AND EXISTS (SELECT 1 FROM wheel_gmail_connections WHERE user_id=$1 AND refresh_ciphertext=$4 AND read_messages)
          RETURNING timer_id`,[row.user_id,row.timer_id,row.ciphertext,row.refresh_ciphertext]);
        return claim.rows.length && row;
      }));
      return {rows:claimed.filter(Boolean)};
    },
    async match(user,timer,key,trigger,at,refresh,since,cutoff,decision) {
      const [row]=(await query('SELECT payload FROM timer_accounts WHERE user_id=$1',[user])).rows;
      const wheel=row && wheelFor(row.payload,timer)?.wheel;
      if(!wheel || wheel.startedAt!==since || wheel.cutoff!==cutoff || !isDeepStrictEqual(wheel.gmailDecision,decision)) return {rows:[]};
      return query(`UPDATE wheel_gmail_decision_keys AS k SET match_trigger=$4,
        match_at=CASE WHEN match_trigger=$4 AND match_at<$5 THEN match_at ELSE $5 END
        WHERE user_id=$1 AND timer_id=$2 AND ciphertext=$3 AND EXISTS (
          SELECT 1 FROM wheel_gmail_connections c JOIN timer_accounts a ON a.user_id=c.user_id
          WHERE c.user_id=$1 AND c.refresh_ciphertext=$6 AND c.read_messages
          AND lower(trim(a.role_original #>> '{}')) IN ('owner','beta tester') AND a.payload=$7)
        RETURNING match_at`,[user,timer,key,trigger,at,refresh,row[original]]);
    },
    patch:(id,patch,revision,key)=>mutate(id,p=>({...p,...patch}),revision,key),
    playback:(id,timer,paused)=>mutate(id,p=>{
      if(!wheelFor(p,timer)) return;
      const flags={...p.wheelPlayback,[timer]:true};
      if(!paused) delete flags[timer];
      return {...p,wheelPlayback:flags};
    }),
    async board(id,timer) {
      const [row]=(await query('SELECT role_original,payload FROM timer_accounts WHERE user_id=$1',[id])).rows;
      return {rows:row?[{role_original:row.role_original,wheel:wheelFor(row.payload,timer)?.wheel,reveal:row.payload.wheelReveal?.[timer]}]:[]};
    },
    async reveal(id,timer,wheel,value,delay) {
      const saved=await mutate(id,p=>{
        if(!isDeepStrictEqual(wheelFor(p,timer)?.wheel,wheel)) return;
        const old=p.wheelReveal?.[timer];
        const reveal=old?.trigger===value.trigger && old.at>=value.at ? old : {...value,revealAt:Date.now()+delay};
        return {...p,wheelReveal:{...p.wheelReveal,[timer]:reveal}};
      });
      return {rows:saved.rows.map(r=>({reveal:r.payload.wheelReveal[timer]}))};
    }
  };
}
