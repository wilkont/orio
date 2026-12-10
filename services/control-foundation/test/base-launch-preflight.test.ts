import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';
import { collectBaseActivationApprovals,prepareBaseActivation,prepareBaseActivationApprovalRequests } from '../src/base-launch-preflight.ts';
import { circleImplementationSlot } from '../src/chain-rpc.ts';
import type { BaseCustodyReader } from '../src/chain-rpc.ts';
import { approvalBytes,evaluateRelease,gates } from '../src/release.ts';
import type { Deployment } from '../src/release.ts';
import { syntheticLegalBundle } from './fixtures/base-launch-legal.ts';
import {baseLegalFiles} from '../src/base-launch-legal.ts';
import {baseProviderFilesForOperations} from '../src/base-launch-providers.ts';
import {baseRecoveryFiles} from '../src/base-launch-recovery.ts';
import { syntheticChronicleProviderBundle,syntheticChronicleId,syntheticChronicleCodeHash,
 syntheticProviderBundle,syntheticPythId,syntheticStreamsId } from './fixtures/base-launch-providers.ts';
import {syntheticRecoveryBundle} from './fixtures/base-launch-recovery.ts';
import {prepareBaseIssuanceOpeningRequest,readBaseIssuanceReconciliation,verifyBaseIssuanceOpeningAuthorization} from '../src/base-issuance-authorization.ts';
import {gasDigest} from '../src/gas-policy.ts';

const sha=(data:Buffer)=>createHash('sha256').update(data).digest('hex');
const now=1_800_000_000_000,time=BigInt(Math.floor(now/1000));
const blockHash='0x'+'a'.repeat(64);
const earlierBlockHash='0x'+'b'.repeat(64);
const address=(n:number)=>'0x'+n.toString(16).padStart(40,'0');
const master='0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const entryPoint='0x4337084d9e255ff0702461cf8895ce9e3b5ff108';
const roles=['controller','launch-authority','master','currency','reserve-vault','reserve-oracle','withdrawal-claims',
 'settlement-locks','price-feed-first','price-feed-second','entry-point','paymaster','wallet-factory','master-implementation',
 'pyth-source-adapter','streams-source-adapter'];
const expected=new Map(roles.map((role,i)=>[role,role==='master'?master:role==='entry-point'?entryPoint:address(i+1)]));
expected.set('chronicle-source-adapter',address(40));
expected.set('chronicle-source',address(41));
const word=(n:bigint)=>n.toString(16).padStart(64,'0');
const key=generateKeyPairSync('ed25519');
const issuer={id:'test-owner',principalId:'test-owner',roles:[...gates],publicKeyPem:key.publicKey.export({type:'spki',format:'pem'}).toString(),revoked:false};

const gasPolicy={minimumDepositWei:'100',reservationSigner:address(30),revision:'3',
 entryPointCodeHash:'0x'+'e'.repeat(64),paymasterCodeHash:'0x'+'f'.repeat(64)};
const governancePolicy={delaySeconds:'60',minimumDelayFloorSeconds:'60',
 proposers:[address(31)],executors:[address(32)],cancellers:[address(33)]};
const operations=(baseGovernance:unknown=governancePolicy)=>({schemaVersion:1,baseGas:gasPolicy,baseGovernance});
function fixture(opts:{mode?:Deployment['mode']; window?:number; missing?:string; change?:string; split?:string;
 operations?:unknown; wrongEntryPoint?:boolean; paused?:boolean; deposit?:bigint; mismatchedDeposit?:boolean;
 wrongFactory?:boolean; wrongSigner?:boolean; upgraded?:boolean; issuerPaused?:boolean; blocked?:'reserve-vault'|'withdrawal-claims';
 legal?:Parameters<typeof syntheticLegalBundle>[1];
 provider?:Parameters<typeof syntheticProviderBundle>[3]; wrongProviderGuard?:boolean;
 chronicle?:boolean; chronicleDrift?:'stale'|'repeat'|'hash';
 recovery?:Parameters<typeof syntheticRecoveryBundle>[2];
 fixtureTime?:number;
 governanceDrift?:'count'|'member'|'admin'|'open'|'delay'|'membership'}={}){
 const now=opts.fixtureTime??1_800_000_000_000;
 const activeRoles=opts.chronicle?roles.filter(role=>role!=='pyth-source-adapter').concat(['chronicle-source-adapter','chronicle-source']):roles;
 const contracts=activeRoles.filter(role=>role!==opts.missing).map(role=>({role,address:
  role==='entry-point'&&opts.wrongEntryPoint?address(100):expected.get(role),runtimeSha256:sha(Buffer.from('60','hex'))}));
 const runtimeManifest=Buffer.from(JSON.stringify({schemaVersion:1,chainId:'8453',contracts}));
 const deployment:Deployment={mode:opts.mode??'public-live',chainId:'8453',projectId:'orio-spc-3-prod',
  contractSetDigest:sha(runtimeManifest),releaseDigest:'a'.repeat(64)};
 const gateEvidence=Object.fromEntries(gates.map(g=>[g,Buffer.from('disconnected fixture '+g)]));
 const {legal,legalDocuments}=syntheticLegalBundle(deployment,opts.legal);
 const guards=[expected.get('price-feed-first')!,opts.wrongProviderGuard?address(45):expected.get('price-feed-second')!];
 const chronicleBlocks=[{blockNumber:1,blockHash:earlierBlockHash,timestamp:Number(time)-120},
  {blockNumber:2,blockHash,timestamp:Number(time)-60}];
 const {providerDocuments,basePriceProviders}=opts.chronicle?
  syntheticChronicleProviderBundle(deployment,now,guards,expected.get('chronicle-source')!,chronicleBlocks,opts.chronicleDrift):
  syntheticProviderBundle(deployment,now,guards,opts.provider);
 const {recoveryDocuments,baseLedgerRecovery}=syntheticRecoveryBundle(deployment,now,opts.recovery);
 gateEvidence.legal=legal;
 gateEvidence.operations=Buffer.from(JSON.stringify({...((opts.operations??operations()) as object),basePriceProviders,baseLedgerRecovery}));
 const approvals=gates.map((gate,i)=>{
  const data={...deployment,gate,evidenceDigest:sha(gateEvidence[gate]!),signerId:issuer.id,issuedAt:now-1,
   expiresAt:now+(opts.window??80000)+i*1000};
  return {...data,signature:sign(null,approvalBytes(data),key.privateKey).toString('base64')};
 });
 const trustRegistryBytes=Buffer.from(JSON.stringify([issuer]));
 const selectors=new Map([
  ['0x4b178bd3','launch-authority'],['0xee97f7f3','master'],['0xe5a6b10f','currency'],
  ['0xfbfa77cf','reserve-vault'],['0x7dc0d1d0','reserve-oracle'],['0xa247bc32','withdrawal-claims'],
  ['0xf557ab03','settlement-locks'],['0x3df4ddf4','price-feed-first'],['0x5a8ac02d','price-feed-second'],
 ]);
 const reader=(sourceId:string):BaseCustodyReader=>({sourceId,async request(method,params){
  if(method==='eth_chainId')return '0x2105';
  if(method==='eth_getBlockByNumber'){
   const block=opts.chronicle&&params[0]==='0x1'?chronicleBlocks[0]!:chronicleBlocks[1]!;
   return {number:'0x'+block.blockNumber.toString(16),hash:block.blockHash,timestamp:'0x'+block.timestamp.toString(16)};
  }
  const historical=opts.chronicle&&(params[1] as {blockHash?:string})?.blockHash===earlierBlockHash;
  const pin={blockHash:historical?earlierBlockHash:blockHash,requireCanonical:true};
  if(method==='eth_getStorageAt'){
   assert.deepEqual(params,[master,circleImplementationSlot,pin]);
   return '0x'+word(BigInt(opts.upgraded?address(99):expected.get('master-implementation')!));
  }
  assert.deepEqual(params[1],pin);
  if(method==='eth_getCode')return '0x60';
  const {data,to}=params[0] as {data:string;to:string};
  const role=selectors.get(data);
  if((opts.change===data)||(opts.split===data&&sourceId==='second'))return '0x'+word(9n);
  if(data==='0x741bef1a')return '0x'+word(BigInt(expected.get(to===expected.get('price-feed-first')?
   opts.chronicle?'chronicle-source-adapter':'pyth-source-adapter':'streams-source-adapter')!));
  if(data==='0x31189334'&&to===expected.get('pyth-source-adapter'))return syntheticPythId;
  if(data==='0x4a643499'&&to===expected.get('streams-source-adapter'))return syntheticStreamsId;
  if(opts.chronicle&&to===expected.get('chronicle-source-adapter')){
   if(data==='0x4a643499')return syntheticChronicleId;
   if(data==='0x67e828bf')return '0x'+word(BigInt(expected.get('chronicle-source')!));
   if(data==='0xfb050844')return syntheticChronicleCodeHash;
  }
  if(opts.chronicle&&to===expected.get('chronicle-source')){
   if(data==='0x4ca29923')return syntheticChronicleId;
   if(data==='0x313ce567')return '0x'+word(18n);
  }
  if(opts.chronicle&&data==='0xfeaf968c'){
   const blockTime=time-(historical?120n:60n);
   const update=blockTime-(to===guards[0]?10n:20n);
   return '0x'+word(update)+word(10n**18n)+word(update)+word(update)+word(update);
  }
  if(role)return '0x'+word(BigInt(expected.get(role)!));
  if(data==='0xf77c4791')return '0x'+word(BigInt(expected.get('controller')!));
  if(data==='0xd2541e44'||data==='0x38d52e0f')return '0x'+word(BigInt(master));
  if(data==='0xd479ad24')return '0x'+word(10n**36n);
  if(data==='0x313ce567')return '0x'+word(6n);
  if(data==='0x5c975abb')return '0x'+word(opts.issuerPaused?1n:0n);
  if(data.startsWith('0xfe575a87'))
   return '0x'+word(opts.blocked&&data==='0xfe575a87'+word(BigInt(expected.get(opts.blocked)!))?1n:0n);
  if(data==='0x57de26a4')return '0x'+word(10n**36n)+word(1n);
  if(data==='0xf27a0c92')return '0x'+word(opts.governanceDrift==='delay'?59n:60n);
  if(data==='0x69258297')return '0x'+word(60n);
  if(to===expected.get('launch-authority')){
   const id=data.slice(10,74),arg=data.slice(74);
   const holders:Record<string,string>={b09aa5ae:address(31),d8aa0f31:address(32),fd643c72:address(33),'00000000':to};
   if(data.startsWith('0xca15c873'))return '0x'+word(opts.governanceDrift==='count'?2n:1n);
   if(data.startsWith('0x248a9ca3'))return '0x'+word(opts.governanceDrift==='admin'?1n:0n);
   if(data.startsWith('0x9010d07c'))return '0x'+word(BigInt(opts.governanceDrift==='member'?address(34):holders[id.slice(0,8)]!));
   if(data.startsWith('0x91d14854'))return '0x'+word(BigInt('0x'+arg)===0n?
    opts.governanceDrift==='open'?1n:0n:opts.governanceDrift==='membership'?0n:1n);
  }
  if(data==='0x70a08231'+word(BigInt(expected.get('paymaster')!))){
   assert.equal(to,entryPoint);return '0x'+word(opts.deposit??110n);
  }
  if(to===expected.get('paymaster')||to===expected.get('wallet-factory')){
   const gasCalls:Record<string,string>={
    '0xb0d691fe':'0x'+word(BigInt(opts.wrongFactory&&to===expected.get('wallet-factory')?address(13):entryPoint)),
    '0xbc98cdec':gasPolicy.entryPointCodeHash,
    '0x8da5cb5b':'0x'+word(BigInt(expected.get('launch-authority')!)),
    '0x011a423c':'0x'+word(BigInt(opts.wrongSigner?address(31):gasPolicy.reservationSigner)),
    '0xc7dee18f':'0x'+word(opts.paused?0n:1n),
    '0x7cc96380':'0x'+word(BigInt(gasPolicy.revision)),
    '0x16e4cbf9':'0x'+word(BigInt(expected.get('paymaster')!)),
    '0xd47f3d3e':gasPolicy.paymasterCodeHash,
    '0xc399ec88':'0x'+word(opts.mismatchedDeposit?109n:opts.deposit??110n),
   };
   assert.ok(gasCalls[data]);return gasCalls[data];
  }
  assert.ok(['0x3c2b3f54','0x37935e27','0x1219a4e4','0x18160ddd','0x87313898','0xe7fa9f7d','0x78f2605c'].includes(data)||
   data.startsWith('0x70a08231')||data==='0x26210df7'+word(BigInt(master)));
  return '0x'+word(0n);
 }});
 return {deployment,approvals,gateEvidence,legalDocuments,providerDocuments,recoveryDocuments,runtimeManifest,trustRegistryBytes,expectedTrustDigest:sha(trustRegistryBytes),
  first:reader('first'),second:reader('second'),clock:()=>now};
}

test('opens only the exact reconciled release through a separately authorized schedule and execution',async()=>{
 const f=fixture(),committed=await prepareBaseActivation(f);
 const admission={status:'SIGNED_BASE_LEDGER_INSTALLATION_VERIFIED',configuration:{id:'base-fixture',controller:committed.target},
  releaseDigest:f.deployment.releaseDigest,contractSetDigest:f.deployment.contractSetDigest,activationDigest:'b'.repeat(64),
  authorizationId:'c'.repeat(64),cursor:{blockNumber:'1'},issuedAt:now-120000,expiresAt:now+79000,
  scope:{databaseArn:'arn:aws:rds:us-east-1:720232346199:db:orio-base-ledger-prod',databaseResourceId:'db-QUALIFICATION',
   databaseHost:'orio-base-ledger-prod.abc123.us-east-1.rds.amazonaws.com',databaseName:'orio_base_ledger',
   databaseLogin:'orio_base_ledger_worker',functionVersionArn:'arn:aws:lambda:us-east-1:720232346199:function:orio-base-ledger-prod:4',
   executionRoleArn:'arn:aws:iam::720232346199:role/orio-base-ledger-runtime',codeSha256Base64:Buffer.alloc(32,12).toString('base64')},
 } as Parameters<typeof prepareBaseIssuanceOpeningRequest>[0]['admission'];
 const scope=admission.scope;
 const runningAwsReadback={observedAt:now-1000,identity:{Account:'720232346199'},
  rds:{DBInstances:[{DBInstanceArn:scope.databaseArn,DbiResourceId:scope.databaseResourceId,Engine:'postgres',DBInstanceStatus:'available',
   DBName:scope.databaseName,PubliclyAccessible:false,StorageEncrypted:true,IAMDatabaseAuthenticationEnabled:true,
   Endpoint:{Address:scope.databaseHost,Port:5432},DBSubnetGroup:{VpcId:'vpc-12345678'}}]},
  function:{FunctionArn:scope.functionVersionArn,CodeSha256:scope.codeSha256Base64,Role:scope.executionRoleArn,State:'Active',LastUpdateStatus:'Successful',
   VpcConfig:{VpcId:'vpc-12345678',SubnetIds:['subnet-12345678'],SecurityGroupIds:['sg-12345678']},Environment:{Variables:{
    ORIO_LEDGER_MODE:'BASE_LEDGER_PAUSED',ORIO_DATABASE_HOST:scope.databaseHost,ORIO_DATABASE_NAME:scope.databaseName,
    ORIO_DATABASE_USER:scope.databaseLogin,ORIO_LEDGER_INSTALL_AUTHORIZATION_ID:admission.authorizationId}}},
  concurrency:{ReservedConcurrentExecutions:1}};
 const evidence={status:'HOSTED_BASE_LEDGER_OPENING_RECONCILED',chainId:'8453',projectDeploymentId:admission.configuration.id,
  releaseDigest:admission.releaseDigest,contractSetDigest:admission.contractSetDigest,approvalSetDigest:committed.approvalSetDigest,
  commitmentDigest:admission.activationDigest,authorizationId:admission.authorizationId,installationReceiptDigest:'d'.repeat(64),
  runningAwsReadbackDigest:gasDigest(runningAwsReadback),databaseResourceId:scope.databaseResourceId,writerVersionArn:scope.functionVersionArn,
  writerCodeSha256Base64:scope.codeSha256Base64,cursor:{blockHash,blockNumber:'2',timestamp:String(time-60n),logIndex:String((1n<<256n)-1n)},
  reserveDigest:'e'.repeat(64),ledgerHead:{sequence:'1',eventHash:'1'.repeat(64)},gasTreasury:{paymaster:expected.get('paymaster')!,
   depositWei:'110',authorizationId:'2'.repeat(64),fundingEvidenceDigest:'3'.repeat(64),journalSequence:'1',journalEventHash:'1'.repeat(64)},
  verifiedAtMs:now-500,financialExecutionEnabled:false};
 const reconciliationBytes=Buffer.from(JSON.stringify({evidence,runningAwsReadback}));
 const approvalInput={admission,approvalSetDigest:committed.approvalSetDigest,reconciliationBytes,trustBytes:f.trustRegistryBytes,
  expectedTrustDigest:f.expectedTrustDigest,signerId:issuer.id,issuedAt:now-1,expiresAt:now+75000};
 const unsigned=prepareBaseIssuanceOpeningRequest(approvalInput);
 const permit={payload:unsigned.payload,signature:sign(null,Buffer.from(unsigned.signingBytesBase64,'base64'),key.privateKey).toString('base64')};
 const fresh=readBaseIssuanceReconciliation(reconciliationBytes,admission,committed.approvalSetDigest);
 const auth={...approvalInput,permit,fresh,nowMs:now};
 assert.equal(verifyBaseIssuanceOpeningAuthorization(auth).openingEvidenceDigest,'0x'+sha(reconciliationBytes));
 assert.throws(()=>verifyBaseIssuanceOpeningAuthorization({...auth,reconciliationBytes:Buffer.concat([reconciliationBytes,Buffer.from('\n')])}),/signed opening payload/i);
 assert.throws(()=>verifyBaseIssuanceOpeningAuthorization({...auth,nowMs:now+75000}),/expired/);
 assert.throws(()=>verifyBaseIssuanceOpeningAuthorization({...auth,permit:{...permit,signature:Buffer.alloc(64).toString('base64')}}),/signature/);
 assert.throws(()=>verifyBaseIssuanceOpeningAuthorization({...auth,fresh:{...fresh,installationReceiptDigest:'f'.repeat(64)}}),/signed installation/);
 assert.throws(()=>verifyBaseIssuanceOpeningAuthorization({...auth,fresh:{...fresh,gasTreasury:{...fresh.gasTreasury,depositWei:'111'}}}),/signed installation/);
 const revoked=Buffer.from(JSON.stringify([{...issuer,revoked:true}]));
 assert.throws(()=>prepareBaseIssuanceOpeningRequest({...approvalInput,trustBytes:revoked,expectedTrustDigest:sha(revoked)}),/authority/);

 const operationId='0x'+'7'.repeat(64);
 const read=(underlying:BaseCustodyReader,execution=false,fundingOverride?:bigint):BaseCustodyReader=>({sourceId:underlying.sourceId,async request(method,params){
  if(method==='eth_call'){
   const {data}=params[0] as {data:string};
   if(fundingOverride!==undefined&&(data==='0xc399ec88'||data==='0x70a08231'+word(BigInt(expected.get('paymaster')!))))
    return '0x'+word(fundingOverride);
   if(data==='0x3c2b3f54')return committed.approvalSetDigest;
   if(data.startsWith('0x8065657f')){
    assert.ok(data.endsWith(('0174d2af'+committed.approvalSetDigest.slice(2)+sha(reconciliationBytes)+word(time+75n)).padEnd(256,'0')));
    return operationId;
   }
   if(data.startsWith('0xd45c4435'))return '0x'+word(execution?time-60n:0n);
   if(data.startsWith('0x7958004c'))return '0x'+word(execution?2n:0n);
  }
  return underlying.request(method,params);
 }});
 const opening={admission,reconciliationBytes,fresh,permit};
 const scheduled=await prepareBaseActivation({...f,opening,first:read(f.first),second:read(f.second),timelock:{stage:'schedule'}});
 assert.equal(scheduled.status,'UNSIGNED_ISSUANCE_OPENING_DRAFT');
 assert.equal(scheduled.openingEvidenceDigest,'0x'+sha(reconciliationBytes));
 assert.equal(scheduled.timelock?.status,'UNSIGNED_TIMELOCK_SCHEDULE');
 const executing=await prepareBaseActivation({...f,opening,first:read(f.first,true),second:read(f.second,true),
  timelock:{stage:'execute',expectedOperationId:operationId}});
 assert.equal(executing.calldata,scheduled.calldata);
 assert.equal(executing.timelock?.operationId,operationId);
 assert.equal(executing.financialExecutionEnabled,false);
 await assert.rejects(prepareBaseActivation({...f,opening:{...opening,fresh:{...fresh,cursor:{...fresh.cursor,blockNumber:'3'}}},
  first:read(f.first),second:read(f.second)}),/common finalized launch checkpoint/);
 await assert.rejects(prepareBaseActivation({...f,opening,first:read(f.first,false,111n),second:read(f.second,false,111n)}),
  /journal differs from the finalized live deposit/);
 await assert.rejects(prepareBaseActivation({...f,opening}),/committed, closed/);
});

test('prepare exact offline signing requests from complete evidence and the existing accountable owner',()=>{
 const f=fixture(),input={...f,signerId:issuer.id,expiresAt:now+80000};
 const request=prepareBaseActivationApprovalRequests(input);
 assert.equal(request.status,'UNSIGNED_RELEASE_APPROVAL_REQUESTS');
 assert.equal(request.approvalsSigned,false);
 assert.equal(request.liveChainStateVerified,false);
 assert.deepEqual(request.requests.map(item=>item.approval.gate),[...gates]);
 const approvals=request.requests.map(item=>{
  const bytes=Buffer.from(item.signingBytesBase64,'base64');
  assert.equal(item.signingBytesSha256,sha(bytes));
  assert.deepEqual(bytes,approvalBytes(item.approval));
  return {...item.approval,signature:sign(null,bytes,key.privateKey).toString('base64')};
 });
 assert.equal(evaluateRelease(f.deployment,approvals,[issuer],now,f.gateEvidence).allowed,true);
 assert.throws(()=>prepareBaseActivationApprovalRequests({...input,signerId:'unknown'}),/all five release roles/);
 assert.throws(()=>prepareBaseActivationApprovalRequests({...input,expiresAt:now}),/review window/);
 assert.throws(()=>prepareBaseActivationApprovalRequests({...input,runtimeManifest:Buffer.from('different')}),/exact release contract set/);
 assert.throws(()=>prepareBaseActivationApprovalRequests({...input,legalDocuments:{...f.legalDocuments,terms:Buffer.from('draft')}}),/exact adopted terms/);
 assert.throws(()=>prepareBaseActivationApprovalRequests({...input,recoveryDocuments:{...f.recoveryDocuments,teardown:Buffer.from('{}')}}),/completed production ledger restore/);
});

test('collect detached approvals only from the exact current bundle and live signing window',async()=>{
 const f=fixture();
 const unsignedRequests=prepareBaseActivationApprovalRequests({...f,signerId:issuer.id,expiresAt:now+80000});
 const detachedSignatures=Object.fromEntries(unsignedRequests.requests.map(item=>[item.approval.gate,
  sign(null,Buffer.from(item.signingBytesBase64,'base64'),key.privateKey).toString('base64')]));
 const input={...f,unsignedRequests,detachedSignatures};
 const approvals=collectBaseActivationApprovals(input);
 assert.equal(approvals.length,5);
 assert.equal((await prepareBaseActivation({...f,approvals})).status,'UNSIGNED_ACTIVATION_DRAFT');
 assert.throws(()=>collectBaseActivationApprovals({...input,detachedSignatures:{...detachedSignatures,operations:detachedSignatures.legal}}),/did not verify/);
 const {financial:omitted,...incomplete}=detachedSignatures;
 assert.ok(omitted);
 assert.throws(()=>collectBaseActivationApprovals({...input,detachedSignatures:incomplete}),/all five detached signatures/);
 assert.throws(()=>collectBaseActivationApprovals({...input,clock:()=>now+80000}),/outside its signing window/);
 const altered=structuredClone(unsignedRequests);
 altered.requests[0]!.signingBytesSha256='e'.repeat(64);
 assert.throws(()=>collectBaseActivationApprovals({...input,unsignedRequests:altered}),/differ from the current evidence/);
 assert.throws(()=>collectBaseActivationApprovals({...input,gateEvidence:{...f.gateEvidence,custody:Buffer.from('different')}}),/differ from the current evidence/);
});

test('approval CLI prepares and collects private release files offline without overwriting approved output',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'orio-approval-bundle-'));
 try{
  const f=fixture({fixtureTime:Date.now()});
  const files:Record<string,Buffer>={'deployment.json':Buffer.from(JSON.stringify(f.deployment)),
   'trust-registry.json':f.trustRegistryBytes,'runtime-contracts.json':f.runtimeManifest};
  for(const gate of gates)files[gate+'.manifest']=f.gateEvidence[gate]!;
  for(const [role,name] of Object.entries(baseLegalFiles))files[name]=f.legalDocuments[role as keyof typeof baseLegalFiles];
  const providerNames=baseProviderFilesForOperations(f.gateEvidence.operations!) as Record<string,string>;
  for(const [role,bytes] of Object.entries(f.providerDocuments))files[providerNames[role]!]=bytes;
  for(const [role,name] of Object.entries(baseRecoveryFiles))files[name]=f.recoveryDocuments[role as keyof typeof baseRecoveryFiles];
  await Promise.all(Object.entries(files).map(([file,bytes])=>writeFile(join(dir,file),bytes)));
  const script=fileURLToPath(new URL('../scripts/prepare-base-activation.ts',import.meta.url));
  const run=(output:string,args:string[])=>spawnSync(process.execPath,[script,dir,f.expectedTrustDigest,output,...args],
   {encoding:'utf8',timeout:5000,env:{}});
  const requestsPath=join(dir,'release-approval-requests.json'),approvalPath=join(dir,'approvals.json');
  const prepared=run(requestsPath,['--prepare-approvals',issuer.id,String(Date.now()+30_000)]);
  assert.equal(prepared.status,0,prepared.stderr);
  const unsigned=JSON.parse(await readFile(requestsPath,'utf8')) as ReturnType<typeof prepareBaseActivationApprovalRequests>;
  const signatures=Object.fromEntries(unsigned.requests.map(item=>[item.approval.gate,
   sign(null,Buffer.from(item.signingBytesBase64,'base64'),key.privateKey).toString('base64')]));
  await writeFile(join(dir,'approval-signatures.json'),JSON.stringify(signatures));
  const collected=run(approvalPath,['--collect-approvals']);
  assert.equal(collected.status,0,collected.stderr);
  const stored=await readFile(approvalPath,'utf8');
  assert.equal(evaluateRelease(f.deployment,JSON.parse(stored),[issuer],Date.now(),f.gateEvidence).allowed,true);
  assert.equal(run(approvalPath,['--collect-approvals']).status,1);
  assert.equal(await readFile(approvalPath,'utf8'),stored);
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('launch drafts require the exact signed restore, SQL and teardown evidence before any chain reads',async()=>{
 const noRead={sourceId:'unreachable',async request(){assert.fail('read chain with invalid restore evidence');}};
 for(const recovery of ['missing-teardown','wrong-clone','different-release','future-report','different-receipt','reused-credential','retained-credential','missing-outbox-digest'] as const)
  await assert.rejects(prepareBaseActivation({...fixture({recovery}),first:noRead,second:noRead}),/completed production ledger restore drill/);
 const f=fixture();
 await assert.rejects(prepareBaseActivation({...f,first:noRead,second:noRead,
  recoveryDocuments:{...f.recoveryDocuments,audit:Buffer.concat([f.recoveryDocuments.audit,Buffer.from('\n')])}}),/completed production ledger restore drill/);
 const result=await prepareBaseActivation(f);
 assert.equal(result.recoveryEvidence.databaseResourceId,'db-FIXTURESOURCE');
 assert.equal(result.recoveryEvidence.documentDigests.teardown,sha(f.recoveryDocuments.teardown));
});

test('launch drafts require signed adopted terms and explicit eligibility before reading either provider',async()=>{
 const noRead={sourceId:'unreachable',async request(){assert.fail('exercised provider with bad legal evidence');}};
 const invalid=fixture();
 invalid.legalDocuments.terms=Buffer.concat([invalid.legalDocuments.terms,Buffer.from(' ')]);
 await assert.rejects(prepareBaseActivation({...invalid,first:noRead,second:noRead}),/Signed legal evidence/);
 for(const legal of ['draft','wildcard','unreviewed','different-release'] as const)
  await assert.rejects(prepareBaseActivation({...fixture({legal}),first:noRead,second:noRead}),/Signed legal evidence/);
 const {legalEvidence}=await prepareBaseActivation(fixture());
 assert.equal(legalEvidence.termsVersion,'fixture-v1');
 assert.equal(legalEvidence.marketCount,1);
 assert.equal(legalEvidence.documentDigests.terms,sha(fixture().legalDocuments.terms));
 assert.ok(!JSON.stringify(legalEvidence).includes('Disconnected test text'));
});

test('refuses public snapshots, expired entitlement and changed provider attachments before chain reads',async()=>{
 const noRead={sourceId:'test',async request(){throw Error('unexpected chain read');}};
 for(const provider of [{deliveryStatus:'READ_ONLY_PUBLIC_CANDIDATE_OBSERVATION'},{expires:now+10_000},{age:301}]){
  await assert.rejects(prepareBaseActivation({...fixture({provider}),first:noRead,second:noRead}),/qualified production price provider/);
 }
 const f=fixture();
 await assert.rejects(prepareBaseActivation({...f,providerDocuments:{...f.providerDocuments,pythEntitlement:Buffer.from('changed')},
  first:noRead,second:noRead}),/qualified production price provider/);
 await assert.rejects(prepareBaseActivation(fixture({wrongProviderGuard:true})),/differs from deployed guards/);
 for(const change of ['0x741bef1a','0x31189334','0x4a643499'])
  await assert.rejects(prepareBaseActivation(fixture({change})),/differs from the finalized adapter or feed identifier/);
 await assert.rejects(prepareBaseActivation(fixture({split:'0x4a643499'})),/inconsistent finalized activation state/);
 await assert.rejects(prepareBaseActivation(fixture({missing:'streams-source-adapter'})),/Missing required runtime role/);
});

test('Chronicle release approval requires signed rights and canonical delivery from both guarded feeds',async()=>{
 const f=fixture({chronicle:true});
 const result=await prepareBaseActivation(f);
 assert.equal(result.financialExecutionEnabled,false);
 assert.deepEqual(result.providerEvidence.feeds.map(feed=>feed.feedId),[syntheticChronicleId,syntheticStreamsId]);
 assert.ok('chronicle' in result.providerEvidence);
 assert.equal(result.providerEvidence.chronicle.samples.length,2);
 const unreachable={sourceId:'unreachable',async request(){assert.fail('chain read with malformed provider attachments');}};
 for(const chronicleDrift of ['stale','repeat'] as const){
  await assert.rejects(prepareBaseActivation({...fixture({chronicle:true,chronicleDrift}),first:unreachable,second:unreachable}),
   /qualified production price provider/);
 }
 await assert.rejects(prepareBaseActivation({...f,providerDocuments:{...f.providerDocuments,
  chronicleEntitlement:Buffer.from('Different entitlement')},first:unreachable,second:unreachable}),/qualified production price provider/);
 await assert.rejects(prepareBaseActivation(fixture({chronicle:true,chronicleDrift:'hash'})),/differs from the canonical checkpoint/);
 await assert.rejects(prepareBaseActivation(fixture({chronicle:true,change:'0xfeaf968c'})),/inconsistent finalized activation state/);
 await assert.rejects(prepareBaseActivation(fixture({chronicle:true,change:'0x4ca29923'})),/backing source differs/);
});

test('launch drafts require the pinned native USDC implementation and unrestricted vault and claims',async()=>{
 await assert.rejects(prepareBaseActivation(fixture({missing:'master-implementation'})),/master-implementation/);
 await assert.rejects(prepareBaseActivation(fixture({upgraded:true})),/implementation differs/);
 await assert.rejects(prepareBaseActivation(fixture({issuerPaused:true})),/ISSUER_RESTRICTED/);
 for(const blocked of ['reserve-vault','withdrawal-claims'] as const)
  await assert.rejects(prepareBaseActivation(fixture({blocked})),/ISSUER_RESTRICTED/);
});

test('launch rejects missing, open, malformed or changed finalized timelock roles and delay',async()=>{
 await assert.rejects(prepareBaseActivation(fixture({operations:operations(null)})),/exact Base launch governance/);
 for(const executors of [[address(0)],[address(32),address(32)],[address(34),address(32)]])
  await assert.rejects(prepareBaseActivation(fixture({operations:operations({...governancePolicy,executors})})),/exact Base launch governance/);
 for(const governanceDrift of ['count','member','admin','open','delay','membership'] as const)
  await assert.rejects(prepareBaseActivation(fixture({governanceDrift})),/Base launch (governance|timelock)/);
});

test('draft pins the approval set, controller, chain and earliest expiry without enabling finance',async()=>{
 const f=fixture(),result=await prepareBaseActivation(f);
 assert.deepEqual(result.providerEvidence.feeds,[
  {guard:expected.get('price-feed-first'),feedId:syntheticPythId},
  {guard:expected.get('price-feed-second'),feedId:syntheticStreamsId},
 ]);
 assert.equal(result.target,expected.get('controller'));
 assert.equal(result.authority,expected.get('launch-authority'));
 assert.equal(result.financialExecutionEnabled,false);
 assert.equal(result.authorizationExpiresAt,String(time+80n));
 assert.equal(result.calldata,'0x49185194'+result.approvalSetDigest.slice(2)+word(time+80n));
 assert.deepEqual(result.gasTreasury,{paymaster:expected.get('paymaster'),walletFactory:expected.get('wallet-factory'),
  depositWei:'110',minimumDepositWei:'100',revision:'3'});
 assert.deepEqual(await prepareBaseActivation({...f,approvals:f.approvals.reverse()}),result);
});
test('launch draft rejects unapproved, unfunded or miswired gas operations',async()=>{
 await assert.rejects(prepareBaseActivation(fixture({operations:{schemaVersion:1}})),/Signed operations evidence/);
 await assert.rejects(prepareBaseActivation(fixture({operations:{schemaVersion:1,baseGas:{...gasPolicy,minimumDepositWei:'0'}}})),/Signed operations evidence/);
 await assert.rejects(prepareBaseActivation(fixture({operations:{schemaVersion:1,baseGas:{...gasPolicy,revision:'18446744073709551616'}}})),/Signed operations evidence/);
 await assert.rejects(prepareBaseActivation(fixture({wrongEntryPoint:true})),/pin Base EntryPoint/);
 for(const bad of [{paused:true},{wrongFactory:true},{wrongSigner:true}])
  await assert.rejects(prepareBaseActivation(fixture(bad)),/paymaster or wallet factory/);
 await assert.rejects(prepareBaseActivation(fixture({split:'0x011a423c'})),/inconsistent finalized activation state/);
 await assert.rejects(prepareBaseActivation(fixture({deposit:99n})),/Gas Treasury deposit/);
 await assert.rejects(prepareBaseActivation(fixture({mismatchedDeposit:true})),/Gas Treasury deposit/);
 assert.equal((await prepareBaseActivation(fixture({deposit:100n}))).gasTreasury.depositWei,'100');
});
test('preflight denies weaker approval scope, tampering, incomplete bindings and unsafe time/state',async()=>{
 await assert.rejects(prepareBaseActivation(fixture({mode:'controlled-live'})),/scope/);
 const f=fixture();
 await assert.rejects(prepareBaseActivation({...f,expectedTrustDigest:'0'.repeat(64)}),/trust/);
 await assert.rejects(prepareBaseActivation({...f,approvals:f.approvals.slice(1)}),/approvals/);
 await assert.rejects(prepareBaseActivation({...f,gateEvidence:{...f.gateEvidence,operations:Buffer.from('wrong')}}),/approvals/);
 await assert.rejects(prepareBaseActivation(fixture({missing:'paymaster'})),/required runtime role/);
 await assert.rejects(prepareBaseActivation(fixture({change:'0x4b178bd3'})),/binding/);
 await assert.rejects(prepareBaseActivation(fixture({change:'0x3c2b3f54'})),/fresh inactive/);
 await assert.rejects(prepareBaseActivation(fixture({change:'0x37935e27'})),/fresh inactive/);
 await assert.rejects(prepareBaseActivation(fixture({split:'0x18160ddd'})),/reserve providers disagree/);
 await assert.rejects(prepareBaseActivation(fixture({window:60000})),/timelock window/);
 let reads=0;
 await assert.rejects(prepareBaseActivation({...f,clock:()=>reads++===0?now:now+30000}),/timelock window/);
});
