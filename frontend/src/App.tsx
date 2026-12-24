import {tokenAsset,bchAsset} from './assetAmounts';
import {useAssetAmounts} from './useAssetAmounts';
import Brand from './Brand';
import {switchNetwork} from './activeNetwork';
import {v3Chain} from './v3Config';
import {vaultShareLink} from './vaultCatalog';
import {BrowserCreateForm,BrowserOfferForm,VaultImport} from './BrowserWalletForms';
import SettlementStatus from './SettlementStatus';
import TransactionStatus from './TransactionStatus';
import { WalletTransactionsContext, useWalletTransactions, transactionApi, type WalletTransactions } from './walletTransactions';
import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react';
import { bch, offerStatus, short, staleReason, tokenUnits, utc, type Envelope, type Offer, type Vault } from './model';
import { competingOffers, offerPreview, periodLength, routeFromHash, vaultHref, vaultStatus, vaultSchedule, registrationAllowed } from './marketplace';
import { useArena } from './useArena';
import WalletConnect from './WalletConnect';
import { MAINNET_NETWORK, CHIPNET_NETWORK, REGTEST_NETWORK, requiredNetworkForVault } from './walletNetwork';
import About from './About';
import './style.css';

const QueueArena=lazy(()=>import('./QueueArena'));
const GeneralizedVaults=lazy(()=>import('./GeneralizedVaults'));
const GeneralizedAssets=lazy(()=>import('./GeneralizedAssets'));

function Term({label,children}:{label:string;children:ReactNode}) { return <div><dt>{label}</dt><dd>{children}</dd></div>; }
function PreviewNote() { const wallet=useWalletTransactions(); return <div className="preview-note"><strong>Chipnet test funds only</strong><p>{wallet?'Review and approve each funding or covenant operation in your chipnet wallet. Validated broadcasts can appear as Pending / Unconfirmed (0-conf).':'Create Vault and Make an Offer are unavailable until wallet-authorized transactions are implemented for browser mode. These forms are previews only.'}</p></div>; }
function State({title,children}:{title:string;children:ReactNode}) {return <section className="empty"><h2>{title}</h2><p>{children}</p></section>;}
function VaultList({data,stale,now}:{data:Envelope;stale:boolean;now:number}) {
  return <ul className="vault-list">{data.vaults.map(v=><li key={v.category}><a className="vault-row" href={vaultHref(v.category)}>
    <div className="vault-name"><span className="vault-symbol" aria-hidden="true">◇</span><strong>Vault {short(v.category)}</strong>{v.transactionStatus==='confirmed'&&<small>Confirmed · {v.confirmations} confirmation(s)</small>}<span className={`badge ${vaultStatus(v,data.tip,now).toLowerCase().split(' ')[0]}`}>{vaultStatus(v,data.tip,now)}{stale?' · at snapshot':''}</span></div>
    <dl><Term label="Maximum reward / period"><strong>{bch(v.config.cap)} BCH</strong></Term><Term label="Reward asset">Native BCH</Term><Term label="Total periods">{v.config.periods}</Term><Term label="Period duration">{periodLength(v.config.periodSeconds)}</Term></dl><span className="row-arrow" aria-hidden="true">↗</span>
  </a></li>)}</ul>;
}
function OfferTable({offers,asset,network,inactive=false}:{offers:Offer[];asset:ReturnType<typeof tokenAsset>;network:Envelope['chain'];inactive?:boolean}) {
  const {assetAmount,priority}=useAssetAmounts(network,[asset]);
  return <div className="table-scroll"><table><caption className="sr-only">{inactive?'Inactive registrations':'Competing offers ranked by priority'}</caption><thead><tr><th>{inactive?'Registration':'Rank'}</th><th>Offer</th><th>Stake S</th><th>Lock T</th><th>Reward R</th><th>Max wins W</th><th>{inactive?'Status':'Priority P'}</th></tr></thead><tbody>{offers.map((o,i)=><tr key={o.slot}><td>{inactive?'—':i+1}</td><th scope="row">Offer #{o.slot.toString().padStart(2,'0')}{o.transactionStatus&&<small>{o.transactionStatus==='unconfirmed'?'Pending / Unconfirmed (0-conf)':'Confirmed'}</small>}</th><td>{assetAmount(asset,BigInt(o.stake))}</td><td>{o.duration}<small>periods per win</small></td><td>{bch(o.reward)}<small>BCH / winning period</small></td><td>{o.maxWins}<small>{o.wins} won</small></td><td><strong>{inactive?offerStatus(o):priority(asset,BigInt(o.stake)*BigInt(o.duration),bchAsset,BigInt(o.reward))}</strong></td></tr>)}</tbody></table></div>;
}
function AllocationWithdrawals({vault,network}:{vault:Vault;network:Envelope['chain']}) {
  const asset=tokenAsset(vault.config.stakingCategory),{assetAmount}=useAssetAmounts(network,[asset]);
  const connectedWallet=useWalletTransactions(),wallet=connectedWallet?.browser?null:connectedWallet;
  const [status,setStatus]=useState(''),[busy,setBusy]=useState(false);
  async function withdraw(id:string) {
    if(!wallet||busy) return;
    setBusy(true);
    try {const tx=await wallet.execute({kind:'withdraw',allocation:id});setStatus(`Withdrawal broadcast: ${tx.txid}. Awaiting confirmation.`);}
    catch(error){setStatus(String(error));}finally{setBusy(false);}
  }
  return <section><h2>Independent stake withdrawals</h2>{vault.allocations.length?vault.allocations.map(a=><div key={a.id}><code>{short(a.id)}</code> · {assetAmount(asset,BigInt(a.stake))} · matures {utc(a.maturity)} <button type="button" disabled={!wallet||busy||!a.eligible||!!a.withdrawal} onClick={()=>{void withdraw(a.id);}}>{a.withdrawal?'Withdrawn':'Withdraw stake'}</button></div>):<p>No winning allocations yet.</p>}<p role="status">{status}</p></section>;
}
function VaultDetails({vault:v,data,stale,now}:{vault:Vault;data:Envelope;stale:boolean;now:number}) {
  const asset=tokenAsset(v.config.stakingCategory),{assetAmount,assetLabel}=useAssetAmounts(data.chain,[asset]);
  const offers=competingOffers(v), inactive=v.offers.filter(o=>!offers.some(r=>r.slot===o.slot));
  return <><a className="back-link" href="#/">← All vaults</a><div className="page-title"><div><p className="eyebrow">VAULT TERMS</p><h1>Vault {short(v.category)}</h1><span className="badge">{vaultStatus(v,data.tip,now)}{stale?' · at snapshot':''}</span></div><div className="action"><a className="button" role="link" tabIndex={registrationAllowed(v,data.tip,stale,now)?0:-1} aria-disabled={!registrationAllowed(v,data.tip,stale,now)} href={registrationAllowed(v,data.tip,stale,now)?`${vaultHref(v.category)}/offer`:undefined} onClick={e=>{if(!registrationAllowed(v,data.tip,stale,now))e.preventDefault();}}>Make an Offer</a><small>Experimental · wallet-authorized chipnet transactions</small></div></div>
    <section className="panel"><dl className="terms"><Term label="Maximum reward per period"><strong className="amount">{bch(v.config.cap)} BCH</strong></Term><Term label="Reward asset">Native BCH</Term><Term label="Staking asset"><span title={asset.category}>{assetLabel(asset)}</span></Term><Term label="Period length">{periodLength(v.config.periodSeconds)}<small>{tokenUnits(v.config.periodSeconds)} seconds</small></Term><Term label="Total periods">{v.config.periods}</Term><Term label="Next scheduled UTC boundary">{vaultSchedule(v,data.tip,now)?.nextBoundary?utc(vaultSchedule(v,data.tip,now)!.nextBoundary!):'None'}</Term><Term label="Remaining periods">{Math.max(0,v.config.periods-v.period)}</Term><Term label="Outstanding processing steps">{vaultSchedule(v,data.tip,now)?.steps??'Unknown'}</Term><Term label={stale?'Period at snapshot':'Current period'}>{v.period>=v.config.periods?'Completed':`${v.period+1} of ${v.config.periods}`}<small>{v.period} settled</small></Term></dl><p className="panel-note">Vault terms are immutable after publication. Rewards are native BCH. This v1 vault uses native BCH rewards. Choose BCH or CashToken assets from Create Vault.</p></section>
    <section className="conditions"><h2>Staking conditions</h2><ul><li>Commit S × W tokens upfront. Each win locks S separately for T periods; losing consumes no stake.</li><li>Stake: {assetAmount(asset,1000n)} to {assetAmount(asset,1000000n)}. Lock duration and maximum wins: 1–{v.config.periods} each.</li><li>Requested reward: 0.00001000–{bch(v.config.cap)} BCH per winning period. Rewards are not guaranteed.</li><li>16 lifetime registrations. {v.offers.length} registered. {v.phase==='activated'?'Registration is paused while the current period is activated.':'Registration requires an open phase and an unfinished schedule.'}</li><li>Each winning lock matures at its winning period’s scheduled boundary plus T periods, using chain time. Cancellation does not unlock allocated stakes or change a frozen roster.</li></ul></section>
    <section className="panel offer-panel"><div className="section-title"><div><h2>{v.period>=v.config.periods?'Final roster ranking':'Competing offers'}</h2><p>P = S × T / R. Higher priority ranks first; exact ties go to earlier canonical registration.</p></div><span className="badge">{v.phase==='activated'?'Frozen period roster':'Provisional roster'}{stale?' · not current':''}</span></div><p className="ranking-note">{v.phase==='activated'?'This ranking uses the activated snapshot; later cancellations affect future periods.':'Eligibility freezes when a period activates.'}</p>{offers.length?<OfferTable offers={offers} asset={asset} network={data.chain}/>:<State title="No competing offers">No eligible offers are present in this indexed roster.</State>}</section>
    {!!inactive.length&&<details className="advanced"><summary>Inactive live registrations ({inactive.length})</summary><OfferTable offers={inactive} asset={asset} network={data.chain} inactive/></details>}
    <AllocationWithdrawals vault={v} network={data.chain}/>{data.chain==='chipnet'&&<p><a href={vaultShareLink(v.category,v.config)}>Share this vault for verified local import</a></p>}<details className="advanced"><summary>Advanced vault information</summary><dl className="technical"><Term label="Transaction status">{v.transactionStatus==='unconfirmed'?'Unconfirmed (0-conf)':'Confirmed'} · {v.confirmations??'—'} confirmation(s)</Term><Term label="Vault category"><code>{v.category}</code></Term><Term label="Staking category"><code>{v.config.stakingCategory}</code></Term><Term label="Schedule starts (UTC)">{utc(v.config.epoch)}</Term><Term label="Protocol period index">{v.period} (zero-based)</Term><Term label="Phase">{v.phase}</Term><Term label="Indexed chain MTP">{data.tip?utc(data.tip.mtp):'Unavailable'}</Term><Term label="State outpoint"><code>{v.stateOutpoint}</code></Term><Term label="Genesis transaction"><code>{v.config.genesis}</code></Term><Term label="Indexed BCH reserve">{bch(v.bchSatoshis)} BCH</Term></dl><p>Registration order is canonical state-spend order, not browser time or mempool arrival. Indexer projections can change after a reorganization.</p></details>
  </>;
}
function OfferForm({vault:v,tip,stale,now,network}:{vault:Vault;network:Envelope['chain'];tip:Envelope['tip'];stale:boolean;now:number}) {
  const wallet=useWalletTransactions();
  const asset=tokenAsset(v.config.stakingCategory),{assetAmount,assetLabel,pinAmount,inputLabel,notice,metadata,priority}=useAssetAmounts(network,[asset]);
  const [funding,setFunding]=useState(''),[status,setStatus]=useState(''),[busy,setBusy]=useState(false);
  async function submit() {
    if(!wallet || busy || !result.terms || result.commitment===undefined || !registrationAllowed(v,tip,stale)) return;
    setBusy(true);
    try {
      const [txid,vout]=funding.split(':');
      const terms=result.terms;
      setStatus('Approve preparation of exact token escrow in your wallet.');
      const prepared=await wallet.execute({kind:'prepare-offer',funding:{txid,vout:Number(vout)},amount:result.commitment.toString()});
      setStatus('Escrow preparation broadcast. Approve offer registration in your wallet.');
      const offer=await wallet.execute({kind:'offer',category:v.category,funding:{txid:prepared.txid,vout:0},terms});
      setStatus(`Offer broadcast: ${offer.txid}. Awaiting confirmation.`);
    } catch(error) {setStatus(String(error));} finally {setBusy(false);}
  }

  const [s,setS]=useState(''),[t,setT]=useState(''),[r,setR]=useState(''),[w,setW]=useState('');
  const result=offerPreview(s,t,r,w,v,metadata(asset)),touched=!!(s||t||r||w);
  return <><a className="back-link" href={vaultHref(v.category)}>← Vault details</a><div className="page-title"><div><p className="eyebrow">STAKER</p><h1>Make an Offer</h1><p>Plan your terms for vault {short(v.category)}.</p></div></div><PreviewNote/>
    <form className="form-panel" onSubmit={e=>e.preventDefault()}><div className="form-grid">
      <label>Stake amount S<input inputMode="numeric" maxLength={30} placeholder="e.g. 3000" value={s} onChange={e=>{pinAmount(asset,e.target.value);setS(e.target.value);}}/><small>{notice(asset)?'raw units':'Whole '+inputLabel(asset)}</small>{notice(asset)&&<small>{notice(asset)}</small>}</label>
      <label>Lock duration T<input inputMode="numeric" maxLength={2} placeholder={`1–${v.config.periods}`} value={t} onChange={e=>setT(e.target.value)}/><small>Whole periods per winning allocation</small></label>
      <label>Reward requested R (BCH)<input inputMode="decimal" maxLength={25} placeholder="e.g. 0.00001000" value={r} onChange={e=>setR(e.target.value)}/><small>Per winning period · maximum {bch(v.config.cap)} BCH</small></label>
      <label>Maximum wins W<input inputMode="numeric" maxLength={2} placeholder={`1–${v.config.periods}`} value={w} onChange={e=>setW(e.target.value)}/><small>Stake is committed upfront for every possible win</small></label>
    </div><div className="calculation" aria-live="polite"><dl><Term label="Calculated priority P = S × T / R"><output>{result.terms?priority(asset,BigInt(result.terms.stake)*BigInt(result.terms.duration),bchAsset,BigInt(result.terms.reward)):'—'}</output></Term><Term label="Required upfront commitment S × W"><output>{result.commitment!==undefined?assetAmount(asset,result.commitment):'—'}</output></Term></dl><p>Commitment excludes BCH transaction fees and carrier costs. This estimate does not reserve a slot or guarantee eligibility.</p>{touched&&result.error&&<p className="field-error" role="status">{result.error}</p>}</div>
    <p className="muted">Wallet signature and a valid on-chain registration will be required. {v.period>=v.config.periods?'This vault’s schedule is complete.':v.phase==='activated'?'Registration is currently paused in the indexed state.':v.offers.length>=16?'This vault has reached its lifetime registration capacity.':'Terms must still satisfy the canonical state when submitted.'}</p><label>Wallet token funding outpoint<input value={funding} onChange={e=>setFunding(e.target.value)} placeholder="transaction ID:output index"/><small>Receive address index 0; requires S × W tokens and at least 15,000 satoshis.</small></label><button className="button" type="button" disabled={!wallet||busy||!registrationAllowed(v,tip,stale,now)||!!result.error||!result.commitment||!/^[a-f0-9]{64}:\d+$/i.test(funding)} onClick={()=>{void submit();}}>{busy?'Awaiting wallet…':'Make an Offer'}</button><p role="status">{status}</p></form></>;
}
export default function App() {
  const [hash,setHash]=useState(()=>window.location.hash);
  useEffect(()=>{
    const change=()=>{setHash(window.location.hash);window.scrollTo({top:0,behavior:'instant'});};
    window.addEventListener('hashchange',change);
    return()=>window.removeEventListener('hashchange',change);
  },[]);
  const stablecoin=hash==='#/about/stablecoin';
  if(hash==='#/what-changed')return <About development/>;
  return hash==='#/about'||stablecoin?<About stablecoin={stablecoin}/>:<ArenaApp/>;
}

function ArenaApp() {
  const [transactions,setTransactions]=useState<WalletTransactions|null>(null);
  const live=useArena(),[route,setRoute]=useState(()=>routeFromHash(window.location.hash));
  useEffect(()=>{const change=()=>{setRoute(routeFromHash(window.location.hash));window.scrollTo({top:0,behavior:'instant'});};window.addEventListener('hashchange',change);return()=>window.removeEventListener('hashchange',change);},[]);
  const stale=live.fromSnapshot?'Saved indexed snapshot from a previous visit. Historical data, not current; the chain state has not been verified.':staleReason(live.data,live.now,live.error);
  const vault='id' in route?live.data?.vaults.find(v=>v.category===route.id||v.config.genesis===route.id):undefined;
  const getRequiredNetwork = () => {
    const selected = routeFromHash(window.location.hash);
    if(selected.page==='v3'||v3Chain==='mainnet')return v3Chain==='mainnet'?MAINNET_NETWORK:v3Chain==='regtest'?REGTEST_NETWORK:CHIPNET_NETWORK;
    return 'id' in selected && selected.page!=='v2vault' ? requiredNetworkForVault(live.data, live.data?.vaults.find(v=>v.category===selected.id||v.config.genesis===selected.id)?.category??selected.id) : CHIPNET_NETWORK;
  };
  const unavailable=<State title={live.pending?'Loading vaults…':'Vault data unavailable'}>{live.pending?'Reading validated vault terms from the indexer.':'No validated vault data is available for this view. The indexer may be offline; no available vaults have been invented.'}</State>;
  return <WalletTransactionsContext.Provider value={transactions}><div className="app"><a className="skip-link" href="#content" onClick={e=>{e.preventDefault();document.getElementById('content')?.focus();}}>Skip to content</a><header className="header"><Brand/><nav aria-label="Main navigation"><a className="about-nav" href="#/about">About</a><a href="#/v3/my-offers">My Offers</a><label>Network<select aria-label="Network" value={v3Chain} onChange={e=>switchNetwork(e.target.value as 'mainnet'|'chipnet')}><option value="mainnet">Mainnet</option><option value="chipnet">Chipnet</option>{v3Chain==='regtest'&&<option value="regtest">Regtest</option>}</select></label><span>{v3Chain==='regtest'?'REGTEST — V3 DEVELOPMENT':null}</span>{route.page==='v3'||v3Chain==='mainnet'||live.source!=='off'?<WalletConnect browser={route.page==='v3'||v3Chain==='mainnet'||live.source==='electrum'} onTransactions={setTransactions} getRequiredNetwork={getRequiredNetwork} targetLabel={'id' in route ? 'Selected vault' : 'Application'}/>:<span>Offline preview</span>}</nav></header><main id="content" tabIndex={-1}>
    {route.page!=='v3'&&v3Chain!=='mainnet'&&<>{live.data?.displayError&&<p role="status">Pending listings withheld: {live.data.displayError}</p>}<div className="data-status"><span>{live.data?(stale?'Last-known indexed snapshot · not current':'Verified indexer data'):live.configured?(live.pending?'Connecting to indexer':(live.source==='electrum'?'Disconnected · Electrum unavailable':'Offline · API unavailable')):'Offline · no API configured'}</span><button type="button" className="refresh" onClick={live.refresh} disabled={live.pending||!live.configured}>{live.pending?'Refreshing…':'Refresh data'}</button></div>
    {live.source==='electrum'&&<><p className="provider-status" role="status" data-testid="electrum-status">Browser Electrum · chipnet · {live.providerStatus}</p><details className="advanced"><summary>Electrum trust assumptions</summary><p>Transaction hashes, inclusion proofs, header links and vault state are checked in your browser. The server selects the chain and supplies transaction history and UTXO data. Complete history and non-spending cannot be cryptographically proven through Electrum. This is not full node consensus validation. Saved data is historical until a new sync succeeds. Wallet-authorized creation and offers use explicit WizardConnect approval, followed by local transaction and current-input checks. Period processing validates covenants locally and checks two Electrum endpoints, while retaining these server-trust assumptions.</p></details></>}
    {live.source==='electrum'&&<section className="warning" aria-label="Experimental wallet features"><strong>EXPERIMENTAL — Create Vault and Make an Offer</strong><p>These wallet transaction flows have not yet passed a real-wallet end-to-end test. Use chipnet test funds only. Funding is irreversible and committed BCH has no creator refund path. Each wallet spend requires explicit approval.</p><p>Public listings are configured or imported locally; this is not globally complete discovery. Permissionless period processing remains independent.</p></section>}
    {stale&&<div className="warning" role="alert"><strong>{live.data?'Historical snapshot · not current':'Offline mode'}</strong><p>{stale}</p>{live.error&&<p>{live.error}</p>}</div>}
    {live.receivedAt&&<p className="snapshot-time">{stale?'Snapshot fetched':'Fetched'} {new Date(live.receivedAt).toISOString()} · Indexer synchronized {live.data?.health.updatedAt||'unknown'}</p>}
    {live.source==='electrum'&&<VaultImport/>}
    </>}{route.page==='v3'||v3Chain==='mainnet'?<Suspense fallback={<p>Loading vaults…</p>}><QueueArena/></Suspense>:route.page==='v2'||route.page==='v2vault'?<Suspense fallback={<p role="status">Loading v2 vaults…</p>}><GeneralizedAssets key={route.page==='v2vault'?route.id:'import'} genesis={route.page==='v2vault'?route.id:undefined}/></Suspense>:route.page==='home'?<><div className="hero"><div><p className="eyebrow">THE VAULT MARKETPLACE</p><h1>Stake Arena</h1><p>Explore vault terms. Compare offers. Choose your commitment.</p></div><div className="action"><a className="button" href="#/create">Create Vault</a><small>Experimental · wallet-authorized chipnet transactions</small></div></div><div className="list-heading"><h2>Vaults</h2><span>{live.data?`${live.data.vaults.length} indexed`:'Verified listings'}</span></div>{!live.data?unavailable:live.data.vaults.length?<VaultList data={live.data} stale={!!stale} now={live.now}/>:<State title="No vaults listed">The indexer has no admitted vaults. Listings follow the deployment display-confirmation requirement.</State>}<Suspense fallback={<p>Loading local v2 vault records…</p>}><GeneralizedVaults/></Suspense></>:route.page==='create'?<BrowserCreateForm/>:route.page==='missing'?<State title="Page not found"><a href="#/">Return to vaults</a></State>:!live.data?unavailable:!vault?(live.pending||stale||live.error?unavailable:<State title="Vault not found">This vault is not in the indexed response{stale?' (which is historical and may be incomplete)':''}. <a href="#/">Return to vaults</a></State>):route.page==='offer'?(live.source==='electrum'?<BrowserOfferForm key={vault.category} vault={vault} tip={live.data.tip} stale={!!stale} now={live.now}/>:<OfferForm key={vault.category} vault={vault} network={live.data.chain} tip={live.data.tip} stale={!!stale} now={live.now}/>):<VaultDetails vault={vault} data={live.data} stale={!!stale} now={live.now}/>}
    {live.source==='electrum'&&route.page==='vault'&&vault&&<SettlementStatus status={live.settlements[vault.category]} onProcess={()=>live.processPeriod(vault.category)} disabled={!!stale||vault.period>=vault.config.periods}/> }
    {live.source==='api'&&route.page!=='v3'&&<TransactionStatus/>}<footer>Open source: <a href="https://github.com/staking-arena-blaze2026/bch-staking-blaze2026">Code</a> · <a href="https://stakearena.bethechange.global/">Website</a>{v3Chain!=='mainnet'&&<> · {route.page==='v3'?(v3Chain==='regtest'?'REGTEST — V3 DEVELOPMENT':'CHIPNET — TEST FUNDS ONLY'):'CHIPNET — TEST FUNDS ONLY'}</>}</footer></main></div></WalletTransactionsContext.Provider>;
}
