import test from 'node:test';
import assert from 'node:assert/strict';
import {ElectrumCore,headerHash,type Header} from '../src/electrum-core.js';
function fixture(){
 const rows:string[]=[];let previous='00'.repeat(32),calls=0;
 for(let i=0;i<15;i++){const b=Buffer.alloc(80);Buffer.from(previous,'hex').reverse().copy(b,4);b.writeUInt32LE(i,68);const hex=b.toString('hex');rows.push(hex);previous=headerHash(hex);}
 const p=new ElectrumCore(()=>{throw Error('No transport');},{network:'mainnet'});p.endpoint='wss://a.test';
 p.request=async(method,...args)=>{assert.equal(method,'blockchain.block.headers');calls++;const start=Number(args[0]),count=Number(args[1]);return {count,hex:rows.slice(start,start+count).join('')};};
 const tip=(height:number)=>({height,hash:headerHash(rows[height]!)} as Header);
 return {p,tip,rows,calls:()=>calls};
}
test('linked headers reused only for an exact endpoint/tip and a covered range',async()=>{
 const f=fixture();await f.p.verifyHeaderChain(3,f.tip(14),new Map([[3,headerHash(f.rows[3]!)]]));assert.equal(f.calls(),1);
 await f.p.verifyHeaderChain(5,f.tip(14),new Map([[9,headerHash(f.rows[9]!)]]));assert.equal(f.calls(),1);
 await assert.rejects(f.p.verifyHeaderChain(5,f.tip(14),new Map([[9,'00'.repeat(32)]])),/mismatch/);assert.equal(f.calls(),1);
 f.p.endpoint='wss://b.test';await f.p.verifyHeaderChain(5,f.tip(14),new Map());assert.equal(f.calls(),2);
 await f.p.verifyHeaderChain(5,f.tip(13),new Map());assert.equal(f.calls(),3);
 await f.p.verifyHeaderChain(0,f.tip(14),new Map());assert.equal(f.calls(),4);
});
test('failed header verification never establishes reusable evidence',async()=>{
 const f=fixture();for(let i=0;i<2;i++)await assert.rejects(f.p.verifyHeaderChain(3,f.tip(14),new Map([[9,'00'.repeat(32)]])),/mismatch/);assert.equal(f.calls(),2);
});

test('MTP evidence is bound to the exact validated tip, endpoint and network; failed windows never cache',async()=>{
 const f=fixture();let reads=0;
 f.p.header=async height=>{reads++;const hex=f.rows[height]!;return {height,hex,hash:headerHash(hex),parent:height?headerHash(f.rows[height-1]!):'00'.repeat(32),time:height} as Header;};
 assert.equal(await f.p.medianTime(14,f.tip(14).hash),9);assert.equal(reads,11);
 assert.equal(await f.p.medianTime(14,f.tip(14).hash),9);assert.equal(reads,11);
 await assert.rejects(f.p.medianTime(14,'00'.repeat(32)),/MTP tip mismatch/);assert.equal(reads,22);
 await assert.rejects(f.p.medianTime(14,'00'.repeat(32)),/MTP tip mismatch/);assert.equal(reads,33);
 f.p.endpoint='wss://b.test';await f.p.medianTime(14,f.tip(14).hash);assert.equal(reads,44);
 await f.p.medianTime(13,f.tip(13).hash);assert.equal(reads,55);
 await f.p.medianTime(14);await f.p.medianTime(14);assert.equal(reads,77);
});

test('only the new suffix is fetched across transports, and a fork drops the old proof',async()=>{
 const {p,tip,rows}=fixture(),background=p.backgroundReader();
 background.endpoint=p.endpoint;
 const ranges:number[][]=[];
 const request=p.request;
 p.request=background.request=async(method,...args)=>{
  ranges.push(args.map(Number));return request(method,...args);
 };
 await background.verifyHeaderChain(0,tip(10),new Map());
 await p.verifyHeaderChain(3,tip(13),new Map([[4,tip(4).hash]]));
 assert.deepEqual(ranges,[[0,11],[11,3]]);
 const old=tip(13);
 const fork=Buffer.from(rows[13]!,'hex');fork.writeUInt32LE(99,76);rows[13]=fork.toString('hex');
 await p.verifyHeaderChain(0,tip(13),new Map());
 assert.equal(p.linkedHash(4,old),undefined);
 assert.equal(p.linkedHash(13,tip(13)),tip(13).hash);
 await assert.rejects(p.verifyHeaderChain(0,tip(13),new Map([[13,old.hash]])),/mismatch/);
});

test('one new MTP header advances the verified median window',async()=>{
 const {p,tip,rows}=fixture();let reads=0;
 p.request=async(_,height)=>{reads++;return rows[Number(height)];};
 assert.equal(await p.medianTime(12,tip(12).hash),7);
 assert.equal(await p.medianTime(13,tip(13).hash),8);
 assert.equal(reads,12);
});

test('Chipnet activation warmed on a background reader remains linked across new blocks',async()=>{
 const {tickContext,CHIPNET_ACTIVATION_MTP}=await import('../src/consensus-clock.js');
 const rows:string[]=[],ranges:number[][]=[];
 const p=new ElectrumCore(()=>{throw Error('No transport');},{network:'chipnet'});
 const background=p.backgroundReader();
 background.endpoint=p.endpoint='wss://chipnet.test';
 for(let i=0;i<32;i++){
  const bytes=Buffer.alloc(80);
  if(i)Buffer.from(headerHash(rows[i-1]!),'hex').reverse().copy(bytes,4);
  bytes.writeUInt32LE(CHIPNET_ACTIVATION_MTP-15+i,68);
  rows.push(bytes.toString('hex'));
 }
 let headers=0;
 p.request=background.request=async(method,start,count)=>{
  if(method==='blockchain.block.header'){headers++;return rows[Number(start)];}
  assert.equal(method,'blockchain.block.headers');
  ranges.push([Number(start),Number(count)]);
  return {count,hex:rows.slice(Number(start),Number(start)+Number(count)).join('')};
 };
 const at=async(reader:ElectrumCore,height:number)=>tickContext(reader,await reader.header(height));
 assert.equal((await at(background,30)).activationHeight,20);
 headers=0;
 assert.equal((await at(p,31)).activationHeight,20);
 assert.deepEqual(ranges,[[9,22],[31,1]]);
 assert.ok(headers<=2,'no repeated activation search');
});
