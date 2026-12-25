import {alternativeFunding,outpoint,protectedCoin,protectedFundingMessage} from '../funding-eligibility.js';
import {canReleaseReservation,legacyAnchors,needsQueueRecovery,unknownSigning,unsignedReview} from './reservation-policy.js';
import {boundedMap} from '../bounded-map.js';
import {timed} from '../operation-timing.js';
import {BchFundingError,TokenFundingError,errorMessage} from './funding.js';
import {TransactionBuilder,placeholderP2PKHUnlocker,placeholderSignature,type SpendableUtxo} from 'cashscript';
import {binToHex,hexToBin,decodeTransaction,hashTransaction,type Transaction} from '@bitauth/libauth';
import {ChainExtension,decodeRawTransaction,type ElectrumCore} from '../electrum-core.js';
import {verifyCoins,verifyCoinsAcrossPeers,confirmedWalletTransaction,walletPeers} from '../electrum-wallet.js';
import {walletAddress,walletScript,validateWalletSigned,type WalletKey,type WalletCoin,type BrowserPlan} from '../transactions-core.js';
import {ProviderVerificationError,verifiedProviders} from '../verified-providers.js';
import {ancestryVerifier} from '../zero-conf.js';
import {tickContext} from '../consensus-clock.js';
import {transactionFinal} from '../consensus-clock.js';
import {validateNewTime} from '../v3/time-policy.js';
import {json} from '../arena-core.js';
import {QueueIndexer,type Config} from './chain.js';
import {authenticateGenesis,insertionPoint,cancellationPoint,genesisStateIndex} from './indexer.js';
import {policyRate} from './fees.js';
import * as q from './protocol.js';
import {creationSequence,isConfirmed,type CreationQuote} from './preparation.js';
export type Intent={kind:'recover';operationId:string}|{kind:'create';parameters:q.Parameters}|{kind:'insert';config:Config;terms:q.Score}|{kind:'cancel';config:Config;offerId:string}|{kind:'withdraw';config:Config;offerId:string;claimTxid?:string}|{kind:'claim';config:Config;expectedHead?:string};
export interface Operation {
 id:string;intent:Intent;owner:WalletKey;keys:WalletKey[];stage:'review'|'signed'|'pending'|'confirmed'|'conflict'|'discarded';
 referenceVault?:SpendableUtxo;
 queueCoin?:SpendableUtxo;seed?:SpendableUtxo;
 history?:{step:string;raw:string;txid:string}[];
 recovery?:{operationId:string;transactionId:string;seal:string};recoveryResolved?:boolean;supersededBy?:string;
 reservationReleased?:boolean;
 reservationEvidence?:{kind:'verified-unspent-inputs';tip:string;inputCount:number;bch:string};
 network?:'mainnet'|'chipnet'|'regtest';reservationResolution?:'confirmed'|'conflict'|'unresolved';
 preparationReleased?:boolean;
 step:'action'|'wallet-preparation'|'wallet-recovery';quote?:CreationQuote;completed?:number;spentFees?:string;parent?:string;next?:string;approved?:boolean;reservations?:SpendableUtxo[];plan:BrowserPlan;sources:SpendableUtxo[];rate:bigint;signedEvidence?:string;raw?:string;txid?:string;verifiedAt?:number;error?:string;
 config?:Config;offerId?:string;walletDebit?:string;
 submissionRecovery?:'waiting-verification'|'rebroadcast'|'inspect';submissionObserved?:boolean;
 signingAttempt?:string;protectedInputs?:string[];refusedSets?:string[][];
 signing:'unsigned'|'requested'|'rejected'|'uncertain'|'signed';
}
export interface Store {list():Promise<Operation[]>;save(op:Operation):Promise<void>}
export interface FundingEvidence {reported:string;available:string;reserved:string;restricted:string;eligibleGenesis:number;addresses:number;reservations:{id:string;step:string;txid?:string;satoshis:string;reason:string;reappeared?:boolean}[]}
const reservationInputs=(op:Operation)=>[...op.sources,...(op.reservations??[]),...legacyAnchors(op)];
function refusalSets(op:Operation){
 return [...(op.refusedSets??[]),...(op.protectedInputs?.length?[op.protectedInputs]:[])];
}
function protectedFundingFailure(){
 return Object.assign(Error(protectedFundingMessage),{details:{code:'protected-funding'}});
}
function spendsSource(tx:{vin:{txid:string;vout:number}[]},sources:SpendableUtxo[]){
 return tx.vin.some(i=>sources.some(u=>i.txid===u.txid&&i.vout===u.vout));
}
function matchesSignedSources(tx:Transaction,sources:SpendableUtxo[]){
 const points=new Set(sources.map(outpoint));
 return points.size>0&&points.size===sources.length&&tx.inputs.length===points.size&&
  tx.inputs.every(i=>points.delete(binToHex(i.outpointTransactionHash)+':'+i.outpointIndex));
}
const readFeeRate=async(p:ElectrumCore)=>policyRate(await p.request('blockchain.relayfee'));
/** Speculative reads never authorize a plan or change a reservation. */
export async function warmQueueVerification(p:ElectrumCore,keys:WalletKey[],config?:Config){
 return timed(p,'background-verification',async()=>{
  const scripts=keys.slice(0,6).map(key=>walletScript(key.publicKey));
  const candidates=scripts.length?await p.session(()=>boundedMap(scripts,4,script=>p.reportedUtxosForLockingBytecode(script))):[];
  const inputs=candidates.flat().filter(u=>!protectedCoin(u,p.walletIdentities)).sort((a,b)=>a.satoshis>b.satoshis?-1:1).slice(0,16);
  const index=config&&new QueueIndexer(p,config);
  await verifyCoinsAcrossPeers(p,inputs,true,undefined,{verifyOrigin:index?(source,ancestry)=>index.authenticateOrigin(source,ancestry):undefined});
 });
}
/** Plans, public derivation paths and signed bytes are durable; private keys
 * never enter this service. All actions share the same approval/broadcast path. */
export class QueueWallet {
 private acceptedPreparation?:string;
 private preliminary?:{scope:string;key:string;sequence:ReturnType<typeof creationSequence>};
 private discovery?:{id:string;peer:string;rows:Map<string,SpendableUtxo[]>;rate:bigint};
 private readonly reviewed=new Map<string,{seal:string;tip?:string;height?:number;authorizedAt?:number}>();
 invalidateReviews(){this.acceptedPreparation=undefined;this.reviewed.clear();this.discovery=undefined;this.preliminary=undefined;}
 private seal(op:Operation){return json({intent:op.intent,owner:op.owner,keys:op.keys,step:op.step,plan:op.plan,sources:op.sources,rate:op.rate,config:op.config,offerId:op.offerId,network:op.network,quote:op.quote,completed:op.completed,spentFees:op.spentFees,parent:op.parent,reservations:op.reservations,referenceVault:op.referenceVault,recovery:op.recovery});}
 constructor(readonly provider:ElectrumCore,readonly store:Store){}
 async get(id:string){const op=(await this.store.list()).find(o=>o.id===id);if(!op)throw Error('Unknown queue operation');if(op.network&&op.network!==this.network())throw Error('Queue journal network mismatch');if(!['action','wallet-preparation','wallet-recovery'].includes(op.step))throw Error('Legacy transaction evidence requires manual inspection');return op;}
 private funding(coin:WalletCoin):q.Funding{return {input:coin.utxo,unlocker:placeholderP2PKHUnlocker(walletAddress(hexToBin(coin.publicKey),this.network()))};}
 private network(){const network=String(this.provider.network);if(!['mainnet','chipnet','regtest'].includes(network))throw Error('Unsupported queue network');return network as 'mainnet'|'chipnet'|'regtest';}
 private authorization(owner:WalletKey){return {publicKey:hexToBin(owner.publicKey),authorization:placeholderSignature()};}
 private async rate(){return timed(this.provider,'fee-policy',()=>verifiedProviders(this.provider,walletPeers(this.provider),async(_peer,p)=>{const tip=await p.tip(),rate=policyRate(await p.request('blockchain.relayfee'));return {value:{rate,tip:tip.hash,height:tip.height},tip,identity:tip.hash+':'+rate};},{parallel:true}));}
 private async reportedFunding(scripts:Map<string,WalletKey>,discoveryId?:string){
  const p=this.provider;
  return timed(p,'wallet-address-discovery',()=>p.session(async()=>{
   const cached=this.discovery;
   const batch=discoveryId && cached?.id===discoveryId && cached.peer===p.endpoint ? cached :
    {id:discoveryId,peer:p.endpoint,rows:new Map<string,SpendableUtxo[]>(),rate:policyRate(await p.request('blockchain.relayfee'))};
   const missing=[...scripts.keys()].filter(script=>!batch.rows.has(script));
   const before={...p.requestCounts},start=performance.now();
   const rows=await boundedMap(missing,4,script=>p.reportedUtxosForLockingBytecode(script));
   for(const [i,outputs] of rows.entries())batch.rows.set(missing[i]!,outputs);
   if(discoveryId)this.discovery={...batch,id:discoveryId};
   const requests=Object.fromEntries(Object.entries(p.requestCounts).map(([method,count])=>[method,count-(before[method]??0)]).filter(([,count])=>count));
   p.onTiming?.({stage:'wallet-utxo-retrieval',milliseconds:performance.now()-start,requests,ok:true,addresses:missing.length,repeatedRequestsAvoided:scripts.size-missing.length});
   const coins:WalletCoin[]=[];
   for(const [script,key] of scripts)for(const utxo of batch.rows.get(script)!)if(!utxo.token?.nft)coins.push({...key,utxo});
   return {coins,rate:batch.rate};
  }));
 }
 private async inventory(keys:WalletKey[],id:string,ignoreReservation?:string,discoveryId?:string,draft?:Operation){
  if(!keys.length||keys.length>600||new Set(keys.map(k=>k.path+':'+k.index)).size!==keys.length)throw Error('Invalid wallet descriptor');
  const scripts=new Map<string,WalletKey>();
  for(const key of keys){
   if(!['receive','change','defi'].includes(key.path)||!Number.isInteger(key.index)||key.index<0||key.index>=200)throw Error('Invalid wallet derivation');
   const script=walletScript(key.publicKey);
   if(scripts.has(script))throw Error('Duplicate wallet script');
   scripts.set(script,key);
  }
  let coins:WalletCoin[],rate:bigint;
  if(draft?.reservations?.length){
   if(draft.network!==this.network()||typeof draft.rate!=='bigint'||draft.rate<1n||draft.rate>100n)throw Error('Incompatible vault quote. Review Create Vault again.');
   rate=draft.rate;
   coins=draft.reservations.map(utxo=>{
    const key=utxo.lockingBytecode && scripts.get(utxo.lockingBytecode);
    if(!key||utxo.token?.nft)throw Error('The reviewed funding does not belong to the connected wallet.');
    return {...key,utxo};
   });
  }else ({coins,rate}=await this.reportedFunding(scripts,discoveryId));
  const live=new Set(coins.map(c=>outpoint(c.utxo)));
  if(live.size!==coins.length)throw Error('Duplicate wallet funding');
  coins.sort((a,b)=>outpoint(a.utxo).localeCompare(outpoint(b.utxo)));
  const list=await this.store.list();
  const fundingTxids=new Set(coins.map(coin=>coin.utxo.txid));
  const pendingFunding=new Set(coins.filter(coin=>((coin.utxo as SpendableUtxo&{height?:number}).height??1)<=0).map(coin=>coin.utxo.txid));
  for(const op of list)if(op.txid&&fundingTxids.has(op.txid)&&(!op.network||op.network===this.network()))this.reservePreparationOutputs(op);
  // A provider report cannot release a durable reservation. If a source of an
  // already confirmed or conflicted spend reappears, hold its funds until
  // explicit reconciliation can independently establish the old spend's status.
  const reappeared=(op:Operation)=>!!op.raw&&(op.sources.some(u=>live.has(outpoint(u)))||
   op.preparationReleased&&!!op.txid&&pendingFunding.has(op.txid));
  const records=list.flatMap(op=>{
   if(op.network&&op.network!==this.network()||op.id===id||op.id===ignoreReservation||id.startsWith(op.id+':next')||op.stage==='discarded')return [];
   const restored=reappeared(op);
   const settled=op.stage==='confirmed'&&op.step==='wallet-recovery'||op.stage==='conflict'&&op.reservationResolution==='conflict';
   const active=op.signing==='unsigned'&&this.reviewed.has(op.id);
   const inputs=unknownSigning(op)&&needsQueueRecovery(op)?[...op.sources,...legacyAnchors(op)]:
    restored||active||!settled&&needsQueueRecovery(op)?reservationInputs(op):legacyAnchors(op);
   const points=new Set(inputs.map(outpoint).filter(point=>live.has(point)));
   return points.size?[{op,points,reappeared:restored&&!needsQueueRecovery(op)}]:[];
  });
  const reserved=new Set(records.flatMap(r=>[...r.points]));
  const owner=keys.find(k=>k.path==='receive'&&k.index===0)!.publicKey;
  const mine=list.filter(op=>op.owner?.publicKey===owner&&(!op.network||op.network===this.network()));
  const groups=mine.flatMap(refusalSets);
  const known=new Set(groups.filter(g=>g.length===1).map(g=>g[0]!));
  const combinations=groups.filter(g=>g.length>1&&g.every(point=>live.has(point)));
  const index=this.provider.walletIdentities;
  // A previous shared vault can leave ordinary-looking BCH at output zero
  // of its token genesis. Its signed bytes are already in this wallet's journal.
  for(const op of mine)if(index&&op.raw&&op.txid&&live.has(op.txid+':0')&&!index.observed(op.txid)&&op.intent.kind==='create'&&op.step==='action'){
   try{index.observe(decodeRawTransaction(op.raw,op.txid));}catch{/* Unverified records cannot identify an output. */}
  }
  let protectedFunds=false;
  const available=coins.filter(({utxo})=>{
   const point=outpoint(utxo);
   if(protectedCoin(utxo,index)||known.has(point)){protectedFunds=true;return false;}
   return !reserved.has(point);
  }).sort((a,b)=>a.utxo.satoshis>b.utxo.satoshis?-1:1),sum=(cs:WalletCoin[])=>cs.reduce((n,c)=>n+c.utxo.satoshis,0n).toString();
  if(draft?.reservations?.length && available.length!==coins.length)throw Object.assign(Error('Reviewed funding is now reserved by another request. Recalculate the vault quote.'),{details:{code:'creation-quote-stale'}});
  return {coins:available,scripts,rate,combinations,protectedFunds,evidence:{reported:sum(coins),available:sum(available),reserved:sum(coins.filter(c=>reserved.has(outpoint(c.utxo)))),restricted:'0',eligibleGenesis:0,addresses:keys.length,reservations:records.map(({op:o,points,reappeared})=>({id:o.id,step:o.step,txid:o.txid,reappeared,reason:o.step==='wallet-preparation'?'Self-send outputs and funding are reserved for the approved creation continuation. Check the self-send status to release obsolete reservations.':legacyAnchors(o).length?(o.error?o.error+' ':'')+'Legacy seed/queue continuation references require manual inspection before release; historical fields and signed bytes are retained.':o.error??(!o.raw&&['unsigned','rejected'].includes(o.signing)?'Unsigned reviewed request. Discard it in Transaction recovery if no longer needed.':'Signed or uncertain wallet request. Inspect its independent transaction status and check Cashonize before retrying.'),satoshis:sum(coins.filter(c=>points.has(outpoint(c.utxo))))}))} satisfies FundingEvidence};
 }
 /** Reserve real self-send outputs as soon as their immutable signed txid is
  * known. Original inputs alone cannot protect continuation after broadcast. */
 private reservePreparationOutputs(op:Operation){
  if((op.step!=='wallet-preparation'&&op.step!=='wallet-recovery')||op.step==='wallet-recovery'&&op.recoveryResolved||!op.raw||!op.txid||hashTransaction(hexToBin(op.raw))!==op.txid)return;
  const tx=decodeTransaction(hexToBin(op.raw));if(typeof tx==='string')return;
  const script=binToHex(q.ownerScript(hexToBin(op.owner.publicKey)));
  const outputs:SpendableUtxo[]=tx.outputs.flatMap((o,vout)=>binToHex(o.lockingBytecode)===script?[{txid:op.txid!,vout,satoshis:o.valueSatoshis,lockingBytecode:script,...(o.token?{token:{category:binToHex(o.token.category),amount:o.token.amount}}:{})}]:[]);
  op.reservations=[...new Map([...(op.reservations??op.sources),...outputs].map(u=>[outpoint(u),u])).values()];
 }
 private plan(built:ReturnType<typeof q.priced>,coins:WalletCoin[],owner:WalletKey,authorize:boolean,label:string):BrowserPlan{
  const request=built.builder.generateWcTransactionObject({broadcast:false,userPrompt:label}),inputPaths:BrowserPlan['inputPaths']=[],signers:Record<number,string>={};
  for(const [i,u]of built.sources.entries()){const coin=coins.find(c=>outpoint(c.utxo)===outpoint(u));if(coin){inputPaths.push([i,coin.path,coin.index]);signers[i]=coin.publicKey;}}
  if(authorize){inputPaths.unshift([0,owner.path,owner.index]);signers[0]=owner.publicKey;}
  return {kind:'offer',label,request,inputPaths,signers,fee:built.fee.toString()};
 }
 private select<T>(coins:WalletCoin[],asset:string,amount:bigint,build:(selected:WalletCoin[])=>T,limit=16):T{
  const confirmed=coins.filter(isConfirmed);
  if(confirmed.length&&confirmed.length<coins.length){
   try{return this.select(confirmed,asset,amount,build,limit);}
   catch(error){if(!/Insufficient|dust|minimum|negative|lower than/i.test(String(error)))throw error;}
  }
  const eligible=coins.filter(c=>!c.utxo.token||asset!==q.ZERO&&c.utxo.token.category===asset),selected:WalletCoin[]=[];
  // Token inputs first, then the fewest largest BCH coins needed for the measured fee.
  eligible.sort((a,b)=>a.utxo.token&&!b.utxo.token?-1:!a.utxo.token&&b.utxo.token?1:a.utxo.satoshis>b.utxo.satoshis?-1:1);
  let tokens=0n,last:unknown;
  for(const coin of eligible){if(selected.length===limit)break;selected.push(coin);tokens+=coin.utxo.token?.amount??0n;if(asset!==q.ZERO&&tokens<amount)continue;try{return build(selected);}catch(e){if(!/Insufficient BCH|dust|minimum|negative|lower than/i.test(String(e)))throw e;last=e;}}
  if(asset!==q.ZERO&&tokens<amount)throw new TokenFundingError(asset,amount,tokens);
  throw last??Error('Insufficient wallet funding for the selected assets and measured fee');
 }
 private legacySeal(op:Operation){return json({id:op.id,owner:op.owner,intent:op.intent,raw:op.raw,txid:op.txid,sources:op.sources,queueCoin:op.queueCoin,seed:op.seed,history:op.history,reservations:op.reservations});}
 private async recoveryTarget(id:string,owner:WalletKey){
  const op=(await this.store.list()).find(o=>o.id===id);
  if(!op||op.network&&op.network!==this.network())throw Error('Old request is not in this network journal');
  if(op.owner.publicKey!==owner.publicKey)throw Error('Connect the original wallet to resolve this old request');
  if(op.intent.kind!=='create'||!['seed-funding','queue-funding'].includes(op.step))throw Error('This request needs manual recovery; automatic resolution supports old wallet funding requests only');
  if(!op.raw||!op.txid||hashTransaction(hexToBin(op.raw))!==op.txid)throw Error('Old signed bytes are unavailable or inconsistent. Inspect the old request before recovery');
  const tx=decodeTransaction(hexToBin(op.raw));
  if(typeof tx==='string'||!matchesSignedSources(tx,op.sources))throw Error('Old signed inputs do not match its journal. Manual inspection is required');
  const refs=[...new Map([...op.sources,...(op.reservations??[]),...(op.queueCoin?[op.queueCoin]:[]),...(op.seed?[op.seed]:[])].map(u=>[outpoint(u),u])).values()];
  if(refs.some(u=>u.token||!u.lockingBytecode||!/^76a914[a-f0-9]{40}88ac$/.test(u.lockingBytecode)))throw Error('This old request references covenant, token or unknown funds. Use manual inspection; automatic resolution will not spend or abandon them');
  for(const h of op.history??[]){const t=decodeTransaction(hexToBin(h.raw));if(typeof t==='string'||hashTransaction(hexToBin(h.raw))!==h.txid||t.outputs.some(o=>o.token||!/^76a914[a-f0-9]{40}88ac$/.test(binToHex(o.lockingBytecode))&&o.lockingBytecode[0]!==0x6a))throw Error('Old transaction history may contain covenant funds. Manual inspection is required');}
  return {op,refs};
 }
 private async assertNoExistingCovenantFunds(op:Operation){
  const tx=decodeTransaction(hexToBin(op.raw!));if(typeof tx==='string')throw Error('Cannot inspect old signed outputs');
  const scripts=[...new Set(tx.outputs.filter(o=>!/^76a914[a-f0-9]{40}88ac$/.test(binToHex(o.lockingBytecode))&&o.lockingBytecode[0]!==0x6a).map(o=>binToHex(o.lockingBytecode)))];
  if(!scripts.length)return;
  const found=await verifiedProviders(this.provider,walletPeers(this.provider),async(peer,p)=>{
   const tip=await p.tip(),coins:SpendableUtxo[]=[];for(const script of scripts)coins.push(...await p.getUtxosForLockingBytecode(script));coins.sort((a,b)=>outpoint(a).localeCompare(outpoint(b)));
   if(coins.length)await verifyCoins(p,coins,peer,true);if((await p.tip()).hash!==tip.hash)throw Error('Tip changed during old covenant inspection');
   return {value:coins.length,tip,identity:json({tip:tip.hash,coins})};
  },{parallel:true});
  if(found)throw Error('The old request address already holds covenant funds. Automatic wallet-only resolution is unavailable; inspect those funds before changing its continuation inputs');
 }
 private async prepareRecovery(targetId:string,keys:WalletKey[],previous?:Operation):Promise<Operation>{
  const owner=keys.find(k=>k.path==='receive'&&k.index===0);if(!owner)throw Error('Connect the original wallet to resolve this request');
  const target=await this.recoveryTarget(targetId,owner);
  const existing=(await this.store.list()).find(o=>o.recovery?.operationId===targetId&&!o.reservationReleased&&!['discarded','conflict'].includes(o.stage));
  if(existing?.raw)return this.reconcileRecovery(existing.id);
  if(existing&&!['unsigned','rejected'].includes(existing.signing))throw Error('A resolution approval is already unresolved. Inspect that recovery before starting another');
  const id=previous?.id??existing?.id??crypto.randomUUID();
  if(!target.op.supersededBy||target.op.reservationResolution!=='conflict')await this.reconcileReservation(target.op);
  const inventory=await this.inventory(keys,id,targetId),current=await this.recoveryTarget(targetId,owner);
  if(current.op.supersededBy&&current.op.reservationResolution==='conflict')throw Error('This old request is already resolved. Retry the transaction you were preparing.');
  if(current.op.stage==='confirmed'||current.op.stage==='pending')throw Error('The old transaction is already on the network. Inspect its outputs before recovery');
  const byPoint=new Map(inventory.coins.map(c=>[outpoint(c.utxo),c]));
  for(const ref of current.refs){const coin=byPoint.get(outpoint(ref));if(!coin||json(coin.utxo.token??null)!==json(ref.token??null)||coin.utxo.satoshis!==ref.satoshis||coin.utxo.lockingBytecode!==ref.lockingBytecode)throw Error('Old funding is spent, reserved by another request, or not verified in this wallet. Inspect recovery before continuing');}
  await verifyCoinsAcrossPeers(this.provider,current.refs,true);
  await this.assertNoExistingCovenantFunds(current.op);
  const policy=await this.rate(),selected=current.op.sources.map(u=>byPoint.get(outpoint(u))!);
  if(selected.length>16)throw Error('Too many old signed inputs for automatic resolution. Manual inspection is required');
  const extras=inventory.coins.filter(c=>!c.utxo.token&&!selected.some(s=>outpoint(s.utxo)===outpoint(c.utxo)));
  let built:ReturnType<typeof q.priced>;
  for(;;){try{built=q.priced(fee=>{const b=new TransactionBuilder({provider:this.provider});for(const c of selected){const f=this.funding(c);b.addInput(f.input,f.unlocker);}const total=selected.reduce((n,c)=>n+c.utxo.satoshis,0n);return b.addOutput({to:q.ownerScript(hexToBin(owner.publicKey)),amount:q.fundingRemainder(b,total,0n,fee,'legacy resolution',false)});},selected.map(c=>c.utxo),policy.rate);break;}catch(e){if(!(e instanceof BchFundingError)||!extras.length||selected.length>=16)throw e;selected.push(extras.shift()!);}}
  const total=selected.reduce((n,c)=>n+c.utxo.satoshis,0n),recovery={operationId:targetId,transactionId:current.op.txid!,seal:this.legacySeal(current.op)},quote:CreationQuote={transactions:1,approvals:1,preparationFees:[],creationFee:'0',totalFee:built.fee.toString(),walletDebit:built.fee.toString(),reserve:'0',rewardCategory:q.ZERO,recovery:{operationId:targetId,transactionId:current.op.txid!,reservedBch:current.refs.reduce((n,u)=>n+u.satoshis,0n).toString(),returnedBch:(total-built.fee).toString()}};
  const op:Operation={id,intent:{kind:'recover',operationId:targetId},owner,keys,network:this.network(),step:'wallet-recovery',stage:'review',signing:'unsigned',approved:false,recovery,quote,rate:policy.rate,sources:built.sources,reservations:[...new Map([...current.refs,...built.sources].map(u=>[outpoint(u),u])).values()],plan:this.plan(built,selected,owner,false,'Resolve old signed request: send BCH back to this wallet; fee '+built.fee+' sats; wait for confirmation before releasing the old reservation'),walletDebit:built.fee.toString()};
  await this.store.save(op);this.reviewed.set(id,{seal:this.seal(op),tip:policy.tip,height:policy.height});return op;
 }
 private async checkRecoveryTarget(op:Operation){
  const target=await this.recoveryTarget(op.recovery!.operationId,op.owner);
  if(this.legacySeal(target.op)!==op.recovery!.seal)throw Error('Old request changed. Inspect it and review resolution again');
  if(!target.op.sources.every(u=>op.sources.some(s=>outpoint(s)===outpoint(u))))throw Error('Resolution does not invalidate the old signed inputs');
  await verifyCoinsAcrossPeers(this.provider,target.refs,true);
  await this.assertNoExistingCovenantFunds(target.op);
 }
 private async finishRecovery(op:Operation){
  const target=await this.recoveryTarget(op.recovery!.operationId,op.owner);
  if(this.legacySeal(target.op)!==op.recovery!.seal)throw Error('Old request changed; retain resolution bytes and inspect both requests');
  if(!target.op.sources.every(u=>op.sources.some(s=>outpoint(s)===outpoint(u))))throw Error('Recovery input identity mismatch');
  try{await this.assertNoExistingCovenantFunds(target.op);}catch(error){if(target.op.supersededBy===op.txid){target.op.supersededBy=undefined;await this.store.save(target.op);}throw error;}
  target.op.stage='conflict';target.op.reservationResolution='conflict';target.op.supersededBy=op.txid;
  target.op.error='Resolved by confirmed wallet self-send '+op.txid+'. Old signed bytes and history retained.';
  await this.store.save(target.op);op.recoveryResolved=true;op.reservationResolution='confirmed';op.error=undefined;
 }
 async reconcileRecovery(id:string){const op=await this.get(id);if(op.step!=='wallet-recovery'||!op.raw)throw Error('No signed resolution to inspect');return this.reconcileReservation(op);}
 async reconcileOutstanding(id:string,owner:string,inspect=false,release=false){
  const op=(await this.store.list()).find(o=>o.id===id);
  if(!op||op.owner?.publicKey!==owner||op.network&&op.network!==this.network()||
   op.stage==='discarded'||!inspect&&!needsQueueRecovery(op))return;
  if(release&&!canReleaseReservation(op))throw Error('This request is no longer eligible for release.');
  if(unknownSigning(op)&&!op.reservationReleased&&!unsignedReview(op))return this.reconcileUnknown(op,release);
  if(op.raw)return this.reconcileReservation(op,!inspect,true);
 }
 async prepare(intent:Intent,keys:WalletKey[],previous?:Operation,continuation?:{id:string;parent:string;completed:number;spentFees:string;funding?:Operation},discoveryId?:string,creationReview?:'preview'|Operation):Promise<Operation>{
  if(creationReview&&(intent.kind!=='create'||previous||continuation))throw Error('An offline quote can only prepare a new vault');
  if(previous?.network&&previous.network!==this.network())throw Error('Queue journal network mismatch');
  if(previous&&(previous.raw||previous.signedEvidence||!['unsigned','rejected'].includes(previous.signing)))throw Error('Uncertain or signed operations cannot be rebuilt');
  if(previous)this.reviewed.delete(previous.id);
  if(intent.kind==='recover')return this.prepareRecovery(intent.operationId,keys,previous);
  const owner=keys.find(k=>k.path==='receive'&&k.index===0);if(!owner||previous&&previous.owner.publicKey!==owner.publicKey)throw Error('Resume with the original wallet');
  const id=previous?.id??continuation?.id??crypto.randomUUID(),inventory=await this.inventory(keys,id,undefined,discoveryId,typeof creationReview==='object'?creationReview:continuation?.funding),coins=inventory.coins;
  if(!coins.length&&inventory.protectedFunds&&!inventory.evidence.reservations.length)throw protectedFundingFailure();
  if(intent.kind==='create'&&!coins.length){
   const e=inventory.evidence;throw Object.assign(Error(`Insufficient wallet funding. ${e.available} satoshis available; ${e.reserved} satoshis reserved. ${e.reservations.length?'Inspect Transaction recovery. Signed bytes and all reservations are retained.':'No funds found in the checked addresses.'}`),{details:{code:'creation-funding',...e},summary:e.reservations.length?`Saved transactions reserve ${e.reserved} satoshis needed to create this vault.`:'No usable funds found in the checked wallet addresses.'});
  }
  const rate=inventory.rate,authorization=this.authorization(owner);
  let step:Operation['step']='action',built:ReturnType<typeof q.priced>,authorize=true,selected:WalletCoin[]=[],config=previous?.config,offerId=previous?.offerId;let label:string=intent.kind;let quote:CreationQuote|undefined;let referenceVault:SpendableUtxo|undefined;let quotedTip:{height:number;hash:string}|undefined;let reservations:SpendableUtxo[]|undefined;
  if(intent.kind==='create'){
   q.parameters(intent.parameters);
   validateNewTime(intent.parameters.interval,this.network(),'Interval');
   let sequence:ReturnType<typeof creationSequence>;
   try{
    const key=json({parameters:intent.parameters,coins,owner,rate,combinations:inventory.combinations});
    if(discoveryId&&this.preliminary?.scope===discoveryId&&this.preliminary.key===key){sequence=this.preliminary.sequence;this.provider.onTiming?.({stage:'preparation-plan-reused',milliseconds:0,requests:{},ok:true,repeatedRequestsAvoided:1});}
    else {sequence=await timed(this.provider,'preparation-planning',async()=>alternativeFunding(coins,inventory.combinations,
     available=>creationSequence(intent.parameters,available,owner,this.provider,rate),
     sequence=>sequence.preparations[0]?.selected??sequence.selected,sequence=>sequence.quote.approvals));if(discoveryId)this.preliminary={scope:discoveryId,key,sequence};}
   }catch(error){
    if(!/Insufficient|funding|dust/i.test(errorMessage(error)))throw error;
    if(inventory.protectedFunds&&!inventory.evidence.reservations.length)throw protectedFundingFailure();
    const e=inventory.evidence,p=intent.parameters;
    e.eligibleGenesis=coins.filter(c=>!c.utxo.token&&c.utxo.vout===0&&![q.ZERO,p.stakingCategory,p.rewardCategory].includes(c.utxo.txid)).length;
    e.restricted=coins.filter(c=>c.utxo.token&&c.utxo.token.category!==p.rewardCategory).reduce((n,c)=>n+c.utxo.satoshis,0n).toString();
    const required=error instanceof BchFundingError?error.required.toString():undefined;
    const detail={cause:errorMessage(error),tokenBalance:error instanceof TokenFundingError?error.balance:undefined,code:'creation-funding',inputLimit:16,...e,required,fee:error instanceof BchFundingError?(error.fee+error.preparationFees).toString():undefined,automaticPreparation:'No complete sequence could be funded with the reported, unreserved inputs.'};
    const failure=Object.assign(new Error(`Vault creation funding: ${!(error instanceof BchFundingError)?errorMessage(error)+'. ':''}${required?`the tested ${error instanceof BchFundingError?error.phase:'sequence'} requires ${required} satoshis (including ${detail.fee} satoshis in measured fees and applicable output minimums${error instanceof BchFundingError&&error.phase==='wallet preparation'?'; the later creation fee has not yet been quoted':''}). `:`The reserve and creation carriers alone require at least ${(p.rewardCategory===q.ZERO?p.cap*BigInt(p.releases):q.CARRIER)+2n*q.CARRIER+1000n} satoshis; a complete fee quote is unavailable. `}${e.available} satoshis are reported in unreserved wallet inputs across ${e.addresses} supplied addresses; ${e.reserved} satoshis are excluded by unresolved transaction reservations. ${e.eligibleGenesis} eligible genesis UTXOs. ${detail.automaticPreparation} ${e.restricted} satoshis are attached to other fungible token categories and require token-preserving preparation. ${e.reservations.length?'Inspect Transaction recovery: '+e.reservations.map(r=>r.id+' ('+r.step+', '+r.satoshis+' sats): '+r.reason).join('; ')+'. Signed bytes are retained; no automatic rebroadcast or covenant abandonment is performed. ':''}Check that Cashonize exposes the funded wallet addresses, inspect unresolved reservations, or add BCH to this wallet and retry. Plans use at most 16 funding inputs per transaction; consolidate heavily fragmented funds in the wallet if needed. No new transaction was signed during this preflight.`),{details:detail,summary:e.reservations.length?`Saved transactions reserve ${e.reserved} satoshis needed to create this vault.`:`Wallet preparation needs more usable BCH. ${e.available} satoshis are available.`});throw failure;
   }
   quote=sequence.quote;
   const selectedOutpoints=new Set([...sequence.selected,...sequence.preparations.flatMap(s=>s.selected)].map(c=>outpoint(c.utxo)));
   reservations=coins.filter(c=>selectedOutpoints.has(outpoint(c.utxo))).map(c=>c.utxo);
   const first=sequence.preparations[0];authorize=false;
   if(first){
    if(this.network()==='chipnet'&&(previous?.parent||continuation))throw Error('The saved self-send could not fund the reviewed vault. Inspect its outputs and the current wallet funding before starting another creation.');
    built=first.built;selected=first.selected;step='wallet-preparation';config=undefined;label='Prepare wallet with a BCH self-send';
   }
   else {built=sequence.created;selected=sequence.selected;config={parameters:intent.parameters,identity:sequence.created.context.identity,anchor:{genesis:'',creator:owner.publicKey}};label='Create vault with full reward reserve';}
  }else {
   try{
   const index=new QueueIndexer(this.provider,intent.config),c=index.context();config=intent.config;
   const select=<T>(asset:string,amount:bigint,build:(cs:WalletCoin[])=>T)=>alternativeFunding(
    coins,inventory.combinations,available=>this.select(available,asset,amount,build),()=>selected);
   // Withdrawals are independent of the standing queue; claims need only its head.
   const snapshot=intent.kind==='cancel'?await index.reportedQueue():undefined;
   const head=intent.kind==='claim'?await index.reportedHead():undefined;
   quotedTip=head?.clock??snapshot?.tip;
   if(intent.kind==='claim'&&intent.expectedHead&&head!.state.head.id!==intent.expectedHead)throw Error('Winning offer changed; review the current head before claiming');
   if(intent.kind==='insert'){
    const queue=await index.reportedQueue();
    quotedTip=queue.tip;
    if(intent.terms.reward>q.readState(c,queue.vault).reserve)throw Error('Reward request can never be funded by the remaining reserve');
    const position=insertionPoint(queue,intent.terms);
    if(position.controller!==queue.vault)referenceVault=queue.vault;
    const inserted=select(c.p.stakingCategory,intent.terms.stake,cs=>{const result=q.insert(c,position.controller,position.authority,intent.terms,authorization,cs.map(c=>this.funding(c)),rate);selected=cs;return result;});built=inserted;offerId=inserted.offer.id;label='Register offer';
   }else {

    if(intent.kind==='withdraw'){
     const reported=intent.claimTxid?await index.reportedWithdrawal(owner.publicKey,intent.offerId,intent.claimTxid):undefined;
     const legacy=reported?undefined:(await index.owned(owner.publicKey,intent.offerId)).find(o=>o.id===intent.offerId&&o.status==='Baked'&&o.locked&&o.maturesAt!==undefined&&o.checkedMtp>=o.maturesAt);
     const entry=reported??legacy,locked=entry?.locked;
     if(!entry||!locked)throw Error('Stake allocation has not matured');
     quotedTip=reported?.tip;
     built=select(q.ZERO,0n,cs=>{selected=cs;return q.withdraw(c,entry.offer,locked,authorization,cs.map(c=>this.funding(c)),rate);});
     offerId=entry.offer.id;label='Get matured stake back';
    }else {
     const position=intent.kind==='claim'?{controller:head!.vault,node:head!.node}:cancellationPoint(snapshot!,intent.offerId);if(!position)throw Error('Queue is empty');
     const offer=q.readNode(c,position.node),escrow=c.p.stakingCategory===q.ZERO?undefined:await index.reportedAssetInput(offer.stake,offer.id);
     const action=!head?1:offer.reward>head.state.reserve?3:2;
     const reserve=action===2&&c.p.rewardCategory!==q.ZERO?await index.reportedAssetInput(head!.state.reserve):undefined;
     if(action===2&&q.rewardStatus(c.p,head!.state,offer.reward,head!.clock.mtp-1)!=='available')throw Error('Rewards await the next scheduled release');
     built=select(q.ZERO,0n,cs=>{selected=cs;return q.remove(c,position.controller,position.node,action,cs.map(c=>this.funding(c)),action===1?authorization:undefined,escrow,reserve,action===2?head!.clock.mtp-1:0,rate);});authorize=action===1;offerId=offer.id;label=action===3?'Return unfundable head stake to its owner':action===2?'Pay head reward and create independent stake lock':'Cancel offer and return its complete stake';
    }
   }
   }catch(error){
    if(!/Insufficient|funding/i.test(errorMessage(error)))throw error;
    if(inventory.protectedFunds&&!inventory.evidence.reservations.length)throw protectedFundingFailure();
    const e=inventory.evidence,asset=intent.kind==='insert'?intent.config.parameters.stakingCategory:q.ZERO;
    const eligible=coins.filter(c=>!c.utxo.token||asset!==q.ZERO&&c.utxo.token.category===asset),available=eligible.reduce((n,c)=>n+c.utxo.satoshis,0n).toString();
    throw Object.assign(new Error(`${errorMessage(error)}. ${available} satoshis are reported in unreserved inputs eligible for this action across ${e.addresses} supplied addresses; ${e.reserved} satoshis are excluded by unresolved reservations. ${e.reservations.length?'Inspect Transaction recovery before retrying. ':''}Add BCH or the required asset to the connected wallet, check its exposed addresses, then retry. No new transaction was signed during this preflight.`),{details:{code:'action-funding',operation:intent.kind,...e,tokenBalance:error instanceof TokenFundingError?error.balance:undefined,eligibleAvailable:available,required:error instanceof BchFundingError?error.required.toString():undefined}});
   }
  }
  const tx=built.builder.generateWcTransactionObject().transaction as Transaction;
  const walletInputs=selected.reduce((sum,coin)=>sum+coin.utxo.satoshis,0n);
  const walletOutputs=tx.outputs.filter(o=>inventory.scripts.has(binToHex(o.lockingBytecode)));
  const walletDebit=(walletInputs-walletOutputs.reduce((sum,o)=>sum+o.valueSatoshis,0n)).toString();
  if(['create','insert'].includes(intent.kind))label+='; '+(quote?.transactions??1)+' transactions; '+(quote?.approvals??1)+' wallet approvals; total wallet BCH including fees '+(quote?.walletDebit??walletDebit)+' sats';
  const feeLabel=built.fee>BigInt(built.bytes)*rate
   ? `miner fee ${built.fee} sats including the remainder below the BCH change threshold`
   : `miner fee ${built.fee} sats at ${rate} sat/byte`;
  const plan=this.plan(built,selected,owner,authorize,label+'; '+feeLabel),op:Operation={id,intent,owner,keys,network:this.network(),quote,reservations,referenceVault,completed:previous?.completed??continuation?.completed??0,spentFees:previous?.spentFees??continuation?.spentFees??'0',parent:previous?.parent??continuation?.parent,approved:!quote||!previous&&quote.transactions===1||!!previous?.approved&&json(previous.quote)===json(quote),step,plan,sources:built.sources,rate,stage:'review',signing:'unsigned',config,offerId,walletDebit};
  // A watch-only quote expires with the page. It cannot reserve inputs, be
  // resumed from history, or carry authorization across a wallet reconnect.
  if(creationReview==='preview')return op;
  if(previous)op.refusedSets=refusalSets(previous);
  const seal=this.seal(op);
  if(creationReview)op.approved=seal===this.seal(creationReview);
  else if(previous&&intent.kind==='create')op.approved=!!previous.approved&&(seal===this.seal(previous)||
   refusalSets(previous).length>0&&json(previous.quote)===json(quote));
  await this.store.save(op);this.reviewed.set(id,{seal,tip:quotedTip?.hash,height:quotedTip?.height});return op;
 }
 async confirm(id:string){const op=await this.get(id);if(op.stage!=='review'||op.signing!=='unsigned'||!this.reviewed.has(id))throw Error('Fresh preparation review required');op.approved=true;await this.store.save(op);return op;}
 async advance(id:string,keys:WalletKey[],retry=false){
  let op=await this.get(id);if(op.owner.publicKey!==keys.find(k=>k.path==='receive'&&k.index===0)?.publicKey)throw Error('Resume with the original wallet');
  if(op.step!=='wallet-preparation'||!op.raw)throw Error('No signed preparation to continue');
  // Acknowledged self-sends already have immutable signed evidence. Recovery
  // still reconciles uncertain submissions. The child must pass live quorum checks.
  const acknowledged=op.stage==='pending'&&!op.error&&!op.submissionRecovery&&op.txid&&
   this.acceptedPreparation===op.txid&&hashTransaction(hexToBin(op.raw))===op.txid;
  if(!acknowledged)op=await this.resume(id,keys);
  if(!['pending','confirmed'].includes(op.stage)||op.error)return op;
  this.acceptedPreparation=undefined;
  const childId=id+':next';let child:Operation;
  // A crash between child and parent writes must recover the existing child.
  const existing=(await this.store.list()).find(o=>o.id===childId);
  if(existing){
   if(retry&&!existing.raw&&(existing.signedEvidence||!['unsigned','rejected'].includes(existing.signing)))return this.inspectSubmission(childId);
   child=await this.resume(childId,keys,retry);
  }
  else {
   // The accepted complete sequence already reserved its funding. Only its
   // signing keys and self-send destination can fund this continuation.
   const scripts=new Set((op.reservations??op.sources).map(u=>u.lockingBytecode));
   const needed=keys.filter(k=>k.publicKey===op.owner.publicKey||scripts.has(binToHex(q.ownerScript(hexToBin(k.publicKey)))));
   // Plan from the acknowledged self-send and the untouched part of the
   // accepted quote. Neither is evidence of current spendability.
   const spent=new Set(op.sources.map(outpoint));
   const funding=acknowledged?{...op,reservations:op.reservations?.filter(u=>!spent.has(outpoint(u)))}:undefined;
   child=await this.prepare(op.intent,needed,undefined,{id:childId,parent:id,funding,completed:(op.completed??0)+1,spentFees:(BigInt(op.spentFees??'0')+BigInt(op.plan.fee!)).toString()});
  }
  op.next=child.id;await this.store.save(op);
  // Any changed policy, inputs, or costs requires renewed consent. Normal
  // continuation inherits only an exactly matching remaining quote.
  if(child.raw)return child;
  const old=op.quote,next=child.quote;child.approved=false;
  if(old&&next&&next.transactions===old.transactions-1&&next.totalFee===(BigInt(old.totalFee)-BigInt(old.preparationFees[0]!)).toString()&&next.walletDebit===(BigInt(old.walletDebit)-BigInt(old.preparationFees[0]!)).toString()){
   child.approved=true;
  }
  await this.store.save(child);
  return child;
 }
 private async verifySelection(op:Operation){
  // A self-send only consumes some of the quoted sequence's current wallet
  // outputs. Check its later funding now, before asking to pay the first fee.
  const selected=op.intent.kind==='create'&&op.step==='wallet-preparation'
   ? [...new Map([...(op.reservations??[]),...op.sources].map(u=>[outpoint(u),u])).values()]
   : op.sources;
  // A lower-ranked insert reads the reserve from the vault without spending it.
  // Bind that observation and the immutable vault origin to the same peer proofs.
  const intent=op.intent;
  if(intent.kind==='insert'||intent.kind==='claim'||intent.kind==='cancel'||intent.kind==='withdraw'){
   const index=new QueueIndexer(this.provider,intent.config);
   const inputs=op.referenceVault?[...selected,op.referenceVault]:selected;
   return verifyCoinsAcrossPeers(this.provider,inputs,true,undefined,{readFeeRate,verifyOrigin:(source,ancestry)=>intent.kind==='withdraw'
    ?index.authenticateWithdrawal(source,ancestry,op.owner.publicKey,intent.offerId,op.sources[0]!)
    :index.authenticateOrigin(source,ancestry)});
  }
  return verifyCoinsAcrossPeers(this.provider,selected,true,undefined,{readFeeRate});
 }
 async authorize(id:string){
  const op=await this.get(id);
  if(op.raw||op.stage!=='review'||!['unsigned','rejected'].includes(op.signing))throw Error('Uncertain or signed operations cannot be rebuilt');
  if(op.quote&&!op.approved)throw Error(op.recovery?'Confirm resolution before signing':'Confirm additional wallet approvals before signing');
  const evidence=this.reviewed.get(id);
  if(!evidence||evidence.seal!==this.seal(op)){this.reviewed.delete(id);throw Error('Transaction intent or wallet session changed; prepare and review again');}
  // Never rediscover funding, traverse the queue, or change the reviewed body.
  // Live availability, ancestry/conflicts and policy still come from both peers.
  op.verifiedAt=undefined;await this.store.save(op);
  try{
   if(op.recovery)await this.checkRecoveryTarget(op);
   await this.withStableTip(async()=>{
    const clock=await this.verifySelection(op);
    const held=(op.reservations??op.sources).filter(u=>this.provider.walletIdentities?.holds(u));
    if(held.length){
     op.refusedSets=[...(op.refusedSets??[]),...held.map(u=>[outpoint(u)])];
     op.signing='rejected';op.error='Wallet identity output excluded from funding.';
     await this.store.save(op);
     throw Object.assign(Error(op.error),{details:{code:'protected-input'}});
    }
    const {tip,height}=evidence;
    if(tip&&height!==undefined&&clock.hash!==tip){
     const movement=await this.provider.session(()=>this.provider.classifyTipChange({hash:tip,height}),clock.peer);
     if(movement!=='extension')throw Error('Blockchain reorganized; prepare and review again');
    }
    if(clock.feeRate!==op.rate)throw Error('Fee policy changed; prepare and review again');
    await this.finality(op,op.plan.request.transaction as Transaction,clock);
   });
   op.verifiedAt=Date.now();const authorizedAt=performance.now();await this.store.save(op);evidence.authorizedAt=authorizedAt;return op;
  }catch(e){this.reviewed.delete(id);throw e;}
 }
 async beginSigning(id:string){
  const op=await this.get(id),evidence=this.reviewed.get(id);
  const fresh=()=>!!evidence&&this.reviewed.get(id)===evidence&&evidence.seal===this.seal(op)&&!!op.verifiedAt&&evidence.authorizedAt!==undefined&&Date.now()-op.verifiedAt>=0&&Date.now()-op.verifiedAt<=10000&&performance.now()-evidence.authorizedAt<=10000;
  if(op.raw||!['unsigned','rejected'].includes(op.signing)||!fresh())throw Error('Fresh queue authorization required');
  op.signingAttempt=crypto.randomUUID();op.signing='requested';await this.store.save(op);
  if(!fresh()){op.signing='rejected';op.verifiedAt=undefined;await this.store.save(op);throw Error('Fresh queue authorization required');}
  return op;
 }
 async signingFailed(id:string,rejected:boolean,notRequested=false,protectedInput=false,attempt?:string){
  const op=await this.get(id);
  if(op.stage!=='review'||op.raw||op.txid||op.signedEvidence||op.submissionObserved||
     attempt!==undefined&&attempt!==op.signingAttempt||
     !(op.signing==='requested'||op.signing==='uncertain'&&attempt&&rejected))return op;
  this.reviewed.delete(id);
  op.signing=rejected||notRequested?'rejected':'uncertain';
  op.error=notRequested?'Authorization cancelled before wallet prompt':rejected?'Wallet explicitly refused signing':'Signing status unknown; funding remains reserved';
  if(rejected&&protectedInput&&!notRequested){
   // Input zero can be a covenant authorization rather than a funding coin.
   op.protectedInputs=op.sources.filter((u,i)=>{
    const signer=op.plan.signers[i];
    return signer&&u.lockingBytecode===walletScript(signer);
   }).map(outpoint);
   op.error='Cashonize refused a protected wallet input before signing.';
   op.reservationEvidence=undefined;
  }
  await this.store.save(op);
  return op;
 }
 private validateSigned(op:Operation,raw:string){
  return validateWalletSigned(op.plan,raw,{height:0xffffffff,mtp:0xffffffff},(raw,_sources,_clock,fee)=>{
    const tx=q.verify({raw,sources:op.sources}),txid=hashTransaction(hexToBin(raw)),minimum=BigInt(raw.length/2)*op.rate;
    const shared=op.intent.kind==='create'&&op.config&&op.config.identity.queue===undefined;
    if(fee===undefined||fee<minimum||fee!==minimum&&(!shared||!tx.outputs[0]?.token||fee>minimum+q.maxCreationFeeSurplus(op.rate)))throw Error('Signed fee differs from network policy');
    if(shared)authenticateGenesis(new QueueIndexer(this.provider,op.config!).context(),{genesis:txid,creator:op.owner.publicKey},raw,op.sources);
    return {txid,fee,transaction:tx};
   });
 }
 async retain(id:string,raw:string){
  const op=await this.get(id);
  if((op.raw&&op.raw!==raw)||(op.signedEvidence&&op.signedEvidence!==raw))throw Error('Signed recovery requires identical bytes');
  if(op.raw===raw&&op.signing==='signed')return op;
  // Preserve the wallet response even if it fails validation. A late response
  // after disconnect cannot be discarded or replaced with another signature.
  const late=op.reservationReleased;
  op.reservationReleased=undefined;op.reservationEvidence=undefined;
  op.signedEvidence=raw;op.signing='uncertain';if(!op.raw)op.stage='review';await this.store.save(op);
  try{
   const result=this.validateSigned(op,raw);
   const alreadySubmitted=op.raw===raw&&['pending','confirmed','conflict'].includes(op.stage);
   op.raw=raw;op.txid=result.txid;op.signing='signed';
   if(!alreadySubmitted){op.stage='signed';op.error=undefined;op.submissionRecovery=undefined;}
   if(late){
    op.submissionRecovery='inspect';
    op.error='A wallet signature arrived after release. Inspect the saved transaction before submitting.';
   }
   if(op.intent.kind==='create'&&op.step==='action'&&op.config)op.config.anchor.genesis=result.txid;
   this.reservePreparationOutputs(op);await this.store.save(op);this.reviewed.delete(id);return op;
  }catch(e){op.error='Returned signed bytes retained; validation failed: '+String(e);await this.store.save(op);this.reviewed.delete(id);throw e;}
 }

 private async withStableTip(check:()=>Promise<void>){
  for(let attempt=0;;attempt++){
   try{return await check();}
   catch(error){
    if(!(error instanceof ChainExtension)||attempt>=2)throw error;
    this.provider.onVerificationProgress?.(error.message);
   }
  }
 }
 /** Same maturity rule at the approval and broadcast boundaries. The source
  * transaction/confirmation evidence in clock agrees across independent peers. */
 private async finality(op:Operation,tx:Transaction,clock:Awaited<ReturnType<typeof verifyCoinsAcrossPeers>>,submit?:()=>Promise<void>){
  if(!transactionFinal(tx,clock))throw Error('Transaction is not final');
  const relativeLock=(i:Transaction['inputs'][number])=>i.sequenceNumber<0x80000000&&(i.sequenceNumber&65535)>0;
  if(!submit&&!tx.inputs.some(relativeLock))return;
  await this.provider.session(async()=>{
   const tip=await this.provider.tip();
   if(tip.hash!==clock.hash){
    if(await this.provider.classifyTipChange(clock)==='extension')throw new ChainExtension();
    throw new ProviderVerificationError('conflict');
   }
   for(const [i,input]of tx.inputs.entries())if(relativeLock(input)){
    const evidence=clock.ancestry?.find(row=>row[0]===op.sources[i]!.txid),height=Number(evidence?.[2]);
    if(!evidence?.[3]||height<1||(input.sequenceNumber&4194304)===0)throw Error('Relative maturity requires a confirmed allocation');
    const header=await this.provider.header(height);await this.provider.verifyHeaderChain(height,tip,new Map([[height,header.hash]]));
    const anchor=await this.provider.medianTime(height-1,header.parent);if(clock.mtp<anchor+(input.sequenceNumber&65535)*512)throw Error('Allocation became immature after a chain change');
   }
   if(tx.inputs.some(relativeLock)){
    const moved=await this.provider.classifyTipChange(clock);
    if(moved==='extension')throw new ChainExtension();
    if(moved==='reorg')throw new ProviderVerificationError('conflict');
   }
   await submit?.();
  },clock.peer);
 }
 async broadcast(id:string){const op=await this.get(id);if(!op.raw||!op.txid)throw Error('Sign the reviewed operation first');
  if(['pending','confirmed'].includes(op.stage))return op;
  if(op.stage!=='signed'||op.submissionObserved||op.submissionRecovery==='inspect')throw Error('Inspect the saved transaction status before submitting');
  try{
   if(op.recovery)await this.checkRecoveryTarget(op);
   const raw=op.raw;
   if(hashTransaction(hexToBin(raw))!==op.txid)throw Error('Saved signed transaction identity mismatch');
   await this.withStableTip(async()=>{
    const clock=await verifyCoinsAcrossPeers(this.provider,op.sources,true,undefined,{readFeeRate}),tx=decodeTransaction(hexToBin(raw));if(typeof tx==='string')throw Error(tx);
    if(clock.feeRate===undefined||clock.feeRate>op.rate)throw Error('Relay fee policy increased after signing; signed bytes and reservations retained. Inspect recovery before requesting another transaction');
    await this.finality(op,tx,clock,async()=>{
     const sent=await this.provider.sendRawTransaction(raw,clock);if(sent!==op.txid)throw Error('Broadcast identity mismatch');
    });
   });
   op.stage='pending';op.error=undefined;op.submissionRecovery=undefined;await this.store.save(op);
   if(op.step==='wallet-preparation')this.acceptedPreparation=op.txid;
   return op;
  }catch(e){op.error='Signed bytes retained: '+String(e);await this.store.save(op);throw e;}
 }
 private observationScript(op:Operation,tx:Transaction){
  const index=op.step==='action'&&op.intent.kind==='create'&&op.config?genesisStateIndex(op.config.identity.queue,!!tx.outputs[0]?.token):0;
  const output=tx.outputs[index];
  if(!output)throw Error('Missing transaction output for recovery');
  return binToHex(output.lockingBytecode);
 }
 /** Status reconciliation only: never signs, broadcasts or touches covenant funds. */
 private async reconcileReservation(op:Operation,background=false,releasePreparation=false){
  const original={...op};
  op.reservationEvidence=undefined;
  if(op.step==='wallet-recovery')op.recoveryResolved=false;
  if(!op.raw||!op.txid||hashTransaction(hexToBin(op.raw))!==op.txid){op.reservationResolution='unresolved';op.error='Transaction identity is unresolved; inspect retained signed evidence. Reservations retained.';await this.store.save(op);return op;}
  const signed=decodeTransaction(hexToBin(op.raw));
  if(typeof signed==='string'||!matchesSignedSources(signed,op.sources)){
   op.reservationResolution='unresolved';op.error='Retained signed transaction inputs disagree with the journal sources. A funding parent must not be mistaken for its signed child. Reservations and bytes retained; inspect the original journal before recovery.';await this.store.save(op);return op;
  }
  let absent=false;
  try{
   const tx=await confirmedWalletTransaction(this.provider,op.txid,background&&signed.outputs.length?{
    script:this.observationScript(op,signed),observed:()=>{},
   }:undefined);
   if(!tx){absent=true;throw Error('Transaction missing from verified output history');}
   if(tx.hex.toLowerCase()!==op.raw.toLowerCase())throw Error('Signed transaction evidence mismatch');
   op.stage=tx.confirmations>0?'confirmed':'pending';op.reservationResolution=tx.confirmations>0?'confirmed':'unresolved';
   op.submissionObserved=true;op.submissionRecovery=undefined;
   if(op.step==='wallet-recovery'&&tx.confirmations>0){try{await this.finishRecovery(op);}catch(error){op.recoveryResolved=false;op.error=errorMessage(error);}await this.store.save(op);return op;}
   const protectedLegacy=!['action','wallet-preparation','wallet-recovery'].includes(op.step)&&signed.outputs.some(o=>!!o.token?.nft||!/^76a914[a-f0-9]{40}88ac$/.test(binToHex(o.lockingBytecode))&&o.lockingBytecode[0]!==0x6a);
   if(protectedLegacy){op.reservationResolution='unresolved';op.error='Legacy transaction contains covenant, NFT, or other non-wallet outputs. Continuation inputs remain reserved; inspect the retained transaction and legacy continuation before taking further action.';await this.store.save(op);return op;}
   // A confirmed self-send only moves wallet funds. Any reviewed or signed
   // continuation has its own reservation, even if its parent link was lost.
   if(releasePreparation&&op.step==='wallet-preparation'&&tx.confirmations>0){
    const script=walletScript(op.owner.publicKey);
    if(signed.outputs.every(o=>!o.token?.nft&&binToHex(o.lockingBytecode)===script))op.preparationReleased=true;
   }
   op.error=undefined;
  }catch{
   if(background&&!absent)return original;
   const conflict=await this.knownConflict(op).catch(()=>undefined);
   if(conflict){op.stage='conflict';op.reservationResolution='conflict';op.submissionRecovery='inspect';op.error='Confirmed competing spend '+conflict+' makes the retained transaction unspendable. Signed evidence retained.';}
   else {
    if(background)return original;
    op.stage='signed';op.reservationResolution='unresolved';
    const inputs=op.sources.length?await verifyCoinsAcrossPeers(this.provider,op.sources,true).catch(()=>undefined):undefined;
    if(inputs){
     const bch=op.sources.reduce((n,u)=>n+u.satoshis,0n).toString();op.reservationEvidence={kind:'verified-unspent-inputs',tip:inputs.hash,inputCount:op.sources.length,bch};
     op.error=`At least two providers verify that the actual signed inputs for ${op.txid} are still unspent (${bch} satoshis). Check Cashonize and the saved transaction before retrying. The signed transaction could still spend these inputs, so they remain reserved.`;
    }else op.error='Independent transaction and input status remain inconclusive. Reservations and signed bytes are retained. Inspect the transaction ID and actual signed inputs with selected-network explorers or restore provider connectivity, then Inspect / resume. No rebroadcast or abandonment was attempted.';
   }
  }
  if(op.step==='wallet-recovery'&&!op.recoveryResolved)op.error=op.stage==='conflict'?'The old transaction spent the inputs first. Inspect the old request; this resolution did not release its funds.':op.stage==='pending'?undefined:'Resolution is not confirmed. Its signed bytes and reserved inputs are retained; inspect its status before retrying.';
  await this.store.save(op);return op;
 }
 // A lost response has no transaction ID. Prove availability of every planned
 // input, or identify its spender by outpoint and validate against the full plan.
 private async reconcileUnknown(op:Operation,release:boolean){
  if(!op.sources.length||!matchesSignedSources(op.plan.request.transaction as Transaction,op.sources))return;
  op.reservationEvidence=undefined;
  // Electrum history also includes mempool entries. Refuse even a transient
  // disagreement where a peer still lists an input alongside its spender.
  const inputs=await verifyCoinsAcrossPeers(this.provider,op.sources,true,undefined,{verifyOrigin:async p=>{
   for(const script of new Set(op.sources.map(u=>u.lockingBytecode!))){
    for(const row of await p.history(script)){
     if(row.height>0)continue;
     const tx=await p.transaction(row.tx_hash);
     if(spendsSource(tx,op.sources))throw Error('Known double-spend in mempool');
    }
   }
  }}).catch(()=>undefined);
  if(inputs){
   op.reservationEvidence={kind:'verified-unspent-inputs',tip:inputs.hash,inputCount:op.sources.length,
    bch:op.sources.reduce((n,u)=>n+u.satoshis,0n).toString()};
   if(release&&canReleaseReservation(op)){
    op.reservationReleased=true;
    op.error=undefined;
   }
  }else{
   const spend=await this.inputSpend(op,true).catch(()=>undefined);
   if(spend){
    let matches=false;
    try{matches=this.validateSigned(op,spend.raw).txid===spend.id;}catch{/* A different spend cannot complete this plan. */}
    if(matches&&(!op.txid||op.txid===spend.id)){
     op.raw=spend.raw;op.txid=spend.id;op.signing='signed';op.submissionObserved=true;
     op.stage=spend.confirmed?'confirmed':'pending';op.error=undefined;op.submissionRecovery=undefined;
     op.reservationResolution=spend.confirmed?'confirmed':'unresolved';
     if(op.step==='action'&&op.intent.kind==='create'&&op.config)op.config.anchor.genesis=spend.id;
     this.reservePreparationOutputs(op);
     await this.store.save(op);
     return spend.confirmed&&op.step!=='action'?this.reconcileReservation(op,true,true):op;
    }
    if(spend.confirmed&&!matches){
     op.stage='conflict';op.reservationResolution='conflict';
     op.error='Confirmed competing spend '+spend.id+' invalidated this request.';
    }
   }
  }
  await this.store.save(op);
  return op;
 }
 private async knownConflict(op:Operation){return (await this.inputSpend(op,false))?.id;}
 private async inputSpend(op:Operation,includePending:boolean){
  return verifiedProviders(this.provider,walletPeers(this.provider),async(_peer,p)=>{
   const tip=await p.tip(),mtp=await p.medianTime(tip.height,tip.hash),ticks=await tickContext(p,tip),ancestry=ancestryVerifier(p,{height:tip.height,mtp,...ticks});
   const spends=new Map<string,{id:string;raw:string;confirmed:boolean}>();
   for(const script of new Set(op.sources.map(u=>u.lockingBytecode!)))for(const h of await p.history(script)){
    if((!includePending&&(h.tx_hash===op.txid||h.height<=0))||spends.has(h.tx_hash))continue;
    const tx=await p.transaction(h.tx_hash);if(!spendsSource(tx,op.sources))continue;
    const verified=await ancestry(h.tx_hash,h);
    spends.set(h.tx_hash,{id:h.tx_hash,raw:verified.hex,confirmed:verified.confirmations>0});
   }
   if((await p.tip()).hash!==tip.hash)throw Error('Tip changed during conflict verification');
   const ordered=[...spends.values()].sort((a,b)=>Number(b.confirmed)-Number(a.confirmed)||a.id.localeCompare(b.id));
   return {value:ordered[0],tip,identity:json({tip:tip.hash,spends:ordered})};
  },{parallel:true});
 }
 /** Check a retained payment without opening a wallet or authorizing any spend. */
 async inspectSubmission(id:string){
  const op=await this.get(id);
  if(op.intent.kind!=='create'&&op.intent.kind!=='insert')throw Error('Unsupported submission recovery');
  if(op.raw)return this.reconcileSubmission(op);
  if(op.signedEvidence||!['unsigned','rejected'].includes(op.signing)){
   op.submissionRecovery='inspect';
   op.error='Signing status is unresolved. Check Cashonize and the saved transaction before requesting another approval.';
   await this.store.save(op);
  }
  return op;
 }
 private async reconcileSubmission(op:Operation){
  const save=async(state:Operation['submissionRecovery'],error?:string)=>{
   op.submissionRecovery=state;op.error=error;await this.store.save(op);return op;
  };
  if(op.stage==='conflict')return save('inspect',op.error??'The saved transaction conflicts with a competing spend.');
  const raw=op.raw!,tx=decodeTransaction(hexToBin(raw));
  if(typeof tx==='string'||!tx.outputs.length||hashTransaction(hexToBin(raw))!==op.txid||!matchesSignedSources(tx,op.sources))
   return save('inspect','The signed transaction differs from its journal. Inspect the saved bytes before continuing.');
  try{
   const verified=await confirmedWalletTransaction(this.provider,op.txid!,{
    script:this.observationScript(op,tx),
    observed:()=>{op.submissionObserved=true;},
   });
   if(verified){
    if(verified.hex.toLowerCase()!==raw.toLowerCase())return save('inspect','The verified transaction differs from the saved signed bytes.');
    op.stage=verified.confirmations>0?'confirmed':'pending';
    op.reservationResolution=verified.confirmations>0?'confirmed':'unresolved';
    return save(undefined);
   }
   // Both peers checked the output history. Check whether another transaction
   // spent these inputs before offering a retry of the original signed bytes.
   const conflict=await this.knownConflict(op);
   if(conflict){
    op.stage='conflict';
    op.reservationResolution='conflict';
    return save('inspect','Confirmed competing spend '+conflict+'. The saved transaction and its inputs need inspection.');
   }
   if(op.stage==='signed'&&!op.submissionObserved)return save('rebroadcast','The signed transaction is ready to retry after verifying its inputs.');
  }catch(error){
   if(error instanceof ProviderVerificationError&&error.category==='conflict')return save('inspect',error.message);
  }
  return save('waiting-verification','Waiting for network verification…');
 }
 async resume(id:string,keys:WalletKey[],retry=false,discoveryId?:string){
  const stored=(await this.store.list()).find(o=>o.id===id);
  if(!stored)throw Error('Unknown queue operation');
  if(stored.owner.publicKey!==keys.find(k=>k.path==='receive'&&k.index===0)?.publicKey)throw Error('Resume with the original wallet');
  if(stored.network&&stored.network!==this.network())throw Error('Queue journal network mismatch');
  if(stored.step==='wallet-recovery'&&stored.raw){
   const checked=await this.reconcileRecovery(id);
   return retry&&checked.stage==='signed'?this.broadcast(id):checked;
  }
  if(!['action','wallet-preparation','wallet-recovery'].includes(stored.step))return this.reconcileReservation(stored);
  if(!stored.raw){
   if(stored.signedEvidence||stored.txid||stored.submissionObserved||!['unsigned','rejected'].includes(stored.signing))throw Error('Signing status unknown; retain the journal and inspect the wallet before retrying');
   return this.prepare(stored.intent,keys,stored,undefined,discoveryId);
  }
  const op=await this.reconcileSubmission(stored);
  if(!retry||op.submissionRecovery!=='rebroadcast')return op;
  try{return await this.broadcast(id);}
  catch(error){
   if(!(error instanceof ProviderVerificationError))throw error;
   // Propagation may have begun between the absence check and input
   // verification. An observed copy of our own spend should settle or wait.
   if(error.category==='conflict'){
    const checked=await this.reconcileSubmission(op);
    if(checked.submissionObserved||checked.submissionRecovery==='inspect')return checked;
   }
   op.submissionRecovery=error.category==='conflict'?'inspect':'waiting-verification';
   op.error=op.submissionRecovery==='inspect'?error.message:'Waiting for network verification…';
   await this.store.save(op);return op;
  }
 }
 async discard(id:string){const op=await this.get(id);if(!unsignedReview(op))throw Error('Signed or uncertain operations remain recoverable');op.stage='discarded';await this.store.save(op);this.reviewed.delete(id);return op;}
}
export {BrowserQueueStore} from './browser-store.js';
