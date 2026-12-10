import { baseWalletDispatchScopeDigest,verifyHostedBaseWalletDispatchRelease } from '../../services/control-foundation/src/base-wallet-dispatch-release.ts';
import { dispatchIdentityQuery,verifyDispatchIdentity } from '../../services/control-foundation/src/base-wallet-dispatch-access.ts';
import { gasDigest } from '../../services/control-foundation/src/gas-policy.ts';
import { baseWalletEntryPoint } from '../../services/control-foundation/src/chain-rpc.ts';
import { verifySignedBaseWalletOperation } from './base-wallet-signed-operation.mjs';
import { baseBundlerWalletFields,verifyBaseWalletBundlerEstimate } from './base-wallet-bundler-estimate.mjs';

const sha=/^[a-f0-9]{64}(?![\s\S])/;
export function baseWalletDispatchWire(operation){
 const method='eth_sendUserOperation';
 const params=[{...baseBundlerWalletFields(operation),signature:operation.signature},baseWalletEntryPoint];
 return {body:{jsonrpc:'2.0',id:1,method,params},
  digest:gasDigest(['ORIO-BASE-WALLET-DISPATCH-WIRE/v1',method,...params])};
}
/** Prepare only the digests of the exact dispatch request and target.
 * The caller supplies its independently verified deployment and retained binding. */
export async function prepareHostedBaseWalletDispatch(input,bindingInput,archiveInput,bundlerInput,expectedScopeDigest,transports={}){
 const clock=input.clock??Date.now;
 const request={...structuredClone({...input,clock:undefined}),clock};
 const binding=structuredClone(bindingInput),archive=structuredClone(archiveInput),bundler=structuredClone(bundlerInput);
 const {contractSetDigest}=request.quoteInput.verified.runtime;
 const bundlerScopeDigest=baseWalletDispatchScopeDigest(contractSetDigest,bundler);
 if(!sha.test(expectedScopeDigest)||bundlerScopeDigest!==expectedScopeDigest||
    binding.status!=='HOSTED_BASE_WALLET_BINDING_RECORDED'||binding.reportSha256!==archive.sha256||
    binding.archiveVersion!==archive.versionId||binding.broadcastAuthorized!==false||binding.financialExecutionEnabled!==false)
  throw Error('Wallet dispatch differs from the approved bundler or retained binding');
 const proof=verifySignedBaseWalletOperation(request,clock);
 const executionRef='eip155:8453:userop:'+proof.userOperationHash.slice(2);
 if(binding.executionRef!==executionRef)throw Error('Wallet dispatch differs from the bound UserOperation');
 await verifyBaseWalletBundlerEstimate(request,bundler,transports);
 const now=clock(),expiresAt=Math.min(Date.parse(request.reservation.quote.expiresAt),Number(proof.validUntil)*1000);
 if(!Number.isSafeInteger(now)||!Number.isSafeInteger(expiresAt)||expiresAt<=now)
  throw Error('Wallet dispatch preparation expired');
 const {digest:signedRequestDigest}=baseWalletDispatchWire(request.operation);
 const quote=request.reservation.quote;
 return {status:'HOSTED_BASE_WALLET_DISPATCH_CLAIM_PREPARED',claim:{transactionId:quote.transactionId,
  operationId:quote.operations[0].operationId,admissionDigest:binding.admissionDigest,reportSha256:archive.sha256,
  archiveVersion:archive.versionId,executionRef,signedEnvelopeDigest:proof.signedEnvelopeDigest,signedRequestDigest,
  bundlerScopeDigest,expiresAtMs:String(expiresAt)},submitted:false,broadcastAuthorized:false,financialExecutionEnabled:false};
}

/** Qualify the hosted attempt against the signed release before the bundler estimate.
 * The quote retains its own observed checkpoint, which the signature already binds. */
export async function prepareAuthorizedHostedBaseWalletDispatch(input,binding,archive,bundler,authority,transports={}){
 const clock=input.clock??Date.now;
 const request={...structuredClone({...input,clock:undefined}),clock};
 const target=structuredClone(bundler);
 const retainedBinding=structuredClone(binding),retainedArchive=structuredClone(archive);
 const {configuration,runtime,approvalSetDigest,openingEvidenceDigest}=request.quoteInput.verified;
 const bundlerScopeDigest=baseWalletDispatchScopeDigest(runtime.contractSetDigest,target);
 const {verified,feeRoute}=await verifyHostedBaseWalletDispatchRelease({...authority,expectedBundlerScopeDigest:bundlerScopeDigest});
 if(runtime.contractSetDigest!==verified.runtime.contractSetDigest||approvalSetDigest!==verified.approvalSetDigest||
    openingEvidenceDigest!==verified.openingEvidenceDigest||gasDigest(configuration)!==gasDigest(verified.configuration)||
    gasDigest(runtime.contracts)!==gasDigest(verified.runtime.contracts)||gasDigest(runtime.sources)!==gasDigest(verified.runtime.sources))
  throw Error('Wallet quote differs from the currently verified release');
 const quotedFeePolicy=request.quoteInput.estimate.feePolicy;
 if(quotedFeePolicy?.bundleOperationCount!==feeRoute.bundleOperationCount||
    quotedFeePolicy?.attribution?.mode!==feeRoute.attribution||quotedFeePolicy?.policyDigest!==feeRoute.policyDigest||
    quotedFeePolicy?.coverageDigest!==feeRoute.coverageDigest||request.quoteInput.companyRelayer!==undefined||
    configuration.controller===feeRoute.relayer||
    runtime.contracts.some(contract=>contract.address===feeRoute.relayer)||request.operation.sender===feeRoute.relayer)
  throw Error('Wallet quote differs from the signed dedicated bundler fee route');
 const prepared=await prepareHostedBaseWalletDispatch(request,retainedBinding,retainedArchive,target,bundlerScopeDigest,transports);
 return {...prepared,feeRoute};
}

/** Spend the local dispatch attempt before transport. An uncertain commit needs reconciliation. */
export async function consumeHostedBaseWalletDispatchAttempt(prepared,connect){
 const {status,claim,submitted,broadcastAuthorized,financialExecutionEnabled}=structuredClone(prepared);
 if(status!=='HOSTED_BASE_WALLET_DISPATCH_CLAIM_PREPARED'||!claim||
    [submitted,broadcastAuthorized,financialExecutionEnabled].some(value=>value!==false))
  throw Error('Expected a prepared hosted wallet dispatch claim');
 const client=await connect();
 try{
  await client.query('BEGIN');
  const {rows:[identity]}=await client.query(dispatchIdentityQuery);
  verifyDispatchIdentity(identity);
  const {rows}=await client.query('SELECT orio_gas.claim_hosted_base_wallet_dispatch($1::jsonb) AS receipt',[JSON.stringify(claim)]);
  const {executionRef,signedRequestDigest,bundlerScopeDigest,expiresAtMs}=claim;
  const expected={status:'HOSTED_BASE_WALLET_DISPATCH_ATTEMPT_CONSUMED',executionRef,signedRequestDigest,
   bundlerScopeDigest,expiresAtMs,submitted:false,financialExecutionEnabled:false};
  if(rows.length!==1||gasDigest(rows[0]?.receipt)!==gasDigest(expected))throw Error('Wallet dispatch claim receipt differs from the request');
  try{
   if((await client.query('COMMIT')).command!=='COMMIT')throw Error('Missing commit acknowledgement');
  }catch(error){throw Error('Hosted wallet dispatch commit must be reconciled',{cause:error});}
  return {receipt:expected,broadcastAuthorized:false};
 }catch(error){
  try{await client.query('ROLLBACK');}catch{/* The caller must reconcile an uncertain commit. */}
  throw error;
 }finally{client.release();}
}
