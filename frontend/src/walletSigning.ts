import {cashonizeReservedInput} from '../../src/funding-eligibility';
import type {DappConnectionManager} from '@wizardconnect/dapp';
import {RelayMsgAction} from '@wizardconnect/core';

export class ExplicitWalletRefusal extends Error {}
export class ProtectedInputRefusal extends ExplicitWalletRefusal {
 constructor(){super('Your wallet has protected one of the selected inputs. Please try using different funds.');}
}
function refusal(error:unknown){
 if(error===cashonizeReservedInput)return new ProtectedInputRefusal();
 if(error==='User rejected the transaction')return new ExplicitWalletRefusal('Wallet explicitly refused the signing request');
}

/** The SDK rejects both transport failures and authenticated wallet errors.
 * Only its response channel can establish refusal, never the thrown text.
 */
export async function signWithRefusalEvidence(
 manager:DappConnectionManager,request:Parameters<DappConnectionManager['signTransaction']>[0],
 options:Parameters<DappConnectionManager['signTransaction']>[1],retainLate?:(raw:string)=>Promise<void>,
 refuseLate?:(error:ExplicitWalletRefusal)=>Promise<void>,
){
 let sequence:number|undefined,late=false,arrived:string|undefined,retaining=false;
 let rejected:ExplicitWalletRefusal|undefined;
 const recover=()=>{
  if(!late||retaining)return;
  const saving=arrived?retainLate?.(arrived):rejected?refuseLate?.(rejected):undefined;
  if(!saving)return;
  retaining=true;
  void saving.then(()=>manager.off('messagereceived',received),()=>{retaining=false;});
 };
 const sent=(message:any)=>{
  // The installed SDK shallow-copies the request. Reconnects may also
  // re-emit older pending requests on this same manager.
  if(sequence===undefined&&message.action===RelayMsgAction.SignTransactionRequest&&
   message.transaction===request.transaction&&message.inputPaths===request.inputPaths&&
   Number.isSafeInteger(message.sequence))sequence=message.sequence;
 };
 const received=(message:any)=>{
  if(sequence===undefined||message.sequence!==sequence||message.action!==RelayMsgAction.SignTransactionResponse)return;
  if(typeof message.signedTransaction==='string'&&message.signedTransaction)arrived=message.signedTransaction;
  else if(!message.signedTransaction)rejected=refusal(message.error);
  recover();
 };
 manager.on('messagesent',sent);manager.on('messagereceived',received);
 try{
  const result=await manager.signTransaction(request,options);
  if(result.signedTransaction)return result;
  // A resolved SDK response is itself bound to this call.
  rejected??=refusal(result.error);
  if(rejected||arrived)throw Error('Wallet signing response incomplete');
  return result;
 }catch(error){
  if(rejected&&!arrived)throw rejected;
  late=!!retainLate&&sequence!==undefined;recover();throw error;
 }finally{manager.off('messagesent',sent);if(!late)manager.off('messagereceived',received);}
}
