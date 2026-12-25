import type {WalletCoin} from '../transactions-core.js';
import type {FundingEvidence,Intent} from './wallet.js';
import {RejectedCombination} from '../funding-eligibility.js';

/** Evidence from a sized candidate, never the wallet application's balance. */
export class BchFundingError extends Error {
 constructor(readonly required:bigint,readonly available:bigint,readonly fee:bigint,readonly phase='creation',readonly preparationFees=0n){
  super(`Insufficient BCH: tested ${phase} needs ${required} satoshis including ${fee+preparationFees} fee satoshis. Tested inputs total ${available} satoshis`);
 }
}
export class TokenFundingError extends Error {
 constructor(readonly category:string,readonly required:bigint,readonly available:bigint){
  super('Insufficient tokens in the selected wallet inputs');
 }
 get balance(){return {category:this.category,required:this.required,available:this.available};}
}
export const errorMessage=(e:unknown):string=>(e instanceof Error?e.message:String(e)).replace(/^(?:Error:\s*)+/,'');

type Inventory={coins:WalletCoin[];held:WalletCoin[];local:WalletCoin[];evidence:FundingEvidence;combinations:string[][]};
const satoshis=(coins:WalletCoin[])=>coins.reduce((n,c)=>n+c.utxo.satoshis,0n);

/** Compare a sized failure with the entire reported inventory, never just
 * the subset selected by the builder. No extra wallet or network reads. */
export function fundingFailure(error:unknown,{coins,held,local,evidence:e,combinations}:Inventory,
 operation:Intent['kind'],category:string|undefined,amount:bigint,eligibleGenesis?:number,originsNeeded=0){
 const create=operation==='create',cause=errorMessage(error);
 const rejected=error instanceof RejectedCombination;
 const sized=error instanceof BchFundingError?error:undefined;
 const preparation=sized?.phase==='wallet preparation';
 const restricted=satoshis(coins.filter(c=>c.utxo.token&&c.utxo.token.category!==category));
 const spendable=BigInt(e.available)-(create?0n:restricted);
 const tokens=(rows:WalletCoin[])=>rows.reduce((n,c)=>n+(c.utxo.token&&c.utxo.token.category===category?c.utxo.token.amount:0n),0n);
 const balance=category?{category,required:amount,available:tokens(coins),protected:tokens(held),reserved:tokens(local)}:undefined;
 const tokenGap=balance&&balance.available<amount;
 const missing=eligibleGenesis!==undefined&&eligibleGenesis<originsNeeded;
 const required=sized?.required;
 const shortfall=required===undefined?undefined:required>spendable?required-spendable:0n;
 const asset=create?'reward':'stake';
 const reasons:string[]=[];
 if(rejected)reasons.push('The wallet rejected a previous input combination. Check the protected inputs in Cashonize before retrying.');
 else if(tokenGap){
  reasons.push(`Insufficient spendable ${asset} tokens. Check the token balance in the connected wallet.`);
  if(balance.protected)reasons.push('Some required tokens are wallet-protected.');
  if(balance.reserved)reasons.push('Some required tokens are reserved locally. Inspect Transaction recovery.');
 }else if(shortfall||!spendable){
  if(shortfall)reasons.push(`Insufficient spendable BCH. The tested ${preparation?'wallet preparation':'plan'} is short by ${shortfall} satoshis.`);
  else reasons.push('No spendable BCH found in the checked addresses.');
  if(held.length)reasons.push('Some BCH is wallet-protected.');
  if(local.length)reasons.push('Some BCH is reserved locally. Inspect Transaction recovery.');
  if(!local.length)reasons.push('Check the connected wallet and its available inputs.');
 }else if(missing)reasons.push('Too few eligible genesis inputs. Wallet preparation failed. Check the available token-free BCH inputs.');
 else reasons.push('No suitable input selection was found. Check for fragmented funds or token restrictions in the wallet.');
 const summary=reasons.join(' ');
 const automaticPreparation=create?[
  missing?`Direct creation needs ${originsNeeded} eligible genesis input${originsNeeded===1?'':'s'}.`:'',
  rejected?'No alternative plan avoided the rejected combination.':
  tokenGap?'Preparation cannot supply missing reward tokens.':
  !coins.length?'No spendable inputs for a self-send.':
  preparation?'The self-send could not cover its fee and minimum outputs. The later creation fee is unknown.':
  shortfall?'Available inputs cannot cover the tested creation sequence.':
  'No complete plan met the input and output requirements within 16 inputs per transaction.'
 ].filter(Boolean).join(' '):undefined;
 const fee=sized&&(sized.fee+sized.preparationFees).toString();
 const details={...e,code:create?'creation-funding':'action-funding',operation,cause,eligibleGenesis,automaticPreparation,
  eligibleAvailable:spendable.toString(),restricted:restricted.toString(),required:required?.toString(),fee,
  shortfall:shortfall?.toString(),tokenBalance:balance,rejectedCombinations:combinations.length,inputLimit:16};
 const lines=[cause,`Reported by the provider for ${e.addresses} checked addresses. Amounts are provisional.`,
  `Total detected BCH (sats) ${e.reported}\nSpendable BCH (sats) ${spendable}\nProtected BCH (sats) ${e.protected}\nLocally reserved BCH (sats) ${e.reserved}`,
  restricted&&`${restricted} sats attached to unrelated tokens ${create?'require token-preserving preparation.':'are excluded from this action.'}`,
  sized?`Required BCH for tested ${sized.phase} including fees (sats) ${required} · Fees ${fee} · Shortfall ${shortfall}`:'A complete BCH fee quote is unavailable.',
  balance&&`${create?'Reward':'Stake'} tokens (raw units) · Required ${amount} · Spendable ${balance.available} · Protected ${balance.protected} · Locally reserved ${balance.reserved} · Category ${balance.category}`,
  create&&`Eligible genesis UTXOs ${eligibleGenesis}. ${automaticPreparation}`,
  combinations.length&&`Previously rejected combinations ${combinations.length}. These do not identify individual protected inputs.`,
  local.length&&'Inspect Transaction recovery.',...e.reservations.map(r=>r.id+' · '+r.reason)];
 return Object.assign(new Error(lines.filter(Boolean).join('\n'),{cause:error}),{details,summary});
}
