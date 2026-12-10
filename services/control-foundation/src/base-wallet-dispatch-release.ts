import { createHash } from 'node:crypto';
import { verifyBaseActivationApprovalSet } from './base-activation-commitment.ts';
import { verifyActivatedBaseDeployment, type ActivatedBaseEvidenceInput } from './base-settlement-observer.ts';
import { baseWalletEntryPoint } from './chain-rpc.ts';
import { chainObject } from './chain-evidence.ts';
import { gasDigest } from './gas-policy.ts';
import { gates, maximumGateEvidenceBytes } from './release.ts';

const digest = /^[a-f0-9]{64}(?![\s\S])/;
const nonzeroOpening = /^0x(?!0{64}$)[a-f0-9]{64}(?![\s\S])/;

export function baseWalletDispatchScopeDigest(contractSetDigest:string,
 bundler:{sourceId:string;endpoint:string;pimlicoFeeTier?:string}){
 return gasDigest(['ORIO-BASE-WALLET-DISPATCH-SCOPE/v1','8453',baseWalletEntryPoint,contractSetDigest,
  bundler.sourceId,bundler.endpoint,bundler.pimlicoFeeTier??null]);
}

type SignedRelease = Omit<Parameters<typeof verifyBaseActivationApprovalSet>[0],'evaluatedAtMs'>;

/** Private runtime gate. Evidence and readers come from the release configuration.
 * Verifies prior approval at the canonical launch event and requires a finalized opening.
 * It has no write transport or database access. */
export async function verifyHostedBaseWalletDispatchRelease(input:{
 chain:ActivatedBaseEvidenceInput;
 release:SignedRelease;
 expectedBundlerScopeDigest:string;
 expectedOpeningEvidenceDigest:string;
 feeCoverageBytes:Buffer;
}){
 const {expectedBundlerScopeDigest,expectedOpeningEvidenceDigest,feeCoverageBytes}=input;
 const chain={...input.chain,activation:structuredClone(input.chain.activation),
  deployment:structuredClone(input.chain.deployment),runtimeManifest:Buffer.from(input.chain.runtimeManifest)};
 const deployment=structuredClone(input.release.deployment);
 if(deployment.chainId!=='8453'||deployment.mode!=='public-live'||deployment.contractSetDigest!==chain.contractSetDigest||
    !digest.test(expectedBundlerScopeDigest)||!nonzeroOpening.test(expectedOpeningEvidenceDigest)||
    chain.first.sourceId===chain.second.sourceId)throw Error('Invalid hosted wallet dispatch release scope');

 const raw=chainObject(input.release.gateEvidence);
 if(Object.keys(raw).length!==gates.length)throw Error('Expected exactly the five signed release evidence documents');
 const evidence=Object.fromEntries(gates.map(gate=>{
  const bytes=raw[gate];
  if(!Buffer.isBuffer(bytes)||!bytes.length||bytes.length>maximumGateEvidenceBytes)
   throw Error('Missing signed wallet dispatch release evidence');
  return [gate,Buffer.from(bytes)];
 }));
 const operations=chainObject(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(evidence.operations)));
 const policy=chainObject(operations.walletDispatch);
 if(operations.schemaVersion!==1||Object.keys(policy).length!==3||policy.bundlerScopeDigest!==expectedBundlerScopeDigest||
    !Array.isArray(policy.baseReaders)||policy.baseReaders.length!==2||
    policy.baseReaders[0]!==chain.first.sourceId||policy.baseReaders[1]!==chain.second.sourceId)
  throw Error('Bundler and Base readers differ from the signed operations scope');

 const signedFeePolicy=chainObject(policy.feePolicy);
 const {bundleOperationCount,relayer,attribution,policyDigest,coverageDigest}=signedFeePolicy;
 if(Object.keys(signedFeePolicy).length!==5||bundleOperationCount!==1||
    typeof relayer!=='string'||!/^0x(?!0{40}$)[a-f0-9]{40}(?![\s\S])/.test(relayer)||
    relayer===baseWalletEntryPoint||(attribution!=='SEPARATE'&&attribution!=='ENTRYPOINT_INCLUSIVE')||
    ![policyDigest,coverageDigest].every(value=>typeof value==='string'&&digest.test(value)&&value!=='0'.repeat(64))||
    !Buffer.isBuffer(feeCoverageBytes)||!feeCoverageBytes.length||feeCoverageBytes.length>maximumGateEvidenceBytes||
    createHash('sha256').update(feeCoverageBytes).digest('hex')!==coverageDigest)
  throw Error('Signed operations lack the exact dedicated bundle fee coverage');
 const feeRoute={bundleOperationCount,relayer,attribution,policyDigest,coverageDigest};
 const trustRegistryBytes=Buffer.from(input.release.trustRegistryBytes);
 const approvals=structuredClone(input.release.approvals);
 const expectedTrustDigest=input.release.expectedTrustDigest;
 const verified=await verifyActivatedBaseDeployment(chain);
 if(verified.openingEvidenceDigest!==expectedOpeningEvidenceDigest)
  throw Error('The approved issuance opening has not finalized on Base');
 const {approvalSetDigest}=verifyBaseActivationApprovalSet({deployment,approvals,gateEvidence:evidence,trustRegistryBytes,
  expectedTrustDigest,evaluatedAtMs:Number(verified.activation.eventTime)*1000});
 if(approvalSetDigest!==verified.approvalSetDigest)
  throw Error('Signed release approvals differ from the finalized controller commitment');
 return {status:'BASE_WALLET_DISPATCH_RELEASE_VERIFIED' as const,verified,bundlerScopeDigest:expectedBundlerScopeDigest,
  feeRoute,submitted:false as const};
}
