import { createHash } from 'node:crypto';
import type { BaseCustodyReader } from './chain-rpc.ts';
import {evaluateRelease,gates,prepareReleaseSigningRequests,type Deployment} from './release.ts';
import {gasDigest} from './gas-policy.ts';
import { verifyBaseActivationApprovalSet } from './base-activation-commitment.ts';
import { verifyBaseRuntimeAndReserve } from './base-reserve-custody.ts';
import { readBaseLaunchGovernancePolicy,verifyBaseLaunchGovernance } from './base-launch-governance.ts';
import { chainObject,chainQuantity } from './chain-evidence.ts';
import { verifyBaseLaunchLegal } from './base-launch-legal.ts';
import type { BaseLaunchLegalDocuments } from './base-launch-legal.ts';
import {verifyBaseLaunchProviders} from './base-launch-providers.ts';
import type {BaseProviderDocuments} from './base-launch-providers.ts';
import {verifyBaseLaunchRecovery} from './base-launch-recovery.ts';
import type {BaseRecoveryDocuments} from './base-launch-recovery.ts';
import {verifyBaseIssuanceOpeningAuthorization} from './base-issuance-authorization.ts';

const sha256=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const word=(n:bigint)=>n.toString(16).padStart(64,'0');
const zero=word(0n);
const baseEntryPoint='0x4337084d9e255ff0702461cf8895ce9e3b5ff108';
const bindings=[
 ['launch-authority','0x4b178bd3'], ['master','0xee97f7f3'], ['currency','0xe5a6b10f'],
 ['reserve-vault','0xfbfa77cf'], ['reserve-oracle','0x7dc0d1d0'], ['withdrawal-claims','0xa247bc32'],
 ['settlement-locks','0xf557ab03'],
] as const;
const operationalRoles=['entry-point','paymaster','wallet-factory'] as const;
const digestWord=/^0x[0-9a-f]{64}(?![\s\S])/;
const addressWord=/^0x[0-9a-f]{40}(?![\s\S])/;
export type BaseTimelockDraftRequest = { stage:'schedule' } | { stage:'execute'; expectedOperationId:string };
function readyGasPolicy(operations:Buffer) {
  const fail=()=>Error('Signed operations evidence lacks a complete Base Gas Treasury policy');
  let document,gas;
  try {
    document=chainObject(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(operations)));
    gas=chainObject(document.baseGas);
  }catch{throw fail();}
  const { reservationSigner, revision, minimumDepositWei, entryPointCodeHash, paymasterCodeHash }=gas;
  const positive=(value:unknown,bits:number):value is string=>typeof value==='string'&&/^[1-9][0-9]{0,77}(?![\s\S])/.test(value)&&BigInt(value)<1n<<BigInt(bits);
  if(document.schemaVersion!==1||Object.keys(gas).length!==5||
     typeof reservationSigner!=='string'||!addressWord.test(reservationSigner)||BigInt(reservationSigner)===0n||
     !positive(revision,64)||!positive(minimumDepositWei,256)||
     typeof entryPointCodeHash!=='string'||!digestWord.test(entryPointCodeHash)||BigInt(entryPointCodeHash)===0n||
     typeof paymasterCodeHash!=='string'||!digestWord.test(paymasterCodeHash)||BigInt(paymasterCodeHash)===0n)
    throw fail();
  return { reservationSigner, revision, minimumDepositWei, entryPointCodeHash, paymasterCodeHash };
}

interface BaseActivationAttachments {
 legalDocuments:BaseLaunchLegalDocuments;providerDocuments:BaseProviderDocuments;recoveryDocuments:BaseRecoveryDocuments;
}

function checkBaseActivationAttachments(deployment:Deployment,gateEvidence:unknown,attachments:BaseActivationAttachments,
 now:number,expiresAt:number){
 const {legal,operations}=chainObject(gateEvidence);
 if(!Buffer.isBuffer(legal)||!Buffer.isBuffer(operations))throw Error('Expected the exact legal and operations manifests');
 return {legalEvidence:verifyBaseLaunchLegal(deployment,legal,attachments.legalDocuments),gasPolicy:readyGasPolicy(operations),
  governancePolicy:readBaseLaunchGovernancePolicy(operations),
  providerEvidence:verifyBaseLaunchProviders(deployment,operations,attachments.providerDocuments,now,expiresAt),
  recoveryEvidence:verifyBaseLaunchRecovery(deployment,operations,attachments.recoveryDocuments,now)};
}

export function prepareBaseActivationApprovalRequests(input:BaseActivationAttachments&{
 deployment:Deployment;gateEvidence:unknown;trustRegistryBytes:Buffer;expectedTrustDigest:string;runtimeManifest:Buffer;
 signerId:string;expiresAt:number;clock?:()=>number;
}){
 const now=(input.clock??Date.now)();
 if(!Buffer.isBuffer(input.runtimeManifest)||!input.runtimeManifest.length||sha256(input.runtimeManifest)!==input.deployment?.contractSetDigest)
  throw Error('The runtime manifest differs from the exact release contract set');
 const request=prepareReleaseSigningRequests(input.deployment,input.gateEvidence,input.trustRegistryBytes,input.expectedTrustDigest,
  input.signerId,now,input.expiresAt);
 const {legalEvidence,providerEvidence,recoveryEvidence}=checkBaseActivationAttachments(input.deployment,input.gateEvidence,input,now,input.expiresAt);
 return {...request,legalEvidence,providerEvidence,recoveryEvidence,liveChainStateVerified:false};
}

/** Reconstruct the reviewed unsigned requests from the current bundle and validate detached signatures. */
export function collectBaseActivationApprovals(input:Omit<Parameters<typeof prepareBaseActivationApprovalRequests>[0],'signerId'|'expiresAt'>&{
 unsignedRequests:unknown;detachedSignatures:unknown;
}){
 const unsigned=chainObject(input.unsignedRequests),signatures=chainObject(input.detachedSignatures);
 if(unsigned.status!=='UNSIGNED_RELEASE_APPROVAL_REQUESTS'||!Array.isArray(unsigned.requests)||unsigned.requests.length!==gates.length||
  Object.keys(signatures).length!==gates.length||!gates.every(gate=>typeof signatures[gate]==='string'))
  throw Error('Expected the exact unsigned request and all five detached signatures');
 const {signerId,issuedAt,expiresAt}=chainObject(chainObject(unsigned.requests[0]).approval),now=(input.clock??Date.now)();
 if(typeof signerId!=='string'||typeof issuedAt!=='number'||typeof expiresAt!=='number'||
  !Number.isSafeInteger(now)||issuedAt>now||now>=expiresAt)throw Error('Release request is outside its signing window');
 const reconstructed=prepareBaseActivationApprovalRequests({...input,signerId,expiresAt,clock:()=>issuedAt});
 if(gasDigest(unsigned)!==gasDigest(reconstructed))throw Error('Unsigned release requests differ from the current evidence bundle');
 const approvals=reconstructed.requests.map(({approval})=>({...approval,signature:signatures[approval.gate] as string}));
 const trust:unknown=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(input.trustRegistryBytes));
 if(!evaluateRelease(input.deployment,approvals,trust,now,input.gateEvidence).financialEnabled)
  throw Error('Detached release signatures did not verify');
 return approvals;
}

/** Read-only. Trusted callers pin the canonical production trust registry. The
 * result is an expiring draft, not a signature or a scheduling authorization. */
export async function prepareBaseActivation(input:BaseActivationAttachments&{
  deployment:Deployment; approvals:unknown; gateEvidence:unknown; trustRegistryBytes:Buffer;
  expectedTrustDigest:string; runtimeManifest:Buffer; first:BaseCustodyReader; second:BaseCustodyReader; clock?:()=>number;
  timelock?:BaseTimelockDraftRequest;
  opening?:Pick<Parameters<typeof verifyBaseIssuanceOpeningAuthorization>[0],'admission'|'reconciliationBytes'|'fresh'|'permit'>;
}) {
  const {deployment,approvals,gateEvidence,trustRegistryBytes,expectedTrustDigest,runtimeManifest,first,second}=input;
  const clock=input.clock??Date.now;
  const request=input.timelock;
  if(request&&(request.stage!=='schedule'&&request.stage!=='execute'||
     request.stage==='execute'&&(typeof request.expectedOperationId!=='string'||
      !digestWord.test(request.expectedOperationId)||request.expectedOperationId==='0x'+zero)))
    throw Error('Invalid timelock draft request');
  const now=clock();
  const {approvalSetDigest,earliestExpiryMs:earliestExpiry}=verifyBaseActivationApprovalSet({deployment,approvals,
    gateEvidence,trustRegistryBytes,expectedTrustDigest,evaluatedAtMs:now});
  const {legalEvidence,gasPolicy,governancePolicy,providerEvidence,recoveryEvidence}=
    checkBaseActivationAttachments(deployment,gateEvidence,input,now,earliestExpiry);
  const opening=input.opening&&verifyBaseIssuanceOpeningAuthorization({...input.opening,approvalSetDigest,
   trustBytes:trustRegistryBytes,expectedTrustDigest,nowMs:now});
  if(opening&&(opening.payload.releaseDigest!==deployment.releaseDigest||opening.payload.contractSetDigest!==deployment.contractSetDigest||
    opening.payload.expiresAt>earliestExpiry))throw Error('Issuance opening differs from the current approved release or expiry');
  const expiry=opening?BigInt(opening.authorizationExpiresAt):BigInt(Math.floor(earliestExpiry/1000));
  if (expiry<=BigInt(Math.floor(now/1000))||expiry>=1n<<48n) throw Error('Invalid activation expiration');
  const {runtime,reserve}=await verifyBaseRuntimeAndReserve({contractSetDigest:deployment.contractSetDigest,
    runtimeManifest,first,second,nowSeconds:Math.floor(now/1000)});
  const contracts=new Map(runtime.contracts.map(contract=>[contract.role,contract.address]));
  const address=(role:string)=>{
    const value=contracts.get(role);
    if (!value) throw Error(`Missing required runtime role: ${role}`);
    return value;
  };
  const controller=address('controller'),authority=address('launch-authority'),oracle=address('reserve-oracle');
  const guardRoles=['price-feed-first','price-feed-second'] as const;
  if(providerEvidence.feeds.some((source,i)=>source.guard!==address(guardRoles[i]!)))
    throw Error('Signed price provider evidence differs from deployed guards');
  for (const role of operationalRoles) address(role);
  if (address('entry-point')!==baseEntryPoint) throw Error('Manifest must pin Base EntryPoint v0.8');
  const pin={blockHash:runtime.blockHash,requireCanonical:true};
  const readers=[first,second];
  const call=async (to:string,data:string,words=1,at=pin)=>{
    const [a,b]=await Promise.all(readers.map(reader=>reader.request('eth_call',[{to,data},at])));
    if (typeof a!=='string'||a!==b||!new RegExp(`^0x[0-9a-f]{${64*words}}(?![\\s\\S])`).test(a)) throw Error('Missing or inconsistent finalized activation state');
    return a.slice(2);
  };
  const slot=(target:string)=>word(BigInt(target));
  for (const [role,selector] of bindings)
    if (await call(controller,selector)!==slot(address(role))) throw Error(`Controller binding mismatch: ${role}`);
  for (const [role,selector] of [['price-feed-first','0x3df4ddf4'],['price-feed-second','0x5a8ac02d']] as const)
    if (await call(oracle,selector)!==slot(address(role))) throw Error(`Oracle binding mismatch: ${role}`);
  // The finalized runtime manifest verifies the adapter bytecode as well as its
  // guard; compare the immutable backing component and feed ID at that block.
  const chronicle='chronicle' in providerEvidence?providerEvidence.chronicle:undefined;
  const adapterRoles=[chronicle?'chronicle-source-adapter':'pyth-source-adapter','streams-source-adapter'] as const;
  const idGetters=[chronicle?'0x4a643499':'0x31189334','0x4a643499'] as const; // priceId(), feedId()
  await Promise.all(providerEvidence.feeds.map(async (source,i)=>{
    const adapter=address(adapterRoles[i]!);
    if(await call(source.guard,'0x741bef1a')!==slot(adapter)||
      await call(adapter,idGetters[i]!)!==source.feedId.slice(2))
      throw Error('Signed price provider evidence differs from the finalized adapter or feed identifier');
  }));
  if(chronicle){
    const adapter=address('chronicle-source-adapter'),source=address('chronicle-source');
    const [backing,codeHash,feedId,precision]=await Promise.all([
      call(adapter,'0x67e828bf'),call(adapter,'0xfb050844'),call(source,'0x4ca29923'),call(source,'0x313ce567'),
    ]);
    if(source!==chronicle.source||backing!==slot(source)||codeHash!==chronicle.sourceCodeHash.slice(2)||
       feedId!==providerEvidence.feeds[0]!.feedId.slice(2)||precision!==word(BigInt(chronicle.precision)))
      throw Error('Chronicle backing source differs from the signed provider evidence');
    const finalized=BigInt(runtime.blockNumber);
    for(const sample of chronicle.samples){
      const number=BigInt(sample.blockNumber);
      if(number>finalized||number===finalized&&sample.blockHash!==runtime.blockHash)
        throw Error('Chronicle delivery sample is outside the common finalized checkpoint');
      const at={blockHash:sample.blockHash,requireCanonical:true};
      const tag='0x'+sample.blockNumber.toString(16);
      const headers=await Promise.all(readers.map(reader=>reader.request('eth_getBlockByNumber',[tag,false]).then(chainObject)));
      if(headers.some(header=>chainQuantity(header.number)!==number||header.hash!==sample.blockHash||
         chainQuantity(header.timestamp)!==BigInt(sample.timestamp)))throw Error('Chronicle delivery sample differs from the canonical checkpoint');
      const [rounds,reserveResult]=await Promise.all([
        Promise.all(providerEvidence.feeds.map(feed=>call(feed.guard,'0xfeaf968c',5,at))),call(oracle,'0x57de26a4',2,at),
      ]);
      if(reserveResult.slice(0,64)===zero||![zero,word(1n)].includes(reserveResult.slice(64))||
         rounds.some((round,i)=>round.slice(192,256)!==word(BigInt(sample.updatedAt[i]!))))
        throw Error('Chronicle delivery sample differs from the finalized guarded rounds');
    }
  }
  const paymaster=address('paymaster'),walletFactory=address('wallet-factory');
  const gasBindings=[
    [paymaster,'0xb0d691fe',slot(baseEntryPoint)],
    [paymaster,'0xbc98cdec',gasPolicy.entryPointCodeHash.slice(2)],
    [paymaster,'0x8da5cb5b',slot(authority)],
    [paymaster,'0x011a423c',slot(gasPolicy.reservationSigner)],
    [paymaster,'0xc7dee18f',word(1n)],
    [paymaster,'0x7cc96380',word(BigInt(gasPolicy.revision))],
    [walletFactory,'0xb0d691fe',slot(baseEntryPoint)],
    [walletFactory,'0x16e4cbf9',slot(paymaster)],
    [walletFactory,'0xbc98cdec',gasPolicy.entryPointCodeHash.slice(2)],
    [walletFactory,'0xd47f3d3e',gasPolicy.paymasterCodeHash.slice(2)],
  ] as const;
  await Promise.all(gasBindings.map(async ([to,selector,expected])=>{
    if(await call(to,selector)!==expected)throw Error('Base paymaster or wallet factory binding mismatch');
  }));
  const [entryPointDeposit,paymasterDeposit]=await Promise.all([
    call(baseEntryPoint,'0x70a08231'+slot(paymaster)),call(paymaster,'0xc399ec88'),
  ]);
  if(entryPointDeposit!==paymasterDeposit||BigInt('0x'+entryPointDeposit)<BigInt(gasPolicy.minimumDepositWei))
    throw Error('Base Gas Treasury deposit is below the signed minimum or did not reconcile');
  const [digest,openingDigest,{delayWord}]=await Promise.all([
    call(controller,'0x3c2b3f54'),call(controller,'0x37935e27'),verifyBaseLaunchGovernance(authority,governancePolicy,call),
  ]);
  if (digest!==(opening?approvalSetDigest.slice(2):zero)||openingDigest!==zero||[reserve.version,reserve.supplyAtoms,reserve.roundingUsd54,
    ...Object.values(reserve.units)].some(value=>value!=='0'))
    throw Error(opening?'Controller is not the committed, closed zero-balance deployment':'Controller is not a fresh inactive zero-balance deployment');
  if(opening&&(!input.opening||input.opening.admission.configuration.controller!==controller||
    input.opening.fresh.cursor.blockNumber!==runtime.blockNumber||input.opening.fresh.cursor.blockHash!==runtime.blockHash))
    throw Error('Opening reconciliation is not at the common finalized launch checkpoint');
  if(input.opening&&(input.opening.fresh.gasTreasury.paymaster!==paymaster||
     input.opening.fresh.gasTreasury.depositWei!==BigInt('0x'+entryPointDeposit).toString()))
    throw Error('Opening Gas Treasury journal differs from the finalized live deposit');
  const price=BigInt(reserve.valuation.masterUsd36);
  if (!reserve.valuation.oracleAllowsIssuance||price<995n*10n**33n||price>1005n*10n**33n)
    throw Error('Oracle did not allow issuance at the checkpoint');
  if (reserve.findings.length) throw Error('Finalized Base reserve findings: '+reserve.findings.join(', '));
  const delay=BigInt('0x'+delayWord);
  const calldata=opening?.calldata??'0x49185194'+approvalSetDigest.slice(2)+word(expiry);
  const observedTime=BigInt(runtime.blockTimestamp);
  let timelockDraft;
  if(request){
    // The signed release scope and exact calldata select one operation ID.
    // Salt is a domain-separated artifact identifier, not an authorization.
    const salt=sha256(Buffer.from(JSON.stringify(['ORIO-BASE-LAUNCH-TIMELOCK/v1',
      deployment.projectId,deployment.releaseDigest,deployment.contractSetDigest,authority,controller,calldata])));
    const data=calldata.slice(2);
    const payload=word(BigInt(data.length/2))+data.padEnd(Math.ceil(data.length/64)*64,'0');
    const args=(schedule:boolean)=>slot(controller)+zero+word(schedule?192n:160n)+zero+salt+
       (schedule?delayWord:'')+payload;
    const operationId='0x'+await call(authority,'0x8065657f'+args(false));
    if(operationId==='0x'+zero||
       request.stage==='execute'&&request.expectedOperationId!==operationId)throw Error('Unexpected exact timelock operation ID');
    const [timestamp,state]=await Promise.all([
      call(authority,'0xd45c4435'+operationId.slice(2)),call(authority,'0x7958004c'+operationId.slice(2)),
    ]);
    const readyAt=BigInt('0x'+timestamp);
    if(request.stage==='schedule'){
      if(state!==zero||readyAt!==0n)throw Error('Exact activation operation is already known to the timelock');
    }else if(state!==word(2n)||readyAt<=1n||readyAt>observedTime||readyAt>=expiry){
      throw Error('Exact activation operation is not finalized and ready before approval expiry');
    }
    timelockDraft={status:request.stage==='schedule'?'UNSIGNED_TIMELOCK_SCHEDULE' as const:'UNSIGNED_TIMELOCK_EXECUTION' as const,
      to:authority,value:'0',data:(request.stage==='schedule'?'0x01d5062a':'0x134008d3')+args(request.stage==='schedule'),
      operationId,salt:'0x'+salt,predecessor:'0x'+zero,observedReadyAt:request.stage==='execute'?String(readyAt):null};
  }
  const finished=clock();
  if(!Number.isSafeInteger(finished)||finished<now)throw Error('Invalid activation recheck clock');
  const wallSeconds=BigInt(Math.floor(finished/1000));
  if (delay<=0n||
      wallSeconds+(request?.stage==='execute'?0n:delay)>=expiry||
     finished>=(opening?.payload.expiresAt??earliestExpiry)||wallSeconds-observedTime>3600n)
    throw Error('Approved activation cannot fit the current timelock window');
  return {status:opening?'UNSIGNED_ISSUANCE_OPENING_DRAFT' as const:'UNSIGNED_ACTIVATION_DRAFT' as const,chainId:'8453',authority,target:controller,value:'0',
    calldata,approvalSetDigest,
    authorizationExpiresAt:String(expiry),minimumTimelockDelay:String(delay),
    releaseDigest:deployment.releaseDigest,contractSetDigest:deployment.contractSetDigest,
    gasTreasury:{paymaster,walletFactory,depositWei:BigInt('0x'+entryPointDeposit).toString(),
      minimumDepositWei:gasPolicy.minimumDepositWei,revision:gasPolicy.revision},
    reserveCheck:{status:reserve.status,master:reserve.master,implementation:reserve.implementation,
      legalCustodyVerified:false},
    governance:governancePolicy,legalEvidence,providerEvidence,recoveryEvidence,
    blockHash:runtime.blockHash,blockNumber:runtime.blockNumber,financialExecutionEnabled:false,
    ...(opening?{openingEvidenceDigest:opening.openingEvidenceDigest}:{}),...(timelockDraft?{timelock:timelockDraft}:{})};
}
