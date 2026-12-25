import type {Operation} from './wallet.js';

export const legacyAnchors=(op:Operation)=>{
 if(op.supersededBy&&op.stage==='conflict'&&op.reservationResolution==='conflict')return [];
 const refs=[...(op.queueCoin?[op.queueCoin]:[]),...(op.seed?[op.seed]:[])];
 // A proven ordinary wallet self-send has no covenant continuation to protect.
 // Unknown scripts/status and any non-wallet seed retain every linked anchor.
 if(op.raw&&op.reservationResolution==='confirmed'&&refs.every(u=>!u.token?.nft&&!!u.lockingBytecode&&/^76a914[a-f0-9]{40}88ac$/.test(u.lockingBytecode)))return [];
 return refs;
};
const cleanReview=(op:Operation)=>op.stage==='review'&&!op.raw&&!op.txid&&!op.signedEvidence&&
 !op.history?.length&&!op.submissionObserved&&!legacyAnchors(op).length&&
 ['action','wallet-preparation','wallet-recovery'].includes(op.step);

// Only a structured refusal from the matching wallet response qualifies.
const refusedInputs=(op:Operation)=>op.signing!=='signed'&&!!op.protectedInputs?.length;
export const unsignedReview=(op:Operation)=>cleanReview(op)&&(['unsigned','rejected'].includes(op.signing)||refusedInputs(op));
export const unknownSigning=(op:Operation)=>op.stage==='review'&&!op.raw&&
 ['requested','uncertain'].includes(op.signing);
export const canReleaseReservation=(op:Operation)=>unknownSigning(op)&&cleanReview(op)&&
 !refusedInputs(op)&&!op.reservationReleased&&op.reservationEvidence?.kind==='verified-unspent-inputs';

export function needsQueueRecovery(op:Operation){
 if(op.stage==='discarded')return false;
 if(unsignedReview(op)||op.reservationReleased&&cleanReview(op))return false;
 if(legacyAnchors(op).length||op.reservationResolution==='unresolved')return true;
 if(op.stage==='conflict')return op.reservationResolution!=='conflict';
 if(op.stage!=='confirmed')return true;
 if(op.step==='wallet-recovery')return !op.recoveryResolved;
 if(op.step==='wallet-preparation')return !op.preparationReleased&&!op.next;
 return op.step!=='action'&&op.reservationResolution!=='confirmed';
}
