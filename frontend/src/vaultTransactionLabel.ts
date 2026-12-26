/** A revised quote counts only the transactions still to be signed. */
export function vaultTransactionLabel(step:'wallet-preparation'|'action',completed:number,total:number){
 const purpose=step==='action'?'Create vault and fund rewards':
  total===2?'Prepare vault funds (self-send)':
  completed===0?'Prepare vault funds (first self-send)':'Prepare vault funds (second self-send)';
 const prefix=`Transaction ${completed+1} of ${total} · `;
 return {purpose,prefix,label:prefix+purpose};
}
