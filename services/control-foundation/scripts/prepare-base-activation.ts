import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { open, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { collectBaseActivationApprovals,prepareBaseActivation,prepareBaseActivationApprovalRequests } from '../src/base-launch-preflight.ts';
import type { BaseTimelockDraftRequest } from '../src/base-launch-preflight.ts';
import { HttpsBaseLaunchReader,HttpsBaseSettlementReader,parseRpcHeaders } from '../src/chain-rpc.ts';
import { verifyBaseLedgerAdmission } from '../src/base-ledger-admission.ts';
import { verifyBaseActivationApprovalSet } from '../src/base-activation-commitment.ts';
import { prepareBaseIssuanceOpeningRequest,readBaseIssuanceReconciliation } from '../src/base-issuance-authorization.ts';
import { gates, maximumGateEvidenceBytes } from '../src/release.ts';
import { maximumRuntimeManifestBytes } from '../src/runtime-contract-evidence.ts';
import { baseLegalFiles } from '../src/base-launch-legal.ts';
import type { BaseLaunchLegalDocuments } from '../src/base-launch-legal.ts';
import {baseProviderFilesForOperations} from '../src/base-launch-providers.ts';
import type {BaseProviderDocuments} from '../src/base-launch-providers.ts';
import {baseRecoveryFiles,type BaseRecoveryDocuments} from '../src/base-launch-recovery.ts';

const [bundle,trustDigest,output,stage,argument,expiry,openingExtra,openingDeadline]=process.argv.slice(2);
const hash=/^[a-f0-9]{64}(?![\s\S])/;
const validPin=(pin:string|undefined):pin is string=>typeof pin==='string'&&hash.test(pin);
const signingRequest=stage==='--prepare-approvals'&&process.argv.length===8&&argument&&expiry&&/^[1-9][0-9]{0,15}$/.test(expiry)?
  {signerId:argument,expiresAt:Number(expiry)}:undefined;
const collect=stage==='--collect-approvals'&&process.argv.length===6;
const openingRequest=stage==='--prepare-opening-approval'&&process.argv.length===10&&validPin(argument)&&validPin(expiry)&&
 openingExtra&&openingDeadline&&/^[1-9][0-9]{0,15}(?![\s\S])/.test(openingDeadline)?
 {writerTrustDigest:argument,reconciliationDigest:expiry,signerId:openingExtra,expiresAt:Number(openingDeadline)}:undefined;
const openingTimelock:BaseTimelockDraftRequest|undefined=validPin(argument)&&validPin(expiry)?
 (stage==='--opening-schedule'&&process.argv.length===8?{stage:'schedule'}:
  stage==='--opening-execute'&&process.argv.length===9&&openingExtra?{stage:'execute',expectedOperationId:openingExtra}:undefined):undefined;
const timelock:BaseTimelockDraftRequest|undefined=openingTimelock??(stage==='--schedule'&&process.argv.length===6?{stage:'schedule'}:
  stage==='--execute'&&process.argv.length===7&&argument?{stage:'execute',expectedOperationId:argument}:undefined);
if ((process.argv.length!==5&&!timelock&&!signingRequest&&!collect&&!openingRequest)||!bundle||!validPin(trustDigest)||!output?.endsWith('.json')) {
  console.error('Usage: node scripts/prepare-base-activation.ts private-release-bundle expected-trust-sha256 new-output.json [--schedule | --execute reviewed-operation-id | --prepare-approvals signer-id expires-at-epoch-ms | --collect-approvals]');
  console.error('Issuance opening: --prepare-opening-approval writer-trust-sha256 reconciliation-sha256 signer-id expires-at-epoch-ms | --opening-schedule writer-trust-sha256 fresh-reconciliation-sha256 | --opening-execute writer-trust-sha256 fresh-reconciliation-sha256 reviewed-operation-id');
  process.exitCode=2;
} else {
  try {
    const load=async(name:string,max=maximumGateEvidenceBytes)=>{
      const fd=await open(join(bundle,name),constants.O_RDONLY|(constants.O_NONBLOCK??0));
      try {
        const stat=await fd.stat();
        if (!stat.isFile()||stat.size<=0||stat.size>max) throw Error('Invalid release bundle file');
        const data=Buffer.alloc(stat.size+1);
        let offset=0;
        while (offset<data.length) {
          const {bytesRead}=await fd.read(data,offset,data.length-offset,offset);
          if (!bytesRead) break;
          offset+=bytesRead;
        }
        if (offset!==stat.size) throw Error('Release bundle file changed during read');
        return data.subarray(0,offset);
      } finally {await fd.close();}
    };
    const parse=async(name:string)=>JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(await load(name)));
    const config=(slot:'FIRST'|'SECOND')=>{
      const endpoint=process.env[`ORIO_RUNTIME_RPC_${slot}`];
      if (!endpoint) throw Error('Missing runtime provider');
      const sourceId=new URL(endpoint).hostname;
      const headers=parseRpcHeaders(process.env[`ORIO_RUNTIME_RPC_${slot}_HEADERS`]);
      return headers?{sourceId,endpoint,headers}:{sourceId,endpoint};
    };
    const reader=(slot:'FIRST'|'SECOND')=>new HttpsBaseLaunchReader(config(slot));
    const operationBytes=await load('operations.manifest');
    const providerFiles=baseProviderFilesForOperations(operationBytes);
    const [deployment,approvals,trustRegistryBytes,runtimeManifest,entries,documents,providerDocuments,recoveryDocuments]=await Promise.all([
      parse('deployment.json'),signingRequest||collect?undefined:parse('approvals.json'),load('trust-registry.json'),
      load('runtime-contracts.json',maximumRuntimeManifestBytes),
      Promise.all(gates.map(async gate=>[gate,gate==='operations'?operationBytes:await load(`${gate}.manifest`)] as const)),
      Promise.all(Object.entries(baseLegalFiles).map(async ([role,name])=>[role,await load(name)] as const)),
      Promise.all(Object.entries(providerFiles).map(async ([role,name])=>[role,await load(name)] as const)),
      Promise.all(Object.entries(baseRecoveryFiles).map(async ([role,name])=>[role,await load(name,8192)] as const)),
    ]);
    const input={deployment,trustRegistryBytes,expectedTrustDigest:trustDigest,
      runtimeManifest,gateEvidence:Object.fromEntries(entries),legalDocuments:Object.fromEntries(documents) as BaseLaunchLegalDocuments,
      providerDocuments:Object.fromEntries(providerDocuments) as BaseProviderDocuments,
      recoveryDocuments:Object.fromEntries(recoveryDocuments) as BaseRecoveryDocuments};
    if(collect){
      const [unsignedRequests,detachedSignatures]=await Promise.all([parse('release-approval-requests.json'),parse('approval-signatures.json')]);
      const collected=collectBaseActivationApprovals({...input,unsignedRequests,detachedSignatures});
      await writeFile(output,JSON.stringify(collected,null,2)+'\n',{flag:'wx',mode:0o600});
      console.log('Wrote five verified detached approvals for activation preflight.');
    }else if(openingRequest||openingTimelock){
      const [permit,writerTrustBytes,activationArchiveBytes,reconciliationBytes,openingPermit,freshReconciliationBytes]=await Promise.all([
        parse('ledger-install-permit.json'),load('ledger-writer-trust.json'),load('activation-archive.json'),load('opening-reconciliation.json'),
        openingTimelock?parse('issuance-opening-permit.json'):undefined,openingTimelock?load('opening-current-reconciliation.json'):undefined,
      ]);
      const pinnedBytes=openingRequest?reconciliationBytes:freshReconciliationBytes!;
      if(createHash('sha256').update(pinnedBytes).digest('hex')!==expiry)throw Error('Opening reconciliation differs from the exact independent pin');
      const admission=await verifyBaseLedgerAdmission({permit,writerTrustBytes,expectedWriterTrustDigest:argument!,deployment,approvals,
        gateEvidence:input.gateEvidence,launchTrustBytes:trustRegistryBytes,expectedLaunchTrustDigest:trustDigest,
        legalDocuments:input.legalDocuments,recoveryDocuments:input.recoveryDocuments,activationArchiveBytes,runtimeManifest,
        first:new HttpsBaseSettlementReader(config('FIRST')),second:new HttpsBaseSettlementReader(config('SECOND'))});
      const now=Date.now();
      const {approvalSetDigest,earliestExpiryMs}=verifyBaseActivationApprovalSet({...input,approvals,evaluatedAtMs:now});
      if(openingRequest&&openingRequest.expiresAt>earliestExpiryMs)throw Error('Opening approval outlives the underlying release');
      const result=openingRequest?prepareBaseIssuanceOpeningRequest({admission,approvalSetDigest,reconciliationBytes,
        trustBytes:trustRegistryBytes,expectedTrustDigest:trustDigest,signerId:openingRequest.signerId,issuedAt:now,
        expiresAt:openingRequest.expiresAt}):
        await prepareBaseActivation({...input,approvals,first:reader('FIRST'),second:reader('SECOND'),timelock:openingTimelock!,
          opening:{admission,reconciliationBytes,permit:openingPermit,
            fresh:readBaseIssuanceReconciliation(freshReconciliationBytes!,admission,approvalSetDigest)}});
      await writeFile(output,JSON.stringify(result,null,2)+'\n',{flag:'wx',mode:0o600});
      console.log('Wrote unsigned Base issuance opening material.');
    }else{
      const result=signingRequest?prepareBaseActivationApprovalRequests({...input,...signingRequest}):
        await prepareBaseActivation({...input,approvals,first:reader('FIRST'),second:reader('SECOND'),...(timelock?{timelock}:{})});
      await writeFile(output,JSON.stringify(result,null,2)+'\n',{flag:'wx',mode:0o600});
      console.log(result.status==='UNSIGNED_RELEASE_APPROVAL_REQUESTS'?'Wrote detached signing requests for the accountable owner.':
        'Wrote unsigned Base activation draft.');
    }
  } catch {
    console.error('No release output created. Verify exact legal, price provider and recovery attachments, pinned trust, requested scope and deadline.');
    process.exitCode=1;
  }
}
