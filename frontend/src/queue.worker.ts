import {timed} from '../../src/operation-timing';
import {errorMessage} from '../../src/queue/funding';
/// <reference lib="webworker" />
import {ElectrumTransportError} from '../../src/electrum-core';
import {BrowserElectrumProvider} from '../../src/electrum-wss';
import {emptyQueueIndex,scanQueueIndex,scanQueueMempool,type QueueCandidate} from '../../src/queue/public-index';
import {confirmedWalletTransaction} from '../../src/electrum-wallet';
import {ProviderVerificationError} from '../../src/verified-providers';
import {readQueueCatalog} from '../../src/queue/catalog';
import {QueueIndexer} from '../../src/queue/chain';
import {QueueWallet,BrowserQueueStore,warmQueueVerification} from '../../src/queue/wallet';
import {json} from '../../src/arena-core';
import {v3Config} from './v3Config';
import {providerConflictStore} from './providerConflictStore';
import {queueArchiveStore} from './queueArchiveStore';
const workerEnv:Record<string,string|undefined>=import.meta.env;
const options=v3Config({...workerEnv,VITE_V3_NETWORK:self.name.split(':')[0]}),readOnly=self.name.endsWith(':read'),recovery=self.name.endsWith(':recovery:read');
if(readOnly)options.allowBroadcast=false;
const provider=new BrowserElectrumProvider(options),store=new BrowserQueueStore(options.network),scope=self as unknown as DedicatedWorkerGlobalScope;
const publicScan=emptyQueueIndex(options.network);
const mempool=new Map<string,QueueCandidate>();
const mempoolProvider=self.name.endsWith(':mempool:read')?new BrowserElectrumProvider({...options,timeoutMs:2500}):undefined;
const displayIndexers=new Map<string,QueueIndexer>();
let failure=false;
const messages:Record<string,string>={'preparation-planning':'Calculating the fastest vault-creation path','wallet-input-verification':'Checking wallet inputs and ancestry','prepare':'Preparing your transaction','wallet-address-discovery':'Finding available wallet funds','independent-provider-verification':'Verifying blockchain information on independent providers','legacy-reservation-reconciliation':'Checking relevant old wallet requests','fee-policy':'Checking current verified fee policy','authorize':'Checking wallet inputs before signing','retain':'Verifying signed transaction','submit':'Broadcasting transaction','advance':'Verifying preparation and preparing the next transaction'};
let stage='Verifying blockchain information';
provider.onStage=value=>{stage=messages[value]??'Checking transaction recovery';scope.postMessage({type:'progress',message:stage});};
provider.onTiming=timing=>scope.postMessage({type:'timing',timing});
provider.onVerificationProgress=message=>scope.postMessage({type:'progress',message});
let queueWallet:QueueWallet|undefined,conflictReady:Promise<void>|undefined;
const loadConflicts=()=>conflictReady??=providerConflictStore(options.network).then(async s=>{provider.unresolvedChainPeers=new Set(await s.read());provider.persistChainConflict=async peers=>{try{await s.save(peers);}catch(e){failure=true;throw e;}};}).catch(()=>{failure=true;});
function frames(error:unknown) {
 return import.meta.env.DEV&&error instanceof Error?error.stack?.split('\n').slice(1,9).filter(line=>/^\s+at /.test(line)).join('\n'):undefined;
}
scope.addEventListener('unhandledrejection', event=>{
 event.preventDefault();
 scope.postMessage({type:'fatal',frames:frames(event.reason)});
});
let pending:Promise<void>=Promise.resolve();
// Background sockets share immutable evidence with the financial worker, but
// never take its journal lock or queue ahead of retain/authorize/submit.
let background:ReturnType<typeof provider.backgroundReader>|undefined;
let warming=false;
let nextWarm:{keys:import('../../src/transactions-core').WalletKey[];config?:import('../../src/queue/chain').Config}|undefined;
async function warm(){
 if(warming)return;
 warming=true;
 try{
  await loadConflicts();
  const reader=background??=provider.backgroundReader();
  reader.onTiming=provider.onTiming;
  reader.persistChainConflict=async hosts=>{
   if(!hosts.length)return; // Only foreground quorum checks can clear a conflict.
   for(const host of hosts)provider.unresolvedChainPeers.add(host);
   await provider.persistChainConflict?.([...provider.unresolvedChainPeers]);
  };
  while(nextWarm&&!failure){
   const {keys,config}=nextWarm;nextWarm=undefined;
   try{await warmQueueVerification(reader,keys,config);}catch{/* Fresh financial checks remain mandatory. */}
  }
 }finally{warming=false;}
}
scope.onmessage=event=>{
 if(!readOnly&&event.data.type==='warm'){nextWarm=event.data;void warm();return;}
 if(event.data.intent?.operation==='invalidate')nextWarm=undefined;
 pending=pending.catch(()=>{}).then(async()=>{const {id,intent,keys=[]}=event.data;const heartbeat=readOnly?undefined:setInterval(()=>scope.postMessage({type:'heartbeat',id,message:'Still checking blockchain information: '+stage}),5000);try{
 const operation=String(intent.operation),reading=['list','reportedQueue','catalog','owned','discover','discoverMempool','creationStatus'].includes(operation);
 const reconciling=recovery&&operation==='reconcileOutstanding';
 if(readOnly&&!reading&&!reconciling)throw Error('Read-only queue worker cannot sign, journal or broadcast');
 if(!['list','discover','discoverMempool','reportedQueue','catalog'].includes(operation)){
  await loadConflicts();
  if(failure)throw Error('Provider conflict evidence is unavailable');
 }
 const run=async()=>{let result;
 if(reconciling){
  // Verify off the wallet lane. Only take its lock for the journal write, and
  // skip the write if another operation changed this evidence in the meantime.
  const saved=await store.list(),originals=new Map(saved.map(op=>[op.id,op]));
  const changes=new Map<string,(typeof saved)[number]>();
  const wallet=new QueueWallet(provider,{list:async()=>structuredClone(saved),save:async op=>{changes.set(op.id,op);}});
  const checked=await wallet.reconcileOutstanding(intent.id,intent.owner,intent.inspect===true,intent.release===true);
  for(const [id,op] of changes)if(json(originals.get(id))===json(op))changes.delete(id);
  if(!changes.size)return intent.inspect===true?checked:undefined;
  return scope.navigator.locks.request('arena-'+options.network+'-queue',{ifAvailable:true},async lock=>{
   if(!lock)return;
   const current=await store.list();
   if([...changes.keys()].some(id=>json(originals.get(id))!==json(current.find(op=>op.id===id))))return;
   await store.saveAll([...changes.values()]);
   return changes.get(intent.id);
  });
 }
 if(operation==='list')result=await store.list();
 else if(operation==='discover'){
  const summary=await scanQueueIndex(publicScan,provider,12000,new Set<string>(intent.published));
  result={...summary,vaults:Object.values(publicScan.vaults)};
 }
 else if(operation==='discoverMempool'){
  if(!mempoolProvider)throw Error('Mempool discovery requires its read-only worker');
  result=await scanQueueMempool(mempoolProvider,mempool,new Set<string>(intent.published),new Set<string>(intent.priority));
 }
 else if(operation==='creationStatus'){
  const tx=await confirmedWalletTransaction(provider,intent.txid);
  result={confirmed:tx.confirmations>0};
 }
 else if(operation==='catalog'){
  await readQueueCatalog(provider,intent.targets,value=>scope.postMessage({type:'catalogObservation',id,value}));
 }
 else if(operation==='reportedQueue'){
  const key=JSON.stringify(intent.config,(_,value)=>typeof value==='bigint'?value.toString():value);
  const index=displayIndexers.get(key)??new QueueIndexer(provider,intent.config);
  displayIndexers.delete(key);displayIndexers.set(key,index);
  if(displayIndexers.size>40)displayIndexers.delete(displayIndexers.keys().next().value!);
  result=await index.reportedDisplay(intent.clock===true,true);
 }
 else if(operation==='owned'){
  const {config,owner}=intent;
  const cached=await queueArchiveStore(options.network).then(store=>store.read(config,owner)).catch(()=>undefined);
  const indexed=await new QueueIndexer(provider,config).archive(owner,cached?.checkpoint);
  await queueArchiveStore(options.network).then(store=>store.save(config,owner,indexed)).catch(()=>{});
  result=indexed.rows;
 }
 else {
  const wallet=queueWallet??=new QueueWallet(provider,store);
  if(operation==='invalidate')result=wallet.invalidateReviews();
  else if(operation==='previewCreate')result=await wallet.prepare(intent.intent,keys,undefined,undefined,intent.discoveryId,'preview');
  else if(operation==='acceptCreateReview')result=await wallet.prepare(intent.draft.intent,keys,undefined,undefined,undefined,intent.draft);
  else if(operation==='prepare')result=await wallet.prepare(intent.intent,keys,undefined,undefined,intent.discoveryId);
  else if(operation==='advance')result=await wallet.advance(intent.id,keys,intent.retry===true);
  else if(operation==='inspectSubmission')result=await wallet.inspectSubmission(intent.id);
  else if(operation==='confirm')result=await wallet.confirm(intent.id);
  else if(operation==='authorize')result=await wallet.authorize(intent.id);
  else if(operation==='retain')result=await wallet.retain(intent.id,intent.raw);
  else if(operation==='beginSigning')result=await wallet.beginSigning(intent.id);
  else if(operation==='signingFailed')result=await wallet.signingFailed(intent.id,intent.rejected===true,intent.notRequested===true,intent.protectedInput===true,intent.attempt);
  else if(operation==='submit')result=await wallet.broadcast(intent.id);
  else if(operation==='resume')result=await wallet.resume(intent.id,keys,intent.retry===true,intent.discoveryId);
  else if(operation==='discard')result=await wallet.discard(intent.id);
  else throw Error('Unsupported queue operation');
 }
 return result;};
 if(!reading&&!scope.navigator.locks)throw Error('Queue transactions require Web Locks');
 const result=reading||reconciling?await run():await scope.navigator.locks.request('arena-'+options.network+'-queue',{ifAvailable:true},async lock=>{if(!lock)throw Error('Another tab is updating this queue wallet');return timed(provider,operation,run);});
 scope.postMessage({id,result});
 }catch(error){
  const data=error as {summary?:string;details?:Record<string,unknown>};
  const details=error instanceof ProviderVerificationError?{...data.details,verification:error.category}:data?.details;
  scope.postMessage({id,error:errorMessage(error),category:error instanceof ElectrumTransportError?'electrum-transport':undefined,transportReason:error instanceof ElectrumTransportError?`lost its Electrum connection (${error.reason})`:undefined,frames:frames(error),summary:data?.summary,details});
 }finally{clearInterval(heartbeat);}});};

scope.postMessage({type:'ready'});
