import {createHash} from 'node:crypto';
import {id,Transaction} from 'ethers';
import {chainHash,chainObject,chainQuantity} from '../../services/control-foundation/src/chain-evidence.ts';
import {observeBaseFeeOracle} from '../../services/control-foundation/src/base-network-fees.ts';
import {gasDigest,gasUnits,validateGasQuote} from '../../services/control-foundation/src/gas-policy.ts';
import {verifyBaseRecoveryRelayConsent} from './base-wallet-recovery-relay.mjs';
import {readBaseWalletRecoveryEnrollment} from './base-wallet-recovery-status.mjs';

const word=n=>BigInt(n).toString(16).padStart(64,'0');
const digest=x=>typeof x==='string'&&/^[0-9a-f]{64}(?![\s\S])/.test(x)&&x!=='0'.repeat(64);
function seconds(now){
 const time=Date.parse(now);
 if(!Number.isFinite(time)||new Date(time).toISOString()!==now)throw Error('Invalid recovery signing draft clock');
 return Math.floor(time/1000);
}

/** Trusted server-side pre-signing draft. Load the reservation through a
 * protected backend, never from caller JSON. No nonce lock or writes here. */
export async function prepareBaseRecoverySigningDraft(input){
 const clock=input.clock??(()=>new Date().toISOString()),now=clock();
 const verified=await verifyBaseRecoveryRelayConsent({...input,now}),{intent,quote,authorization}=verified;
 const wallet=readBaseWalletRecoveryEnrollment(input.recovery);
 const peers=[input.first,input.second];
 const [sourceA,sourceB]=[input.recovery.first,input.recovery.second];
 if(peers.some(({state,balance,fees,nonce},i)=>[state,balance,fees,nonce].some(reader=>
   reader.sourceId!==[sourceA.sourceId,sourceB.sourceId][i])))throw Error('Recovery draft providers do not match the finalized consent sources');
 const op=quote.operations[0];
 const nonce=gasUnits(input.relayerNonce),priority=gasUnits(input.maxPriorityFeePerGasWei);
 if(nonce>BigInt(Number.MAX_SAFE_INTEGER)||priority>gasUnits(op.maxFeePerGasWei)||
  gasUnits(op.executionGasLimit)<21_000n||gasUnits(op.executionGasLimit)>100_000_000n)
  throw Error('Invalid bounded native recovery transaction envelope');
 const tx=Transaction.from({type:2,chainId:8453,nonce:Number(nonce),to:intent.target,value:0,data:intent.data,accessList:[],
  gasLimit:op.executionGasLimit,maxFeePerGas:op.maxFeePerGasWei,maxPriorityFeePerGas:priority});
 const maximumSize=String((tx.unsignedSerialized.length-2)/2+80);
 const estimate=await observeBaseFeeOracle(input.first.fees,input.second.fees,maximumSize,op.executionGasLimit,()=>seconds(clock()));
 if(BigInt(estimate.baseFeeWei)+priority>gasUnits(op.maxFeePerGasWei)||
  BigInt(estimate.l1FeeWei)>gasUnits(op.l1DataFeeCapWei)||BigInt(estimate.operatorFeeWei)>gasUnits(op.otherNetworkFeeCapWei))
  throw Error('Observed recovery relay prices exceed the accepted quote');
 const pin={blockHash:estimate.blockHash,requireCanonical:true};
 const snapshots=await Promise.allSettled(peers.map(async ({state,balance,nonce:nonceReader})=>{
  const call=(name,words=1)=>state.request('eth_call',[{to:intent.account,data:id(name).slice(0,10)},pin]).then(reply=>{
   if(typeof reply!=='string'||!new RegExp('^0x[0-9a-f]{'+64*words+'}(?![\\s\\S])').test(reply))
    throw Error('Malformed recent recovery state');
   return reply;
  });
  const owner=await call('owner()'),revision=await call('ownerRevision()'),recoveryNonce=await call('recoveryNonce()'),
   guard=await call('RECOVERY_RELAY_GUARD_VERSION()'),pending=await call('pendingRecovery()',3);
  if(owner!=='0x'+word(intent.previousOwner)||revision!=='0x'+word(intent.ownerRevision)||recoveryNonce!=='0x'+word(intent.recoveryNonce)||
   guard!=='0x'+word(1n)||pending!=='0x'+word(intent.payer)+word(intent.readyAt)+word(intent.proposal)||
   BigInt(estimate.blockTimestamp)<BigInt(intent.readyAt)||BigInt(estimate.blockTimestamp)>=BigInt(intent.validUntil))
   throw Error('Pending recovery changed at the recent Base checkpoint');
  const code=await state.request('eth_getCode',[intent.account,pin]);
  if(typeof code!=='string'||code.length>49154||!/^0x(?:[0-9a-f]{2})+(?![\s\S])/.test(code)||
   createHash('sha256').update(Buffer.from(code.slice(2),'hex')).digest('hex')!==wallet.walletRuntimeSha256)
   throw Error('Wallet runtime changed since recovery consent');
  if(await state.request('eth_getCode',[intent.relayer,pin])!=='0x'||await state.request('eth_getCode',[intent.payer,pin])!=='0x')
   throw Error('Recovery preparation requires non-delegated EOA relayer and replacement payer');
  const [funding,pendingNonce]=await Promise.all([
   balance.request('eth_getBalance',[intent.relayer,pin]).then(chainQuantity),
   nonceReader.request('eth_getTransactionCount',[intent.relayer,'pending']).then(chainQuantity),
  ]);
  if(funding<gasUnits(quote.maximumNetworkWei)||pendingNonce!==nonce)
   throw Error('Relayer balance or pending nonce differs from the accepted recovery quote');
  const recent=chainObject(await state.request('eth_getBlockByNumber',['0x'+BigInt(estimate.blockNumber).toString(16),false]));
  if(chainHash(recent.hash)!==estimate.blockHash||chainQuantity(recent.number)!==BigInt(estimate.blockNumber))
   throw Error('Recent recovery checkpoint changed during observation');
  return String(funding);
 }));
 const [a,b]=snapshots.map(result=>{if(result.status==='rejected')throw result.reason;return result.value;});
 if(a!==b)throw Error('Recovery relayer balance observations disagree');
 const held=await input.loadHeldReservation(intent.transactionId),receipt=held?.reserveReceipt;
 if(!held||gasDigest(held.quote)!==gasDigest(quote)||held.authorizationDigest!==authorization.authorizationDigest||
  typeof receipt?.sequence!=='string'||!/^[1-9][0-9]{0,19}(?![\s\S])/.test(receipt.sequence)||
  !digest(receipt.requestHash)||!digest(receipt.eventHash))throw Error('Exact committed recovery gas reservation is missing');
 const lastNonces=await Promise.all(peers.map(peer=>peer.nonce.request('eth_getTransactionCount',[intent.relayer,'pending']).then(chainQuantity)));
 const finished=clock();
 validateGasQuote(quote,finished);
 if(Date.parse(finished)<Date.parse(now)||seconds(finished)-Number(estimate.blockTimestamp)>60||
  BigInt(seconds(finished))>=BigInt(intent.validUntil)||lastNonces.some(n=>n!==nonce))
  throw Error('Recovery nonce, pricing or authorization changed before draft completion');
 const body={intent,quoteDigest:quote.digest,authorizationDigest:authorization.authorizationDigest,reserveReceipt:receipt,
  checkpoint:{blockNumber:estimate.blockNumber,blockHash:estimate.blockHash,timestamp:estimate.blockTimestamp},
  relayerNonce:String(nonce),unsignedType2:tx.unsignedSerialized,signingDigest:tx.unsignedHash,
  maximumNetworkWei:quote.maximumNetworkWei};
 return {status:'UNSIGNED_BASE_NATIVE_RECOVERY_RELAY_DRAFT',...body,preparationDigest:gasDigest(['ORIO-BASE-RECOVERY-DRAFT/v1',body]),
  liveFeeEvidenceIsFinalized:false,nonceLocked:false,persistedForSigning:false,signed:false,submitted:false,financialExecutionEnabled:false};
}
