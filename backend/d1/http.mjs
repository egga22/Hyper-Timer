export const endpoint='https://api.cloudflare.com/client/v4/accounts/4b4524ebf9c9b893acd573238fa9c804/d1/database/e525dcd4-c493-4a42-8a2b-0371727267d2/query';
export async function request(token,sql,params=[]) {
  const response=await fetch(endpoint,{method:'POST',redirect:'error',signal:AbortSignal.timeout(30000),
    headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({sql,params})});
  const json=await response.json();
  if(json.errors?.some(error=>error.code===7500 && /daily row (read|write) limit/i.test(error.message))) {
    throw Object.assign(new Error('D1 daily quota exhausted'),{code:'D1_QUOTA'});
  }
  if(!response.ok || !json.success || !json.result?.every(r=>r.success)) throw Error('D1 failed '+response.status+' '+json.errors?.[0]?.code);
  return json.result;
}
