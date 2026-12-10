import { createHash } from 'node:crypto';
import { readDispatchProof,readHostedBaseWalletDispatchAttempt,observeHostedBaseWalletDispatch }
 from './base-wallet-dispatch-recovery.mjs';
import { HttpsBaseLedgerWriterReader } from '../../services/control-foundation/src/chain-rpc.ts';
import { previewFinalizedBaseGas } from '../../services/control-foundation/src/base-gas-reconciliation.ts';
import { baseWalletDispatchScopeDigest,verifyHostedBaseWalletDispatchRelease }
 from '../../services/control-foundation/src/base-wallet-dispatch-release.ts';

const noPosting={chargeAuthorized:false,ledgerPosted:false,retryAuthorized:false};
const executionRefPattern=/^eip155:8453:userop:[a-f0-9]{64}(?![\s\S])/;
const milliseconds=/^[1-9][0-9]{0,18}(?![\s\S])/;

/** Pricing preview for the exact verified attempt and finalized event.
 * Runtime callers obtain both observations from the database and chain, not the wallet. */
export async function projectRecoveredWalletGas(first,second,{
 quote,attempt,observation,operationId,feeRoute,feeBasisDigest,walletActionDigest,
}){
 const {receipt}=observation;
 if(attempt.status!=='WALLET_DISPATCH_ATTEMPT_RECORDED'||attempt.retryAuthorized!==false||
    observation.status!=='FINALIZED_WALLET_DISPATCH_OBSERVED'||observation.retryAuthorized!==false||
    !executionRefPattern.test(attempt.executionRef)||attempt.executionRef!==observation.executionRef||
    observation.executionRef!==receipt?.executionRef||!milliseconds.test(attempt.claimedAtMs)||
    !milliseconds.test(attempt.expiresAtMs)||BigInt(attempt.claimedAtMs)>=BigInt(attempt.expiresAtMs)||
    feeRoute.bundleOperationCount!==1)
  throw Error('Gas projection requires one recorded dispatch and its exact finalized event');
 const projection=await previewFinalizedBaseGas(first,second,{quote,operation:receipt,operationId,
  relayerAddress:feeRoute.relayer,attribution:feeRoute.attribution,feeBasisDigest,walletActionDigest});
 const observedMs=BigInt(projection.outer.blockTimestamp)*1000n;
 const claimSecondMs=BigInt(attempt.claimedAtMs)/1000n*1000n;
 if(projection.eventRef!==receipt.eventRef||projection.finalizedBlockHash!==receipt.blockHash||
    projection.cost.executionWei!==receipt.entryPointDebitWei||
    projection.cost.outcome!==(receipt.success?'SUCCESS':'REVERT')||
    observedMs<claimSecondMs||observedMs>=BigInt(attempt.expiresAtMs))
  throw Error('Final gas evidence changed or fell outside the recorded dispatch deadline');
 return {...projection,executionRef:attempt.executionRef,...noPosting};
}

/** Hosted recovery route. The caller loads a retained proof and the original reservation from
 * private storage. This function performs only authenticated database and Base reads. */
export async function previewRecoveredHostedWalletGas(input,{connect,fetchImplementation}={}){
 if(typeof connect!=='function')throw Error('A private dispatch database connection is required for recovery');
 const {recovery,authority}=input;
 const bound={...recovery,proofBytes:Buffer.from(recovery.proofBytes),binding:structuredClone(recovery.binding),
  first:structuredClone(recovery.first),second:structuredClone(recovery.second)};
 const {quote,authorizationDigest,feeBasisDigest,walletActionDigest}=structuredClone(input.reservation);
 const {facts,contractSetDigest,executionRef}=readDispatchProof(bound);
 const bundlerScopeDigest=baseWalletDispatchScopeDigest(contractSetDigest,structuredClone(input.bundler));
 const operationId=quote.operations[0]?.operationId;
 if(quote.digest!==facts.quoteDigest||quote.transactionId!==facts.transactionId||
    operationId!==facts.operationId||quote.operations[0]?.callDigest!==facts.callDigest||
    authorizationDigest!==facts.authorizationDigest||quote.ownerRef!==facts.sender)
  throw Error('Recovered gas projection differs from the original committed reservation');

 const {feeRoute,verified}=await verifyHostedBaseWalletDispatchRelease({...authority,expectedBundlerScopeDigest:bundlerScopeDigest});
 if(verified.runtime.contractSetDigest!==contractSetDigest||
    verified.runtime.sources[0]!==bound.first.sourceId||verified.runtime.sources[1]!==bound.second.sourceId)
  throw Error('Wallet gas recovery readers differ from the signed release');
 const attempt=await readHostedBaseWalletDispatchAttempt({...bound,expectedContractSetDigest:contractSetDigest},connect,{readOnlyLogin:true});
 if(attempt.status==='WALLET_DISPATCH_ATTEMPT_NOT_RECORDED')
  return {status:'WALLET_GAS_PROJECTION_WAITING_FOR_DISPATCH_EVIDENCE',executionRef,...noPosting};
 if(attempt.bundlerScopeDigest!==bundlerScopeDigest)
  throw Error('Recorded dispatch differs from the signed bundler scope');
 const observation=await observeHostedBaseWalletDispatch(bound,{fetch:fetchImplementation});
 if(observation.status==='WALLET_DISPATCH_UNRESOLVED')
  return {status:'WALLET_GAS_PROJECTION_WAITING_FOR_FINALITY',executionRef,...noPosting};

 const [first,second]=[bound.first,bound.second].map(config=>new HttpsBaseLedgerWriterReader(config,fetchImplementation));
 const result=await projectRecoveredWalletGas(first,second,{quote,attempt,observation,operationId,feeRoute,feeBasisDigest,walletActionDigest});
 if(result.attribution!=='ENTRYPOINT_INCLUSIVE'||result.cost.outcome!=='SUCCESS'||result.projection.status!=='PROJECTED')
  return result;

 const runtimePin={blockHash:result.finalizedBlockHash,requireCanonical:true};
 for(const [role,address] of [['entry-point',observation.receipt.entryPointAddress],['paymaster',observation.receipt.paymasterAddress]]){
  const contract=verified.runtime.contracts.find(row=>row.role===role);
  if(contract?.address!==address)throw Error('Wallet gas receipt is outside the signed contract set');
  await Promise.all([first,second].map(async reader=>{
   const code=await reader.request('eth_getCode',[address,runtimePin]);
   if(typeof code!=='string'||!/^0x(?:[a-f0-9]{2}){1,24576}(?![\s\S])/.test(code)||
      createHash('sha256').update(Buffer.from(code.slice(2),'hex')).digest('hex')!==contract.runtimeSha256)
    throw Error('Wallet gas receipt runtime differs at the finalized block');
  }));
 }
 return {...result,closureEvidence:{
  command:{
   transactionId:facts.transactionId,quoteDigest:facts.quoteDigest,signedEnvelopeDigest:facts.signedEnvelopeDigest,
   admissionDigest:attempt.admissionDigest,reportSha256:bound.binding.reportSha256,archiveVersion:bound.binding.archiveVersion,
   signedRequestDigest:attempt.signedRequestDigest,bundlerScopeDigest:attempt.bundlerScopeDigest,contractSetDigest,
   firstProvider:first.sourceId,secondProvider:second.sourceId,nativeTransactionHash:observation.receipt.transactionHash,
   eventRef:result.eventRef,finalizedBlockHash:result.finalizedBlockHash,releaseApprovalSetDigest:verified.approvalSetDigest,
   observedBlockTimestamp:result.outer.blockTimestamp,policyDigest:feeRoute.policyDigest,cost:result.cost,
  },
 }};
}
