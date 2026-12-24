import {useEffect,useState} from 'react';
import type {V3Network} from '../../src/v3/network';
import type {Asset} from '../../src/v2/model';
import {rawUnits,rawUnitsNotice,assetAmount,assetInputUnits,assetLabel,amountInputError,priorityRatio,wholeTokenRange} from './assetAmounts';
import {fetchTokenMetadata,tokenMetadataRetryMs,type TokenMetadata} from './tokenMetadata';

export function useTokenMetadata(network:V3Network,categories:readonly string[]){
 const key=[...new Set(categories.map(c=>c.toLowerCase()))]
  .filter(c=>/^[a-f0-9]{64}$/.test(c)&&c!=='0'.repeat(64)).sort().join(',');
 const [resolved,setResolved]=useState<Record<string,TokenMetadata>>({});
 useEffect(()=>{
  if(!key||network==='regtest')return;
  let active=true,timer:ReturnType<typeof setTimeout>;
  const read=async()=>{
   const entries=await Promise.all(key.split(',').map(async category=>{
    const metadata=await fetchTokenMetadata(network,category);
    if(active&&metadata)setResolved(old=>old[network+':'+category]===metadata?old:{...old,[network+':'+category]:metadata});
    return metadata;
   }));
   if(active&&entries.some(metadata=>metadata?.decimals===undefined))timer=setTimeout(read,tokenMetadataRetryMs);
  };
  void read();
  return ()=>{active=false;clearTimeout(timer);};
 },[network,key]);
 return (category:string)=>resolved[network+':'+category.toLowerCase()];
}

export function useAssetAmounts(network:V3Network,assets:readonly (Asset|undefined)[]){
 const live=useTokenMetadata(network,assets.flatMap(a=>a?.kind==='token'?[a.category]:[]));
 const {lookup,pin}=useDenominations(live,network);
 const metadata=(a:Asset)=>a.kind==='token'?lookup(a.category):undefined;
 return {
  metadata,
  pinAmount:(a:Asset,text:string,field?:string)=>{if(a.kind==='token')pin(a.category,text,field);},
  inputLabel:(a:Asset)=>rawUnits(a,metadata(a))?'raw units':assetLabel(a,metadata(a)),
  notice:(a:Asset)=>rawUnits(a,metadata(a))?rawUnitsNotice:undefined,
  assetAmount:(a:Asset,raw:bigint)=>assetAmount(a,raw,metadata(a)),
  assetLabel:(a:Asset)=>assetLabel(a,metadata(a)),
  assetInputUnits:(a:Asset,text:string)=>assetInputUnits(a,text,metadata(a)),
  amountInputError:(a:Asset)=>amountInputError(a,metadata(a)),
  wholeTokenRange:(a:Asset,min:bigint,max:bigint)=>wholeTokenRange(a,min,max,metadata(a)),
  priority:(s:Asset,n:bigint,r:Asset,d:bigint)=>priorityRatio(s,n,r,d,metadata),
 };
}

// A cleared field can adopt newly resolved precision. Until then all amounts
// for the same token in this form use the denomination shown at entry.
export function useDenominations(live:(category:string)=>TokenMetadata|undefined,scope:string){
 const [pins,setPins]=useState<Record<string,{metadata:TokenMetadata;fields:Set<string>}>>({});
 const key=(category:string)=>scope+':'+category.toLowerCase();
 const lookup=(category:string)=>pins[key(category)]?.metadata??live(category);
 function pin(category:string,text:string,field='reward'){
  const value=lookup(category)??{};
  setPins(old=>{
   const next={...old};
   const fields=new Set(old[key(category)]?.fields);
   if(text)fields.add(field);
   else fields.delete(field);
   if(fields.size)next[key(category)]={metadata:value,fields};
   else delete next[key(category)];
   return next;
  });
 }
 return {lookup,pin};
}
