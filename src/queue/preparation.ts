import {timedSync} from '../operation-timing.js';
import {BchFundingError,TokenFundingError} from './funding.js';
import {Network,TransactionBuilder,placeholderP2PKHUnlocker} from 'cashscript';
import {hexToBin,binToHex,hashTransaction,type Transaction} from '@bitauth/libauth';
import {walletAddress,type WalletCoin,type WalletKey} from '../transactions-core.js';
import * as q from './protocol.js';
import type {ElectrumCore} from '../electrum-core.js';
import {addAnnouncement} from './discovery.js';
export interface CreationQuote {transactions:number;approvals:number;preparationFees:string[];creationFee:string;totalFee:string;walletDebit:string;reserve:string;rewardCategory:string;recovery?:{operationId:string;transactionId:string;reservedBch:string;returnedBch:string}}
export const isConfirmed=(coin:WalletCoin)=>((coin.utxo as {height?:number}).height??0)>0;
export const genesisCoins=(p:q.Parameters,cs:WalletCoin[])=>cs.filter(c=>!c.utxo.token&&c.utxo.vout===0&&![q.ZERO,p.stakingCategory,p.rewardCategory].includes(c.utxo.txid));
function sequence(p:q.Parameters,coins:WalletCoin[],owner:WalletKey,provider:ElectrumCore,rate:bigint,consolidate=false){
 const network=String(provider.network) as 'mainnet'|'chipnet'|'regtest';
 const shared=provider.network===Network.CHIPNET;
 const funding=(c:WalletCoin):q.Funding=>({input:c.utxo,unlocker:placeholderP2PKHUnlocker(walletAddress(hexToBin(c.publicKey),network))});
 let inventory=[...coins];const preparations:{built:ReturnType<typeof q.priced>;selected:WalletCoin[]}[]=[];
 function send(selected:WalletCoin[],split:boolean){
  if(!selected.length||selected.length>16)throw Error('Insufficient independent BCH funding for safe preparation');
  const total=selected.reduce((n,c)=>n+c.utxo.satoshis,0n),script=q.ownerScript(hexToBin(owner.publicKey)),tokens=new Map<string,bigint>();
  for(const c of selected)if(c.utxo.token){if(c.utxo.token.nft)throw Error('Preparation cannot spend NFTs');tokens.set(c.utxo.token.category,(tokens.get(c.utxo.token.category)??0n)+c.utxo.token.amount);}
  const built=timedSync(provider,'fee-calculation',()=>q.priced(fee=>{
   const b=new TransactionBuilder({provider});for(const c of selected){const f=funding(c);b.addInput(f.input,f.unlocker);}
   if(split)b.addOutput({to:script,amount:1000n});
   const amount=q.fundingRemainder(b,total,(split?1000n:0n)+BigInt(tokens.size)*1000n,fee,'wallet preparation',false);
   b.addOutput({to:script,amount:amount<546n?546n:amount});
   for(const [category,amount]of tokens)b.addOutput({to:script,amount:1000n,token:{category,amount}});return b;
  },selected.map(c=>c.utxo),rate));
  const tx=built.builder.generateWcTransactionObject().transaction as Transaction;
  // Project only sizes/fees. Real txids are obtained from retained signed bytes,
  // then independently verified before the next operation can be authorized.
  const txid=hashTransaction(hexToBin(built.raw));
  const outputs:WalletCoin[]=tx.outputs.map((o,vout)=>({...owner,utxo:{txid,vout,satoshis:o.valueSatoshis,lockingBytecode:binToHex(o.lockingBytecode),...(o.token?{token:{category:binToHex(o.token.category),amount:o.token.amount}}:{})}}));
  inventory=inventory.filter(c=>!selected.includes(c)).concat(outputs);preparations.push({built,selected});return outputs;
 }
 // The second self-send spends only the BCH remainder of the first.
 // Include the first fee and outputs kept aside when comparing to the wallet.
 function secondOrigin(outputs:WalletCoin[]){
  try{send([outputs[1]!],false);}
  catch(error){
   if(!(error instanceof BchFundingError))throw error;
   const first=preparations[0]!,total=first.selected.reduce((n,c)=>n+c.utxo.satoshis,0n);
   throw new BchFundingError(total-outputs[1]!.utxo.satoshis+error.required,total,error.fee,'wallet preparation',first.built.fee);
  }
 }
 function sendFew(candidates:WalletCoin[],split:boolean){
  const selected:WalletCoin[]=[];let last:unknown;
  for(const coin of candidates.slice(0,16)){selected.push(coin);try{return send(selected,split);}catch(e){if(!/Insufficient BCH/.test(String(e)))throw e;last=e;}}
  throw last??Error('Insufficient independent BCH funding for safe preparation');
 }
 const origins=genesisCoins(p,inventory);
 if(shared&&(consolidate||origins.length===0)){
  const candidates=[...inventory].filter(c=>!c.utxo.token?.nft).sort((a,b)=>a.utxo.satoshis>b.utxo.satoshis?-1:1).slice(0,16);
  if(consolidate)send(candidates,false);
  else sendFew([...candidates].sort((a,b)=>Number(!!a.utxo.token)-Number(!!b.utxo.token)),false);
 }else if(!shared&&consolidate){
  const candidates=[...inventory].sort((a,b)=>a.utxo.satoshis>b.utxo.satoshis?-1:1).slice(0,16);
  secondOrigin(send(candidates,true));
 }else if(!shared&&origins.length<2){
  const candidates=[...inventory].sort((a,b)=>a.utxo.token&&!b.utxo.token?1:!a.utxo.token&&b.utxo.token?-1:a.utxo.satoshis>b.utxo.satoshis?-1:1),independent=candidates.filter(c=>!origins.includes(c));
  let prepared=false;
  if(origins.length===1&&independent.length){try{sendFew(independent,false);prepared=true;}catch(e){if(!/Insufficient BCH/.test(String(e)))throw e;}}
  if(!prepared)secondOrigin(sendFew(candidates,true));
 }
 const eligibleOrigins=genesisCoins(p,inventory);
 if(shared)eligibleOrigins.sort((a,b)=>a.utxo.satoshis>b.utxo.satoshis?-1:1);
 const [vault,queue]=eligibleOrigins;
 if(!vault||!shared&&(!queue||vault.utxo.txid===queue.utxo.txid))throw Error('Required wallet output-zero funding could not be prepared');
 const originsUsed=shared?[vault]:[vault,queue!],selected=[...originsUsed];
 const authorization={publicKey:hexToBin(owner.publicKey),authorization:new Uint8Array(65)};
 const listing={cost:1000n,add:(b:TransactionBuilder,c:q.Context)=>addAnnouncement(b,provider,{parameters:c.p,creator:owner.publicKey,queue:c.identity.queue})};
 const build=()=>timedSync(provider,'fee-calculation',()=>shared
  ?q.createShared(p,funding(vault),selected.slice(1).map(funding),authorization,provider,rate,listing)
  :q.create(p,funding(vault),funding(queue!),selected.slice(2).map(funding),authorization,provider,rate,listing));
 const available=inventory.filter(c=>!originsUsed.includes(c)&&(!c.utxo.token||!c.utxo.token.nft&&p.rewardCategory!==q.ZERO&&c.utxo.token.category===p.rewardCategory));
 available.sort((a,b)=>(shared?0:Number(!!b.utxo.token)-Number(!!a.utxo.token))||(a.utxo.satoshis>b.utxo.satoshis?-1:1));
 let created:ReturnType<typeof build>;
 for(;;){
  try{created=build();break;}
  catch(e){
   let next=0;
   if(shared&&e instanceof TokenFundingError){
    next=-1;
    let largest=0n;
    for(const [i,coin] of available.entries()){
     const amount=coin.utxo.token?.amount??0n;
     if(amount>largest){largest=amount;next=i;}
    }
   }
   if(!/Insufficient BCH|Insufficient tokens|dust/i.test(String(e))||!available[next]||selected.length>=16){
    if(e instanceof BchFundingError){
     const prepFees=preparations.reduce((n,s)=>n+s.built.fee,0n);
     const restricted=inventory.filter(c=>c.utxo.token&&c.utxo.token.category!==p.rewardCategory).reduce((n,c)=>n+c.utxo.satoshis,0n);
     throw new BchFundingError(e.required+prepFees+restricted,coins.reduce((n,c)=>n+c.utxo.satoshis,0n),e.fee,'full creation sequence',prepFees);
    }
    throw e;
   }
   selected.push(available.splice(next,1)[0]!);
  }
 }
 const tx=created.builder.generateWcTransactionObject().transaction as Transaction,script=binToHex(q.ownerScript(hexToBin(owner.publicKey)));
 const preparationFees=preparations.map(s=>s.built.fee.toString()),extra=preparations.reduce((n,s)=>n+s.built.fee,0n),totalFee=extra+created.fee;
 const quote:CreationQuote={transactions:preparations.length+1,approvals:preparations.length+1,preparationFees,creationFee:created.fee.toString(),totalFee:totalFee.toString(),walletDebit:(selected.reduce((n,c)=>n+c.utxo.satoshis,0n)-tx.outputs.filter(o=>binToHex(o.lockingBytecode)===script).reduce((n,o)=>n+o.valueSatoshis,0n)+extra).toString(),reserve:(p.cap*BigInt(p.releases)).toString(),rewardCategory:p.rewardCategory};
 return {quote,preparations,created,selected};
}

/** Preserve the direct path. If BCH is attached to unrelated fungible tokens
 * or spread across too many inputs, quote wallet-only consolidation that
 * returns every token category.
 * Quote the complete sequence before asking for any signatures. */
export function creationSequence(p:q.Parameters,coins:WalletCoin[],owner:WalletKey,provider:ElectrumCore,rate:bigint){
 const confirmed=coins.filter(isConfirmed);
 if(confirmed.length&&confirmed.length<coins.length){
  try{
   const direct=sequence(p,confirmed,owner,provider,rate);
   if(!direct.preparations.length)return direct;
  }catch{/* Fall back to the full inventory and normal funding diagnostics. */}
 }
 try{return sequence(p,coins,owner,provider,rate);}catch(error){
  const canConsolidate=coins.length>16||coins.some(c=>c.utxo.token&&!c.utxo.token.nft&&(c.utxo.token.category!==p.rewardCategory||provider.network===Network.CHIPNET&&coins.length===16));
  if(!(error instanceof BchFundingError)||!canConsolidate)throw error;
  return sequence(p,coins,owner,provider,rate,true);
 }
}
