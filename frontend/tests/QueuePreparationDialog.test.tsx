import {render,screen,fireEvent} from '@testing-library/react';
import {it,expect,vi} from 'vitest';
import {QueuePreparationDialog,confirmPreparation} from '../src/QueuePreparationDialog';
for(const count of [2,3])it('explains '+count+' approvals with exact costs and explicit continue/cancel',()=>{
 HTMLDialogElement.prototype.showModal=vi.fn(function(this:HTMLDialogElement){this.setAttribute('open','');});
 const respond=vi.fn(),quote={transactions:count,approvals:count,preparationFees:Array(count-1).fill('219'),creationFee:'504',totalFee:String(504+219*(count-1)),walletDebit:'42500',reserve:'40000',rewardCategory:'0'.repeat(64)};
 render(<QueuePreparationDialog request={{quote,respond}}/>);
 expect(screen.getByRole('heading',{name:count===2?'Additional wallet approval needed':'Additional wallet approvals needed'})).toBeVisible();
 const steps=screen.getAllByRole('listitem');
 expect(steps).toHaveLength(count);
 expect(steps[0]).toHaveTextContent(`Transaction 1 of ${count} · Prepare vault funds (${count===3?'first ':''}self-send) · Estimated fee 219 sats`);
 if(count===3)expect(steps[1]).toHaveTextContent('Transaction 2 of 3 · Prepare vault funds (second self-send)');
 expect(steps[count-1]).toHaveTextContent(`Transaction ${count} of ${count} · Create vault and fund rewards · Estimated fee 504 sats`);
 expect(screen.getByText(count+' wallet approvals instead of 1')).toBeVisible();expect(screen.getByText((219*(count-1))+' satoshis')).toBeVisible();expect(screen.getByText(quote.totalFee+' satoshis')).toBeVisible();
 expect(screen.getByText(/self-send amount is not a fee/)).toBeVisible();expect(respond).not.toHaveBeenCalled();
 fireEvent.click(screen.getByRole('button',{name:'Continue with '+count+' approvals'}));expect(respond).toHaveBeenCalledWith(true);
 fireEvent.click(screen.getByRole('button',{name:'Cancel'}));expect(respond).toHaveBeenCalledWith(false);
});
it('aborts a pending confirmation when the wallet/network authorization changes',async()=>{
 const control=new AbortController(),close=vi.fn();window.addEventListener('arena-preparation-close',close);
 const waiting=confirmPreparation({} as any,control.signal);control.abort();expect(await waiting).toBe(false);expect(close).toHaveBeenCalledOnce();window.removeEventListener('arena-preparation-close',close);
});
it('clearly separates legacy resolution from the new vault and discloses its fee',()=>{
 const respond=vi.fn();render(<QueuePreparationDialog request={{respond,quote:{transactions:1,approvals:1,preparationFees:[],creationFee:'0',totalFee:'185',walletDebit:'185',reserve:'0',rewardCategory:'0'.repeat(64),recovery:{operationId:'old-request',transactionId:'aa'.repeat(32),reservedBch:'866201',returnedBch:'864816'}}}}/>);
 expect(screen.getByRole('heading',{name:'Resolve old signed request'})).toBeVisible();expect(screen.getByText(/retry the transaction you were preparing/)).toBeVisible();expect(screen.getByText('185 satoshis')).toBeVisible();expect(screen.getByText('864816 satoshis')).toBeVisible();expect(screen.getByText(/Once this self-send confirms/)).toBeVisible();
 expect(respond).not.toHaveBeenCalled();fireEvent.click(screen.getByRole('button',{name:'Resolve with 1 wallet approval'}));expect(respond).toHaveBeenCalledWith(true);
});
it('shows previous and updated claim costs including a net credit',()=>{
 const respond=vi.fn();
 render(<QueuePreparationDialog request={{respond,quote:{action:'claim',previous:{fee:'350',walletDebit:'-950'},updated:{fee:'400',walletDebit:'-900'}}}}/>);
 expect(screen.getByRole('heading',{name:'Review updated claim costs'})).toBeVisible();
 expect(screen.getByRole('row',{name:'Network fee 350 sats 400 sats'})).toBeVisible();
 expect(screen.getByRole('row',{name:'Net wallet BCH, including fee 950 sats received 900 sats received'})).toBeVisible();
 fireEvent.click(screen.getByRole('button',{name:'Continue with updated claim'}));expect(respond).toHaveBeenCalledWith(true);
});
