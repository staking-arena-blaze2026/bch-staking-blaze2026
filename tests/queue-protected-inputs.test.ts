import test from 'node:test';
import assert from 'node:assert/strict';
import {Network,SignatureTemplate} from 'cashscript';
import {IdentityIndex} from '../src/funding-eligibility.js';
import {decodeRawTransaction} from '../src/electrum-core.js';
import {binToHex,encodeTransaction,hexToBin} from '@bitauth/libauth';
import {walletScript} from '../src/transactions-core.js';
import {QueueWallet,type Operation} from '../src/queue/wallet.js';
import {needsQueueRecovery} from '../src/queue/reservation-policy.js';
import {ZERO} from '../src/queue/protocol.js';

const key={path:'receive' as const,index:0,publicKey:binToHex(new SignatureTemplate(new Uint8Array(32).fill(81)).publicKey)};
const coin=(i:number,vout=0)=>({txid:i.toString(16).padStart(64,'0'),vout,height:1,satoshis:1000000n-BigInt(i),lockingBytecode:walletScript(key.publicKey)});
const intent={kind:'create' as const,parameters:{stakingCategory:ZERO,rewardCategory:ZERO,epoch:1790000000,interval:600,releases:8,cap:1200n}};
function setup(){
 const saved=new Map<string,Operation>();
 let scans=0;
 const provider={network:Network.CHIPNET,requestCounts:{},session:(run:()=>unknown)=>run(),request:async()=>0.00001,
  reportedUtxosForLockingBytecode:async()=>{scans++;return [{...coin(1),identity:true},{...coin(2),frozen:true},{...coin(3),reserved:true},{...coin(4),pledged:true},coin(5),coin(6),coin(7,1)];}};
 const wallet=new QueueWallet(provider as any,{list:async()=>structuredClone([...saved.values()]),save:async op=>{saved.set(op.id,structuredClone(op));}});
 return {wallet,saved,scans:()=>scans};
}
test('protected inputs are skipped, alternatives prefer direct creation then safe preparation',async()=>{
 const {wallet,saved,scans}=setup();
 let op=await wallet.prepare(intent,[key],undefined,undefined,'scope');
 for(const i of [5,6]){
  assert.equal(op.quote?.approvals,1);
  assert.equal(op.sources[0]?.txid,coin(i).txid);
  saved.set(op.id,{...op,signing:'requested',signingAttempt:String(i)});
  const refused=await wallet.signingFailed(op.id,true,false,true,String(i));
  assert.equal(needsQueueRecovery(refused),false);
  op=await wallet.resume(op.id,[key],false,'scope');
 }
 assert.equal(op.step,'wallet-preparation');
 assert.equal(op.quote?.approvals,2);
 assert.deepEqual(op.sources.map(u=>u.txid),[coin(7).txid]);
 assert.equal(scans(),1);
});
test('recovery requires structured refusal and an unsigned matching attempt',async()=>{
 const {wallet,saved}=setup(),op=await wallet.prepare(intent,[key]);
 const uncertain={...op,signing:'uncertain' as const,signingAttempt:'new',error:'Transaction signing request aborted with error: input reserved by the wallet'};
 saved.set(op.id,uncertain);
 assert.ok(needsQueueRecovery(await wallet.signingFailed(op.id,true,false,true,'old')));
 assert.ok(needsQueueRecovery(await wallet.signingFailed(op.id,true)));
 const rejected=await wallet.signingFailed(op.id,true,false,true,'new');
 assert.equal(needsQueueRecovery(rejected),false);
 assert.equal(needsQueueRecovery({...op,signing:'rejected'}),false);
 for(const evidence of [{raw:'bytes'},{signedEvidence:'bytes'},{txid:'seen'},{submissionObserved:true},{seed:coin(2)}]){
  assert.ok(needsQueueRecovery({...rejected,...evidence}));
  saved.set(op.id,{...uncertain,...evidence});
  assert.ok(needsQueueRecovery(await wallet.signingFailed(op.id,true,false,true,'new')));
 }
});
test('a late authenticated refusal cannot release a newer signing request for the same operation',async()=>{
 const {wallet,saved}=setup(),op=await wallet.prepare(intent,[key]);
 const current={...op,signing:'requested' as const,signingAttempt:'new'};
 saved.set(op.id,current);
 await wallet.signingFailed(op.id,true,false,true,'old');
 assert.deepEqual(saved.get(op.id),current);
 assert.ok(needsQueueRecovery(current));
 const other=await wallet.prepare(intent,[key]);
 assert.notEqual(other.sources[0]?.txid,current.sources[0]?.txid);
 await wallet.signingFailed(op.id,true,false,false,'new');
 const released=await wallet.prepare(intent,[key]);
 assert.equal(released.sources[0]?.txid,current.sources[0]?.txid);
});

test('a multi-input refusal excludes the combination, not the other coins, across wallet restarts',async()=>{
 const {wallet,saved}=setup();
 wallet.provider.network=Network.MAINNET;
 const original=await wallet.prepare(intent,[key]);
 assert.deepEqual(original.sources.map(u=>u.txid),[coin(5).txid,coin(6).txid]);
 saved.set(original.id,{...original,signing:'requested'});
 const refused=await wallet.signingFailed(original.id,true,false,true);
 const next=new QueueWallet(wallet.provider,wallet.store);
 const replacement=await next.resume(original.id,[key]);
 assert.equal(replacement.quote?.approvals,2);
 assert.ok(replacement.reservations?.some(u=>u.txid===coin(5).txid||u.txid===coin(6).txid));
 await next.discard(replacement.id);
 wallet.provider.reportedUtxosForLockingBytecode=async()=>[coin(5),coin(6),coin(8)];
 const direct=await new QueueWallet(wallet.provider,wallet.store).prepare(intent,[key]);
 assert.equal(direct.quote?.approvals,1);
 assert.ok(direct.sources.some(u=>u.txid===coin(8).txid));
 assert.equal(needsQueueRecovery({...refused,signing:'uncertain'}),false);
 assert.equal(needsQueueRecovery({...refused,signing:'uncertain',signedEvidence:'bytes'}),true);
});

test('a single protected wallet coin survives restart and is scoped to the wallet and network',async()=>{
 const {wallet,saved}=setup();
 const op=await wallet.prepare(intent,[key]);
 saved.set(op.id,{...op,signing:'requested'});
 const refused=await wallet.signingFailed(op.id,true,false,true);
 wallet.provider.reportedUtxosForLockingBytecode=async()=>[coin(5)];
 const preview=()=>new QueueWallet(wallet.provider,wallet.store).prepare(intent,[key],undefined,undefined,undefined,'preview');
 await assert.rejects(preview(),/Receive unprotected BCH/);
 saved.set(op.id,{...refused,network:'mainnet'});
 assert.equal((await preview()).quote?.approvals,1);
 saved.set(op.id,{...refused,owner:{...key,publicKey:'different wallet'}});
 assert.equal((await preview()).quote?.approvals,1);
});

test('cached genesis markers follow output-zero spends, including BCH-only successors',()=>{
 const index=new IdentityIndex(),script=hexToBin(walletScript(key.publicKey));
 const link=(parent:string,vout:number,mint=false)=>decodeRawTransaction(binToHex(encodeTransaction({
  version:2,locktime:0,inputs:[{outpointTransactionHash:hexToBin(parent),outpointIndex:vout,
   sequenceNumber:0xffffffff,unlockingBytecode:new Uint8Array()}],
  outputs:[{lockingBytecode:script,valueSatoshis:50000n},
   {lockingBytecode:script,valueSatoshis:1000n,...(mint?{token:{category:hexToBin(parent),amount:1n}}:{})}],
 })));
 const genesis=link(coin(1).txid,0,true),next=link(genesis.txid,0),change=link(genesis.txid,1);
 index.observe(next);index.observe(change);index.observe(genesis);
 assert.ok(index.holds({...coin(1),txid:genesis.txid}));
 assert.ok(index.holds({...coin(1),txid:next.txid}));
 assert.ok(!index.holds({...coin(1),txid:change.txid}));
 assert.ok(!index.holds({...coin(1,1),txid:genesis.txid}));
});
