import {EventEmitter} from 'node:events';
import {expect,it} from 'vitest';
import {ExplicitWalletRefusal,signWithRefusalEvidence} from '../src/walletSigning';
it('authenticated matching refusal releases funds; thrown error text alone cannot',async()=>{
 const manager=Object.assign(new EventEmitter(),{signTransaction:async()=>{manager.emit('messagesent',{action:'sign_transaction_request',sequence:3});manager.emit('messagereceived',{action:'sign_transaction_response',sequence:3,error:'User rejected the transaction'});throw Error('User rejected');}});
 await expect(signWithRefusalEvidence(manager as any,{} as any,{})).rejects.toBeInstanceOf(ExplicitWalletRefusal);
 manager.signTransaction=async()=>{throw Error('User rejected or transport timed out');};await expect(signWithRefusalEvidence(manager as any,{} as any,{})).rejects.not.toBeInstanceOf(ExplicitWalletRefusal);
 expect(manager.listenerCount('messagesent')).toBe(0);expect(manager.listenerCount('messagereceived')).toBe(0);
});
it('unrelated response sequence never releases an uncertain request',async()=>{
 const manager=Object.assign(new EventEmitter(),{signTransaction:async()=>{manager.emit('messagesent',{action:'sign_transaction_request',sequence:3});manager.emit('messagereceived',{action:'sign_transaction_response',sequence:2,error:'User rejected the transaction'});throw Error('Connection lost');}});
 await expect(signWithRefusalEvidence(manager as any,{} as any,{})).rejects.not.toBeInstanceOf(ExplicitWalletRefusal);
});

it('retains a matching authenticated response delivered after the SDK cancelled its promise',async()=>{
 const {vi}=await import('vitest'),retain=vi.fn(async()=>{});
 const manager=Object.assign(new EventEmitter(),{signTransaction:async()=>{manager.emit('messagesent',{action:'sign_transaction_request',sequence:7});throw new DOMException('Session interrupted','AbortError');}});
 await expect(signWithRefusalEvidence(manager as any,{} as any,{},retain)).rejects.toThrow('Session interrupted');
 manager.emit('messagereceived',{action:'sign_transaction_response',sequence:6,signedTransaction:'unrelated'});expect(retain).not.toHaveBeenCalled();
 manager.emit('messagereceived',{action:'sign_transaction_response',sequence:7,signedTransaction:'signed bytes'});
 await Promise.resolve();expect(retain).toHaveBeenCalledExactlyOnceWith('signed bytes');expect(manager.listenerCount('messagereceived')).toBe(0);
 manager.emit('messagereceived',{action:'sign_transaction_response',sequence:7,signedTransaction:'signed bytes'});expect(retain).toHaveBeenCalledOnce();
});
it('does not drop evidence when a signature event races SDK rejection',async()=>{
 const {vi}=await import('vitest'),retain=vi.fn(async()=>{});
 const manager=Object.assign(new EventEmitter(),{signTransaction:async()=>{manager.emit('messagesent',{action:'sign_transaction_request',sequence:9});manager.emit('messagereceived',{action:'sign_transaction_response',sequence:9,signedTransaction:'racing bytes'});throw Error('Connection lost');}});
 await expect(signWithRefusalEvidence(manager as any,{} as any,{},retain)).rejects.toThrow('Connection lost');await Promise.resolve();expect(retain).toHaveBeenCalledExactlyOnceWith('racing bytes');
});

const reserved='Transaction signing request aborted with error: input reserved by the wallet';
const friendly='Your wallet has protected one of the selected inputs. Please try using different funds.';
for(const mode of ['matched','text only','unrelated','different request','signed','racing signature','similar error']){
 it('Cashonize protected input evidence: '+mode,async()=>{
  const request={transaction:{},inputPaths:[]} as any;
  const manager=Object.assign(new EventEmitter(),{signTransaction:async()=>{
   manager.emit('messagesent',{action:'sign_transaction_request',sequence:4,...request});
   manager.emit('messagesent',{action:'sign_transaction_request',sequence:5,transaction:{},inputPaths:[]});
   const response={action:'sign_transaction_response',sequence:mode==='unrelated'?3:mode==='different request'?5:4};
   if(mode!=='text only')manager.emit('messagereceived',{...response,error:mode==='similar error'?reserved+'.':reserved,signedTransaction:mode==='signed'?'bytes':undefined});
   if(mode==='racing signature')manager.emit('messagereceived',{...response,signedTransaction:'signed'});
   throw Error(reserved);
  }});
  const result=signWithRefusalEvidence(manager as any,request,{});
  if(mode==='matched')await expect(result).rejects.toThrow(friendly);
  else await expect(result).rejects.not.toBeInstanceOf(ExplicitWalletRefusal);
 });
}
it('recovers a timed-out request only on a late matching Cashonize refusal',async()=>{
 const {vi}=await import('vitest'),release=vi.fn(async()=>{});
 const manager=Object.assign(new EventEmitter(),{signTransaction:async()=>{
  manager.emit('messagesent',{action:'sign_transaction_request',sequence:12});throw Error('timeout');
 }});
 await expect(signWithRefusalEvidence(manager as any,{} as any,{},async()=>{},release)).rejects.toThrow('timeout');
 expect(release).not.toHaveBeenCalled();
 manager.emit('messagereceived',{action:'sign_transaction_response',sequence:12,error:reserved});
 await Promise.resolve();
 expect(release).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({message:friendly}));
 expect(manager.listenerCount('messagereceived')).toBe(0);
});
