import type {Operation} from './wallet.js';

export const legacyAnchors=(op:Operation)=>{
 if(op.supersededBy&&op.stage==='conflict'&&op.reservationResolution==='conflict')return [];
 const refs=[...(op.queueCoin?[op.queueCoin]:[]),...(op.seed?[op.seed]:[])];
 // A proven ordinary wallet self-send has no covenant continuation to protect.
 // Unknown scripts/status and any non-wallet seed retain every linked anchor.
 if(op.raw&&op.reservationResolution==='confirmed'&&refs.every(u=>!u.token?.nft&&!!u.lockingBytecode&&/^76a914[a-f0-9]{40}88ac$/.test(u.lockingBytecode)))return [];
 return refs;
};
export function needsQueueRecovery(op:Operation){
 if(op.stage==='discarded')return false;
 if(legacyAnchors(op).length||op.reservationResolution==='unresolved')return true;
 if(op.stage==='conflict')return op.reservationResolution!=='conflict';
 if(op.stage!=='confirmed')return true;
 if(op.step==='wallet-recovery')return !op.recoveryResolved;
 if(op.step==='wallet-preparation')return !op.preparationReleased&&!op.next;
 return op.step!=='action'&&op.reservationResolution!=='confirmed';
}
