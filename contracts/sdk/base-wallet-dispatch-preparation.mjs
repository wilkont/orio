import { gasDigest } from '../../services/control-foundation/src/gas-policy.ts';
import { baseWalletEntryPoint } from '../../services/control-foundation/src/chain-rpc.ts';
import { verifySignedBaseWalletOperation } from './base-wallet-signed-operation.mjs';
import { baseBundlerWalletFields,verifyBaseWalletBundlerEstimate } from './base-wallet-bundler-estimate.mjs';

const sha=/^[a-f0-9]{64}(?![\s\S])/;

/** Prepare only the digests of the exact dispatch request and target.
 * The caller supplies its independently verified deployment and retained binding. */
export async function prepareHostedBaseWalletDispatch(input,bindingInput,archiveInput,bundlerInput,expectedScopeDigest,transports={}){
 const clock=input.clock??Date.now;
 const request={...structuredClone({...input,clock:undefined}),clock};
 const binding=structuredClone(bindingInput),archive=structuredClone(archiveInput),bundler=structuredClone(bundlerInput);
 const {contractSetDigest}=request.quoteInput.verified.runtime;
 const bundlerScopeDigest=gasDigest(['ORIO-BASE-WALLET-DISPATCH-SCOPE/v1','8453',baseWalletEntryPoint,
  contractSetDigest,bundler.sourceId,bundler.endpoint,bundler.pimlicoFeeTier??null]);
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
 const signedRequestDigest=gasDigest(['ORIO-BASE-WALLET-DISPATCH-WIRE/v1','eth_sendUserOperation',
  {...baseBundlerWalletFields(request.operation),signature:request.operation.signature},baseWalletEntryPoint]);
 const quote=request.reservation.quote;
 return {status:'HOSTED_BASE_WALLET_DISPATCH_CLAIM_PREPARED',claim:{transactionId:quote.transactionId,
  operationId:quote.operations[0].operationId,admissionDigest:binding.admissionDigest,reportSha256:archive.sha256,
  archiveVersion:archive.versionId,executionRef,signedEnvelopeDigest:proof.signedEnvelopeDigest,signedRequestDigest,
  bundlerScopeDigest,expiresAtMs:String(expiresAt)},submitted:false,broadcastAuthorized:false,financialExecutionEnabled:false};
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
  const {rows:[identity]}=await client.query(`SELECT current_database() AS db,session_user AS login,current_user AS effective,
    coalesce((SELECT ssl FROM pg_catalog.pg_stat_ssl WHERE pid=pg_backend_pid()),false) AS tls,
    NOT pg_is_in_recovery() AS primary`);
  if(identity?.db!=='orio_base_ledger'||identity.tls!==true||identity.primary!==true||
     identity.login!=='orio_base_wallet_dispatch_worker'||identity.effective!==identity.login)
   throw Error('Unexpected private hosted wallet dispatch session');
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
