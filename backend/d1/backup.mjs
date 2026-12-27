import {readFileSync} from 'node:fs';
import {dir,readD1,save,replicate} from './snapshot.mjs';
import {exportD1} from './export.mjs';

try {
  const secret=name=>readFileSync(dir+'/'+name,'utf8').trim();
  let snapshot;
  try { snapshot=await readD1(secret('d1-read')); }
  catch {
    console.warn('Query snapshot unavailable. Trying SQL export.');
    snapshot=await exportD1(secret('d1-write'));
  }
  if(!snapshot.data.migration_state[0]?.[1]) throw Error('Still staging');
  replicate(save(snapshot));
} catch {
  console.error(new Date().toISOString(),'Backup failed. Inspect D1 and Drive access.');
  process.exitCode=1;
}
