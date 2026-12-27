import { readFileSync, openSync, closeSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { dir, unpack, restore } from './snapshot.mjs';

const [, , archive, target, keyFile=dir+'/key']=process.argv;
if(!archive || !target) throw Error('Expected archive, new SQLite database path and optional key file');
const snapshot=unpack(readFileSync(archive),readFileSync(keyFile));
closeSync(openSync(target,'wx',0o600));
const db=new DatabaseSync(target);
try {
  restore(snapshot,db);
  console.log('Restored and verified',snapshot.date,Object.keys(snapshot.data).length,'tables.');
} finally { db.close(); }
