import {readFile,readdir,writeFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {createHash} from 'node:crypto';

const input=resolve(process.argv[2]);
const sha=process.env.GITHUB_SHA;
if(!/^[0-9a-f]{40}$/.test(sha??''))throw Error('Exact source SHA required');
const html=await readFile(join(input,'index.html'),'utf8');
const bundles=[...html.matchAll(/\b(?:src|href)=["']([^"']+\.(?:js|css))["']/g)].map(([,path])=>path);
if(!bundles.length||bundles.some(path=>!path.startsWith('./assets/')))throw Error('Pages bundles must use relative ./assets/ paths');
const assets=[];
async function inventory(dir,prefix=''){
 for(const entry of await readdir(dir,{withFileTypes:true})){
  const path=prefix+entry.name;
  if(entry.isDirectory())await inventory(join(dir,entry.name),path+'/');
  else{const data=await readFile(join(dir,entry.name));assets.push({path,sha256:createHash('sha256').update(data).digest('hex'),bytes:data.length});}
 }
}
await inventory(input);
const release={sourceRepository:'https://github.com/staking-arena-blaze2026/bch-staking-blaze2026',sourceBranch:'blaze2026',sourceCommit:sha,websiteRepository:'https://github.com/staking-arena-blaze2026/bch-staking-blaze2026',url:'https://stakearena.bethechange.global/',builtAt:new Date().toISOString(),network:'mainnet',defaultNetwork:'mainnet',networks:['mainnet','chipnet'],chipnetTransactionsEnabled:true,sourceBaseline:'0f2666c4002098c3534ddec9986b8f9114986119',websiteBaseline:'e685e6bd62381c3a587b3cb1d0c79d2affc0f459',mainnetEnabled:true,walletTransactionVerified:false,assets};
const serialized=JSON.stringify(release,null,2)+'\n';
await writeFile(join(input,'release.json'),serialized);
