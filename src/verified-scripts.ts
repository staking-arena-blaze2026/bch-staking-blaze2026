import {createVirtualMachineBch2026,encodeTransaction,encodeTransactionOutputs,hashTransaction,type Output,type Transaction} from '@bitauth/libauth';

// Only the deterministic VM result is reusable. Every caller still checks its
// own live chain context, source authenticity, fee and transaction policy.
const verified=new Set<string>();
export function verifyScripts(transaction:Transaction,sourceOutputs:Output[]){
 const key=hashTransaction(encodeTransaction(transaction))+hashTransaction(encodeTransactionOutputs(sourceOutputs));
 if(verified.has(key))return true;
 const result=createVirtualMachineBch2026().verify({transaction,sourceOutputs});
 if(result===true){
  if(verified.size>=512)verified.delete(verified.values().next().value!);
  verified.add(key);
 }
 return result;
}
