import type {Operation,Store} from './wallet.js';

export class BrowserQueueStore implements Store {
 private db?:Promise<IDBDatabase>;
 constructor(readonly network:string){if(!['mainnet','chipnet','regtest'].includes(network))throw Error('Unsupported queue journal network');}
 private open(){return this.db??=new Promise<IDBDatabase>((resolve,reject)=>{const r=indexedDB.open('staking-arena-queue-'+this.network,1);r.onupgradeneeded=()=>r.result.createObjectStore('operations');r.onerror=()=>reject(r.error);r.onblocked=()=>reject(Error('Queue journal is blocked by another tab'));r.onsuccess=()=>resolve(r.result);});}
 async list(){const db=await this.open();return new Promise<Operation[]>((resolve,reject)=>{const t=db.transaction('operations'),r=t.objectStore('operations').getAll();r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});}
 async save(op:Operation){await this.saveAll([op]);}
 async saveAll(ops:Operation[]){if(ops.some(op=>op.network&&op.network!==this.network))throw Error('Queue journal network mismatch');const db=await this.open();await new Promise<void>((resolve,reject)=>{const t=db.transaction('operations','readwrite',{durability:'strict'});for(const op of ops)t.objectStore('operations').put(op,op.id);t.oncomplete=()=>resolve();t.onerror=()=>reject(t.error);t.onabort=()=>reject(t.error);});}
}

// Last resort when no financial worker can receive the wallet response.
// Never authorize, promote, or broadcast unvalidated bytes on the UI thread.
export async function preserveSignature(network:string,id:string,raw:string){
 const store=new BrowserQueueStore(network);
 await navigator.locks.request('arena-'+network+'-queue',async()=>{
  const op=(await store.list()).find(o=>o.id===id);
  if(!op||op.network&&op.network!==network)throw Error('Missing signing request');
  if(op.raw===raw||op.signedEvidence===raw)return;
  if(op.raw||op.signedEvidence||op.txid||!['requested','uncertain'].includes(op.signing))throw Error('Signing request changed');
  await store.save({...op,reservationReleased:undefined,reservationEvidence:undefined,signedEvidence:raw,signing:'uncertain',error:'Wallet response saved for inspection. Verification did not finish.'});
 });
}
