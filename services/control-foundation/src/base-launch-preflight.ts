import { createHash } from 'node:crypto';
import type { ReserveReader } from './chain-rpc.ts';
import { approvalBytes, evaluateRelease, gates } from './release.ts';
import type { Approval, Deployment } from './release.ts';
import { verifyRuntimeContractEvidence } from './runtime-contract-evidence.ts';

const sha256=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const word=(n:bigint)=>n.toString(16).padStart(64,'0');
const zero=word(0n);
const nativeUsdc='0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const bindings=[
 ['launch-authority','0x4b178bd3'], ['master','0xee97f7f3'], ['currency','0xe5a6b10f'],
 ['reserve-vault','0xfbfa77cf'], ['reserve-oracle','0x7dc0d1d0'], ['withdrawal-claims','0xa247bc32'],
 ['settlement-locks','0xf557ab03'],
] as const;
const operationalRoles=['entry-point','paymaster','wallet-factory'] as const;

/** Read-only. Trusted callers pin the canonical production trust registry. The
 * result is an expiring draft, not a signature or a scheduling authorization. */
export async function prepareBaseActivation(input:{
  deployment:Deployment; approvals:unknown; gateEvidence:unknown; trustRegistryBytes:Buffer;
  expectedTrustDigest:string; runtimeManifest:Buffer; first:ReserveReader; second:ReserveReader; clock?:()=>number;
}) {
  const {deployment,approvals,gateEvidence,trustRegistryBytes,expectedTrustDigest,runtimeManifest,first,second}=input;
  const clock=input.clock??Date.now;
  const now=clock();
  if (deployment?.mode!=='public-live'||deployment.chainId!=='8453'||
      !Buffer.isBuffer(trustRegistryBytes)||!trustRegistryBytes.length||trustRegistryBytes.length>1_048_576||
      sha256(trustRegistryBytes)!==expectedTrustDigest) throw Error('Unapproved trust registry or release scope');
  const trust:unknown=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(trustRegistryBytes));
  if (!evaluateRelease(deployment,approvals,trust,now,gateEvidence).financialEnabled) throw Error('Exact public launch approvals are not valid');
  const byGate=new Map((approvals as Approval[]).map(approval=>[approval.gate,approval]));
  const ordered=gates.map(gate=>byGate.get(gate)!);
  const earliestExpiry=Math.min(...ordered.map(approval=>approval.expiresAt));
  const expiry=BigInt(Math.floor(earliestExpiry/1000));
  if (expiry<=BigInt(Math.floor(now/1000))||expiry>=1n<<48n) throw Error('Invalid activation expiration');
  const runtime=await verifyRuntimeContractEvidence(deployment,runtimeManifest,first,second,Math.floor(now/1000));
  const contracts=new Map(runtime.contracts.map(contract=>[contract.role,contract.address]));
  const address=(role:string)=>{
    const value=contracts.get(role);
    if (!value) throw Error(`Missing required runtime role: ${role}`);
    return value;
  };
  const controller=address('controller'),authority=address('launch-authority'),oracle=address('reserve-oracle');
  for (const role of operationalRoles) address(role);
  if (address('master')!==nativeUsdc) throw Error('Manifest must pin native Base USDC');
  const pin={blockHash:runtime.blockHash,requireCanonical:true};
  const call=async (to:string,data:string,words=1)=>{
    const [a,b]=await Promise.all([first,second].map(reader=>reader.request('eth_call',[{to,data},pin])));
    if (typeof a!=='string'||a!==b||!new RegExp(`^0x[0-9a-f]{${64*words}}(?![\\s\\S])`).test(a)) throw Error('Missing or inconsistent finalized activation state');
    return a.slice(2);
  };
  const slot=(target:string)=>word(BigInt(target));
  for (const [role,selector] of bindings)
    if (await call(controller,selector)!==slot(address(role))) throw Error(`Controller binding mismatch: ${role}`);
  for (const [role,selector] of [['price-feed-first','0x3df4ddf4'],['price-feed-second','0x5a8ac02d']] as const)
    if (await call(oracle,selector)!==slot(address(role))) throw Error(`Oracle binding mismatch: ${role}`);
  const [digest,version,supply,units,owed,balance,claimBalance,approval,delayWord]=await Promise.all([
    call(controller,'0x3c2b3f54'), call(controller,'0x1219a4e4'), call(address('currency'),'0x18160ddd'),
    call(address('reserve-vault'),'0x87313898'), call(address('withdrawal-claims'),'0xe7fa9f7d'),
    call(nativeUsdc,'0x70a08231'+slot(address('reserve-vault'))),
    call(nativeUsdc,'0x70a08231'+slot(address('withdrawal-claims'))), call(oracle,'0x57de26a4',2), call(authority,'0xf27a0c92'),
  ]);
  if ([digest,version,supply,units,owed,balance,claimBalance].some(value=>value!==zero))
    throw Error('Controller is not a fresh inactive zero-balance deployment');
  const price=BigInt('0x'+approval.slice(0,64));
  if (approval.slice(64)!==word(1n)||price<995n*10n**33n||price>1005n*10n**33n) throw Error('Oracle did not allow issuance at the checkpoint');
  const delay=BigInt('0x'+delayWord),finished=clock();
  if (!Number.isSafeInteger(finished)||finished<now||delay<=0n||BigInt(Math.floor(finished/1000))+delay>=expiry||
      finished>=earliestExpiry||BigInt(Math.floor(finished/1000))-BigInt(runtime.blockTimestamp)>3600n)
    throw Error('Approved activation cannot fit the current timelock window');
  const approvalSetDigest='0x'+sha256(Buffer.from(JSON.stringify([
    'ORIO-SPC-PUBLIC-ACTIVATION/v1',expectedTrustDigest,
    ordered.map(approval=>[approvalBytes(approval).toString('base64'),approval.signature]),
  ])));
  return {status:'UNSIGNED_ACTIVATION_DRAFT' as const,chainId:'8453',authority,target:controller,value:'0',
    calldata:'0xf5a8fbfb'+approvalSetDigest.slice(2)+word(expiry),approvalSetDigest,
    authorizationExpiresAt:String(expiry),minimumTimelockDelay:String(delay),
    releaseDigest:deployment.releaseDigest,contractSetDigest:deployment.contractSetDigest,
    blockHash:runtime.blockHash,blockNumber:runtime.blockNumber,financialExecutionEnabled:false};
}
