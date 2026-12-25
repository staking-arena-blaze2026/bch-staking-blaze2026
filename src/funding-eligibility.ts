import type {SpendableUtxo} from 'cashscript';
import type {WalletCoin} from './transactions-core.js';
import type {decodeRawTransaction} from './electrum-core.js';

export const cashonizeReservedInput='Transaction signing request aborted with error: input reserved by the wallet';
export const outpoint=(u:SpendableUtxo)=>u.txid+':'+u.vout;
export const protectedFundingMessage='Cashonize protects some of these funds. No suitable alternative was found. Receive unprotected BCH or the required tokens in this wallet, then try again.';

// Cashonize's identityDetection.ts recognizes publications and token genesis,
// then follows output-zero spends. Only use transactions already read by the
// wallet. Never infer an identity from the output index or amount alone.
export class IdentityIndex {
 private links=new Map<string,string[]>();
 private marked=new Set<string>();
 observed(txid:string){return this.links.has(txid);}
 observe(tx:ReturnType<typeof decodeRawTransaction>){
  if(this.links.has(tx.txid)||!/^76a914[a-f0-9]{40}88ac$/.test(tx.vout[0]?.scriptPubKey.hex??''))return;
  if(this.links.size>=2048){
   const oldest=this.links.keys().next().value!;
   this.links.delete(oldest);this.marked.delete(oldest);
  }
  const parents=tx.vin.filter(i=>i.vout===0).map(i=>i.txid);
  if(parents.some(id=>this.marked.has(id))||tx.vout.some(o=>o.scriptPubKey.hex.startsWith('6a0442434d52')||
    o.tokenData&&parents.includes(o.tokenData.category)))this.marked.add(tx.txid);
  this.links.set(tx.txid,parents);
 }
 holds(u:SpendableUtxo){
  if(u.vout!==0)return false;
  const seen=new Set<string>(),pending=[u.txid];
  while(pending.length){
   const id=pending.pop()!;
   if(this.marked.has(id)){this.marked.add(u.txid);return true;}
   if(seen.has(id))continue;
   seen.add(id);
   for(const parent of this.links.get(id)??[])pending.push(parent);
  }
  return false;
 }
}

export const protectionFlags=['identity','frozen','reserved','pledged'] as const;
export function protectedCoin(coin:SpendableUtxo,identities?:IdentityIndex){
 const hints=coin as SpendableUtxo&Partial<Record<typeof protectionFlags[number],boolean>>;
 return !!coin.token?.nft||protectionFlags.some(flag=>hints[flag]===true)||!!identities?.holds(coin);
}

// The wallet names no outpoint. A refusal with multiple wallet inputs only
// rules out spending them together. Try a disjoint plan first, then replace
// one input at a time, retaining a direct vault plan ahead of a self-send.
export function alternativeFunding<T>(coins:WalletCoin[],refusals:string[][],
 plan:(available:WalletCoin[])=>T,selected:(result:T)=>WalletCoin[],cost:(result:T)=>number=()=>1){
 const rejected=(result:T)=>{
  const points=new Set(selected(result).map(c=>outpoint(c.utxo)));
  return refusals.find(group=>group.length&&group.every(p=>points.has(p)));
 };
 const initial=plan(coins);
 const group=refusals.length&&rejected(initial);
 if(!group)return initial;
 let best:T|undefined;
 const exclusions=[refusals.flat(),...group.map(point=>[point])];
 for(const skip of exclusions){
  try{
   const next=plan(coins.filter(c=>!skip.includes(outpoint(c.utxo))));
   if(rejected(next))continue;
   if(cost(next)===1)return next;
   if(!best||cost(next)<cost(best))best=next;
  }catch(error){
   if(!/insufficient|funding|dust|minimum|negative|lower than/i.test(String(error)))throw error;
  }
 }
 if(best)return best;
 throw Object.assign(Error(protectedFundingMessage),{details:{code:'protected-funding'}});
}
