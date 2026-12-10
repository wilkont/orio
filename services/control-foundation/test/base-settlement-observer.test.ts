import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';
import type { Pool, PoolClient } from 'pg';
import { observeBaseSettlement, verifyActivatedBaseDeployment } from '../src/base-settlement-observer.ts';
import type { BaseSettlementReader } from '../src/base-settlement-observer.ts';
import { AutonomousSettlement } from '../src/autonomous-settlement.ts';
import { autonomousTopics } from '../src/finalized-autonomous.ts';
import type { AutonomousDeployment } from '../src/finalized-autonomous.ts';
import { verifyBaseActivationApprovalSet } from '../src/base-activation-commitment.ts';
import { baseWalletDispatchScopeDigest,verifyHostedBaseWalletDispatchRelease } from '../src/base-wallet-dispatch-release.ts';
import { baseLedgerAdmissionBytes, prepareBaseLedgerInstallCommand, prepareBaseLedgerWriterEvidence, verifyBaseLedgerAdmission, verifyPausedBaseLedgerAwsReadback } from '../src/base-ledger-admission.ts';
import { collectPausedBaseLedgerAwsReadback,collectRunningBaseLedgerAwsReadback } from '../src/base-ledger-aws-readback.ts';
import { observeHostedBaseLedgerOpening } from '../src/base-ledger-opening.ts';
import { initialMonetaryState } from '../src/monetary-engine.ts';
import type { BaseLedgerAdmission } from '../src/base-ledger-admission.ts';
import { approvalBytes, gates } from '../src/release.ts';
import type { Deployment } from '../src/release.ts';
import { gasDigest } from '../src/gas-policy.ts';
import type { BaseCustodyReader,HttpsBaseLedgerWriterReader } from '../src/chain-rpc.ts';
import { circleImplementationSlot } from '../src/chain-rpc.ts';
import {syntheticRecoveryBundle} from './fixtures/base-launch-recovery.ts';
import {fixture as feeFixture} from './fixtures/base-final-fee.ts';
import {userOperationEventTopic} from '../src/finalized-user-operation.ts';

const sha=(value:Buffer)=>createHash('sha256').update(value).digest('hex');
const hash=(n:number)=>'0x'+n.toString(16).padStart(64,'0');
const address=(n:number)=>'0x'+n.toString(16).padStart(40,'0');
const quantity=(n:number)=>'0x'+n.toString(16);
const addrWord=(a:string)=>'0x'+'0'.repeat(24)+a.slice(2);
const deployment:AutonomousDeployment={id:'base-production-candidate',chainId:'8453',deploymentBlock:'10',
 controller:address(1),currency:address(2),vault:address(3),claims:address(4),companyRecipient:address(5),
 master:'0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',masterDecimals:6};
const authority=address(6);
const oracle=address(61),implementation=address(62);
const paymaster=address(63),entryPoint='0x4337084d9e255ff0702461cf8895ce9e3b5ff108';
const activation={transactionHash:hash(20),logIndex:'2',approvalSetDigest:hash(22),operationId:hash(23),
 timelockLogIndex:'3',authorizationExpiresAt:'950'};
const receipt={action:'payout' as const,transactionHash:hash(21),logIndex:'4'};
const bindings=new Map([['0x3c2b3f54',activation.approvalSetDigest],['0x4b178bd3',addrWord(authority)],['0x8bc2d690',addrWord(deployment.companyRecipient)],
 ['0xee97f7f3',addrWord(deployment.master)],['0xe5a6b10f',addrWord(deployment.currency)],
 ['0xfbfa77cf',addrWord(deployment.vault)],['0xa247bc32',addrWord(deployment.claims)]]);
const runtimeManifest=Buffer.from(JSON.stringify({schemaVersion:1,chainId:'8453',contracts:
 Object.entries({'controller':deployment.controller,'currency':deployment.currency,'reserve-vault':deployment.vault,
 'withdrawal-claims':deployment.claims,'master':deployment.master,'launch-authority':authority,'reserve-oracle':oracle,
 'master-implementation':implementation,paymaster,'entry-point':entryPoint}).map(([role,address])=>({role,address,runtimeSha256:sha(Buffer.from('60','hex'))}))}));

function fixture(opts:{expiry?:number;payoutBlock?:number;payoutLogIndex?:number;differentUnits?:boolean;wrongCommitment?:boolean;
 badOperation?:boolean;badExecutionData?:boolean;wrongExpiry?:boolean;incomplete?:boolean;approvalSetDigest?:string;
 openingEvidenceDigest?:string;differentOpening?:boolean;differentGasDeposit?:boolean}={}){
 const expiry=opts.expiry??950,expiryWord=hash(expiry);
 const approved=opts.approvalSetDigest??activation.approvalSetDigest;
 const reader=(sourceId:string):BaseSettlementReader&BaseCustodyReader=>({sourceId,async request(method,params){
  if(method==='eth_chainId')return '0x2105';
  if(method==='eth_getBlockByNumber'){
   const n=params[0]==='finalized'?15:Number(BigInt(String(params[0])));
   return {number:quantity(n),hash:hash(n),timestamp:quantity(900+n)};
  }
  if(method==='eth_getCode')return '0x60';
  if(method==='eth_getStorageAt'){
   assert.deepEqual(params,[deployment.master,circleImplementationSlot,{blockHash:hash(15),requireCanonical:true}]);
   return addrWord(implementation);
  }
  if(method==='eth_call'){
   assert.deepEqual(params[1],{blockHash:hash(15),requireCanonical:true});
   const call=params[0] as {to:string;data:string};
   if(call.to===entryPoint||call.to===paymaster)return hash(opts.differentGasDeposit&&sourceId==='second'?101:100);
   if(call.to===authority){
    assert.equal(call.data,'0x7958004c'+activation.operationId.slice(2));
    return hash(opts.incomplete?2:3);
   }
   if(call.to===deployment.vault||call.to===deployment.claims){
    if(call.data==='0xf77c4791')return addrWord(deployment.controller);
    if(['0xd2541e44','0x38d52e0f'].includes(call.data))return addrWord(deployment.master);
    return hash(0);
   }
   if(call.to===deployment.master)return hash(call.data==='0x313ce567'?6:0);
   if(call.to===deployment.currency)return hash(0);
   const genesis='0x'+(10n**36n).toString(16).padStart(64,'0');
   if(call.to===oracle&&call.data==='0x57de26a4')return genesis+hash(1).slice(2);
   assert.equal(call.to,deployment.controller);
   if(call.data==='0x7dc0d1d0')return addrWord(oracle);
   if(call.data==='0xd479ad24')return genesis;
   if(['0x1219a4e4','0x78f2605c'].includes(call.data))return hash(0);
   if(call.data==='0x37935e27')return opts.differentOpening&&sourceId==='second'?hash(24):opts.openingEvidenceDigest??hash(24);
   return call.data==='0x3c2b3f54'?opts.wrongCommitment?hash(666):approved:bindings.get(call.data);
  }
  assert.equal(method,'eth_getTransactionReceipt');
  const tx=params[0],isLaunch=tx===activation.transactionHash,n=isLaunch?11:opts.payoutBlock??12;
  const identity={transactionHash:tx,blockNumber:quantity(n),blockHash:hash(n)};
  const log=(i:number,address:string,topics:string[],data:string)=>({...identity,logIndex:quantity(i),address,topics,data,removed:false});
  const payoutLogIndex=opts.payoutLogIndex??4;
  const units=hash(opts.differentUnits&&sourceId==='second'?101:100),recipient=addrWord(address(50));
  const payload='49185194'+approved.slice(2)+expiryWord.slice(2);
  const executionData=addrWord(deployment.controller)+[opts.badExecutionData?1:0,96,68].map(n=>hash(n).slice(2)).join('')+payload.padEnd(192,'0');
  return {...identity,status:'0x1',logs:isLaunch?
   [log(2,deployment.controller,['0x1ab7df44e0c6c405ec50daa967e6d00a19a5ef98a733548f13724af4450bbd5d',approved],
    opts.wrongExpiry?hash(expiry+1):expiryWord),log(3,authority,['0xc2617efa69bab66782fa219543714338489c4e9e178271560a91b82c3f612b58',
     opts.badOperation?hash(52):activation.operationId,hash(0)],executionData)]:
   [log(payoutLogIndex-1,deployment.master,[autonomousTopics.transfer,addrWord(deployment.claims),recipient],units),
    log(payoutLogIndex,deployment.claims,[autonomousTopics.claim,recipient],units)]};
 }});
 return {deployment,contractSetDigest:sha(runtimeManifest),runtimeManifest,activation:{...activation,approvalSetDigest:approved,authorizationExpiresAt:String(expiry)},
  receipt:{...receipt,logIndex:String(opts.payoutLogIndex??4)},first:reader('first'),second:reader('second'),nowSeconds:940};
}

test('verifies both finalized launch and Base payout while exposing no customer wallet data and posting nothing',async()=>{
 const result=await observeBaseSettlement(fixture());
 assert.equal(result.status,'VERIFIED_FINALIZED_SETTLEMENT_OBSERVATION');
 assert.equal(result.activation.blockNumber,'11');
 assert.equal(result.activation.operationId,activation.operationId);
 assert.equal(result.receipt.blockNumber,'12');
 assert.equal(result.ledgerPosted,false);
 assert.equal(result.receipt.transactionHash,receipt.transactionHash);
 assert.equal(JSON.stringify(result).includes(address(50)),false);
});
test('the hosted verifier can bind a finalized commitment while financial receipts stay closed',async()=>{
 const pending=fixture({openingEvidenceDigest:hash(0)});
 const closed=await verifyActivatedBaseDeployment(pending);
 assert.equal(closed.activation.blockNumber,'11');
 assert.equal(closed.openingEvidenceDigest,hash(0));
 await assert.rejects(observeBaseSettlement(pending),/opening has not finalized/);
 await assert.rejects(verifyActivatedBaseDeployment(fixture({openingEvidenceDigest:hash(0),differentOpening:true})),/providers disagree/);
});
test('rejects stale activation, wrong release commitment, pre-activation and disputed payouts',async()=>{
 for(const [options,message] of [
  [{expiry:911},/event time/],[{wrongCommitment:true},/commitment/],
  [{badOperation:true},/exact approved activation/],[{badExecutionData:true},/exact approved activation/],
  [{wrongExpiry:true},/approved release digest/],[{incomplete:true},/finalized as done/],
  [{payoutBlock:10},/envelope/],[{differentUnits:true},/disagree/],[{payoutBlock:16},/not finalized/],
 ] as const)await assert.rejects(observeBaseSettlement(fixture(options)),message);
 const f=fixture();
 await assert.rejects(observeBaseSettlement({...f,deployment:{...deployment,claims:address(99)}}),/manifest/);
});
test('accepts a receipt later in the activation block from the exact log cursor',async()=>{
 const result=await observeBaseSettlement(fixture({payoutBlock:11,payoutLogIndex:6}));
 assert.equal(result.activation.blockNumber,result.receipt.blockNumber);
 assert.equal(result.activation.logIndex,'2');
 assert.equal(result.receipt.logIndex,'6');
 assert.equal(result.ledgerPosted,false);
 await assert.rejects(observeBaseSettlement(fixture({payoutBlock:11,payoutLogIndex:1})),/precedes|outside|before/);
});
test('allowing Base receipt observations does not allow the database writer to start on mainnet',()=>{
 const f=fixture(),unused={} as Pool;
 for(const role of ['maintenance','scoped'] as const)
  assert.throws(()=>new AutonomousSettlement(unused,f.first,f.second,f.deployment,role),/mainnet database writes are disabled/);
});

test('hosted writer requires an installed TLS scope, exact manifested runtime and canonical opening cursor',async()=>{
 const original=fixture(),authorizationId='a'.repeat(64);
 const currentFinalized=quantity(Math.floor(Date.now()/1000)-10);
 const hostedProvider=(host:string,underlying:BaseSettlementReader)=>({sourceId:host,async request(method:Parameters<HttpsBaseLedgerWriterReader['request']>[0],params:unknown[]){
  if(method==='eth_getLogs')return [];
  if(method==='eth_call'||method==='eth_getCode')return underlying.request(method,params);
  const value=await underlying.request(method,params);
  if(method==='eth_getBlockByNumber'&&(params[0]==='finalized'||params[0]===quantity(15)))
   return {...value as object,timestamp:currentFinalized};
  return value;
 }});
 const first=hostedProvider('first.example',original.first),second=hostedProvider('second.example',original.second);
 const archive=Buffer.from(JSON.stringify({deployment,contractSetDigest:sha(runtimeManifest),activation:original.activation}));
 const activationProof=await verifyActivatedBaseDeployment({...original,first,second,nowSeconds:Math.floor(Date.now()/1000)});
 const row={authorization_id:authorizationId,activation_archive:archive,activation_archive_sha256:sha(archive),
  runtime_manifest:runtimeManifest,runtime_manifest_sha256:sha(runtimeManifest),first_provider:first.sourceId,second_provider:second.sourceId,
  database:'orio_base_ledger',login:'orio_base_ledger_worker',effective:'orio_base_ledger_worker',tls:true};
 function pool(change:Partial<typeof row>={},approved=true){
  return {async query(sql:string){
   if(sql.includes('s.*'))return {rows:[{...row,...change}],rowCount:1};
   if(sql.includes('base_release_binding'))return {rows:[{...row,approved, deployment_id:deployment.id,
    contract_set_digest:sha(runtimeManifest),activation_digest:gasDigest(activationProof.activation)}]};
   assert.match(sql,/SELECT configuration,block_number/);
   return {rows:[{configuration:deployment,block_number:'11',log_index:'2'}]};
  }} as unknown as Pool;
 }
 const reader=(name:string)=>name===first.sourceId?first:second;
 const writer=await AutonomousSettlement.forHostedBaseWriter(pool(),authorizationId,reader);
 assert.deepEqual(await writer.target.cursor(),{blockNumber:'11',logIndex:'2'});
 for(const change of [{tls:false},{login:'orio_base_admin'},{runtime_manifest_sha256:'f'.repeat(64)},{first_provider:second.sourceId}])
  await assert.rejects(AutonomousSettlement.forHostedBaseWriter(pool(change),authorizationId,()=>assert.fail('RPC must remain unused')));
 await assert.rejects(AutonomousSettlement.forHostedBaseWriter(pool({},false),authorizationId,reader),/release binding/);
});

async function admittedFixture(recoveryTime=911000,openingEvidenceDigest=hash(24),walletDispatch?:unknown){
 const releaseKeys=generateKeyPairSync('ed25519'),writerKeys=generateKeyPairSync('ed25519');
 const authority=(pair:typeof releaseKeys,id:string,roles:readonly string[])=>Buffer.from(JSON.stringify([
  {id,principalId:id,roles,publicKeyPem:pair.publicKey.export({type:'spki',format:'pem'}),revoked:false},
 ]));
 const launchTrustBytes=authority(releaseKeys,'launch-owner',gates),writerTrustBytes=authority(writerKeys,'writer-owner',['operations']);
 const release:Deployment={mode:'public-live',chainId:'8453',projectId:'orio-spc-3-prod',
  releaseDigest:'a'.repeat(64),contractSetDigest:sha(runtimeManifest)};
 const termsVersion='fixture-v1';
 const legalDocuments={terms:Buffer.from(JSON.stringify({schemaVersion:1,status:'ADOPTED',version:termsVersion,body:'Fixture terms'})),
  schedule:Buffer.from(JSON.stringify({schemaVersion:1,status:'APPROVED_FOR_RELEASE',termsVersion,permissionlessDirectAccessReviewed:true,
   markets:[{jurisdiction:'US-DE',services:['purchase','redemption']}]})),
  classification:Buffer.from('Fixture determination'),reserveRights:Buffer.from('Fixture reserve rights')};
 const legal=Buffer.from(JSON.stringify({schemaVersion:1,chainId:release.chainId,projectId:release.projectId,
  releaseDigest:release.releaseDigest,contractSetDigest:release.contractSetDigest,company:'ORIO Inc.',termsVersion,
  documents:Object.fromEntries(Object.entries(legalDocuments).map(([role,bytes])=>[role,sha(bytes)]))}));
 const {recoveryDocuments,baseLedgerRecovery}=syntheticRecoveryBundle(release,recoveryTime);
 const gateEvidence={legal,security:Buffer.from('Fixture security'),custody:Buffer.from('Fixture custody'),
  financial:Buffer.from('Fixture financial'),operations:Buffer.from(JSON.stringify({schemaVersion:1,baseLedgerRecovery,walletDispatch}))};
 const approvals=gates.map(gate=>{
  const body={...release,gate,signerId:'launch-owner',issuedAt:910000,expiresAt:950000,evidenceDigest:sha(gateEvidence[gate])};
  return {...body,signature:sign(null,approvalBytes(body),releaseKeys.privateKey).toString('base64')};
 });
 const expectedLaunchTrustDigest=sha(launchTrustBytes),expectedWriterTrustDigest=sha(writerTrustBytes);
 const {approvalSetDigest}=verifyBaseActivationApprovalSet({deployment:release,approvals,gateEvidence,
  trustRegistryBytes:launchTrustBytes,expectedTrustDigest:expectedLaunchTrustDigest,evaluatedAtMs:911000});
 const observed=fixture({approvalSetDigest,openingEvidenceDigest});
 const result=await verifyActivatedBaseDeployment(observed);
 const activationArchiveBytes=Buffer.from(JSON.stringify({deployment,contractSetDigest:release.contractSetDigest,activation:observed.activation}));
 const p:BaseLedgerAdmission={
  schemaVersion:1,purpose:'BASE_LEDGER_INSTALL',chainId:'8453',projectId:release.projectId,releaseDigest:release.releaseDigest,
  contractSetDigest:release.contractSetDigest,activationArchiveSha256:sha(activationArchiveBytes),
  finalizedActivationDigest:gasDigest(result.activation),approvalSetDigest,writerTrustDigest:expectedWriterTrustDigest,
  authorizationId:'b'.repeat(64),signerId:'writer-owner',issuedAt:959000,expiresAt:965000,
  databaseArn:'arn:aws:rds:us-east-1:720232346199:db:orio-base-ledger-prod',databaseResourceId:baseLedgerRecovery.databaseResourceId,
  databaseHost:'orio-base-ledger-prod.abc123.us-east-1.rds.amazonaws.com',databaseName:'orio_base_ledger',databaseLogin:'orio_base_ledger_worker',
  functionVersionArn:'arn:aws:lambda:us-east-1:720232346199:function:orio-base-ledger-prod:4',
  executionRoleArn:'arn:aws:iam::720232346199:role/orio-base-ledger-runtime',
  codeSha256Base64:Buffer.alloc(32,1).toString('base64'),providers:['first','second'],
 };
 const signed=(payload:BaseLedgerAdmission=p)=>({payload,signature:sign(null,baseLedgerAdmissionBytes(payload),writerKeys.privateKey).toString('base64')});
 const input={permit:signed(),writerTrustBytes,expectedWriterTrustDigest,deployment:release,approvals,gateEvidence,legalDocuments,recoveryDocuments,launchTrustBytes,
  expectedLaunchTrustDigest,activationArchiveBytes,runtimeManifest,first:observed.first,second:observed.second,clock:()=>960000};
 return {input,p,signed,authority,writerKeys,observed};
}

test('hosted wallet dispatch binds the approved bundler and readers to the finalized launch and opening',async()=>{
 const contractSetDigest=sha(runtimeManifest);
 const endpoint={sourceId:'fixture-bundler',endpoint:'https://bundler.example/'};
 const bundlerScopeDigest=baseWalletDispatchScopeDigest(contractSetDigest,endpoint);
 const feeCoverageBytes=Buffer.from('Fixture provider attestation for one Base operation per bundle');
 const feePolicy={bundleOperationCount:1,relayer:address(99),attribution:'SEPARATE',policyDigest:'d'.repeat(64),
  coverageDigest:sha(feeCoverageBytes)};
 const walletDispatch={bundlerScopeDigest,baseReaders:['first','second'],feePolicy};
 const {input,observed}=await admittedFixture(911000,hash(24),walletDispatch);
 const release={deployment:input.deployment,approvals:input.approvals,gateEvidence:input.gateEvidence,
  trustRegistryBytes:input.launchTrustBytes,expectedTrustDigest:input.expectedLaunchTrustDigest};
 const request={chain:observed,release,expectedBundlerScopeDigest:bundlerScopeDigest,expectedOpeningEvidenceDigest:hash(24),feeCoverageBytes};
 const verified=await verifyHostedBaseWalletDispatchRelease(request);
 assert.equal(verified.status,'BASE_WALLET_DISPATCH_RELEASE_VERIFIED');
 assert.equal(verified.verified.openingEvidenceDigest,hash(24));
 assert.equal(verified.bundlerScopeDigest,bundlerScopeDigest);
 assert.deepEqual(verified.feeRoute,feePolicy);
 assert.equal(verified.submitted,false);

 const unused={sourceId:'first',request:async()=>assert.fail('RPC must remain unused on scope mismatch')};
 await assert.rejects(verifyHostedBaseWalletDispatchRelease({...request,chain:{...observed,first:unused},
  expectedBundlerScopeDigest:baseWalletDispatchScopeDigest(contractSetDigest,{...endpoint,endpoint:'https://other.example/'})}),
  /signed operations scope/);
 await assert.rejects(verifyHostedBaseWalletDispatchRelease({...request,chain:{...observed,first:unused},
  feeCoverageBytes:Buffer.from('changed provider evidence')}),/dedicated bundle fee coverage/);
 const sharedOperations=Buffer.from(JSON.stringify({schemaVersion:1,walletDispatch:{...walletDispatch,
  feePolicy:{...feePolicy,bundleOperationCount:2}}}));
 await assert.rejects(verifyHostedBaseWalletDispatchRelease({...request,chain:{...observed,first:unused},
  release:{...release,gateEvidence:{...release.gateEvidence,operations:sharedOperations}}}),/dedicated bundle fee coverage/);
 await assert.rejects(verifyHostedBaseWalletDispatchRelease({...request,chain:{...observed,first:observed.second,second:unused}}),
  /signed operations scope/);
 await assert.rejects(verifyHostedBaseWalletDispatchRelease({...request,expectedOpeningEvidenceDigest:hash(25)}),
  /opening has not finalized/);
 const closed=fixture({approvalSetDigest:observed.activation.approvalSetDigest,openingEvidenceDigest:hash(0)});
 await assert.rejects(verifyHostedBaseWalletDispatchRelease({...request,chain:closed}),/opening has not finalized/);
 const modified={...input.gateEvidence,operations:Buffer.concat([input.gateEvidence.operations,Buffer.from(' ')])};
 await assert.rejects(verifyHostedBaseWalletDispatchRelease({...request,release:{...release,gateEvidence:modified}}),
  /public launch approvals are not valid/);
});

test('stages only the signed projection from the read-only wallet dispatch lookup and two finalized Base providers',async()=>{
 const sdk=new URL('../../../contracts/sdk/',import.meta.url);
 const {previewRecoveredHostedWalletGas}=await import(new URL('base-wallet-dispatch-gas.mjs',sdk).href);
 const {withHostedBaseWalletGasEvidence}=await import(new URL('base-wallet-gas-evidence.mjs',sdk).href);
 const {issueHostedWalletGasClosureApproval,stageHostedWalletGasClosure,walletGasClosureApprovalBytes}=
  await import(new URL('base-wallet-gas-closure.mjs',sdk).href);
 const {createWalletGasApprovalIssuerHandler,createWalletGasApprovalStagerHandler}=
  await import(new URL('base-wallet-gas-private-runtime.mjs',sdk).href);
 const contractSetDigest=sha(runtimeManifest),bundler={sourceId:'fixture-bundler',endpoint:'https://bundler.example/'};
 const bundlerScopeDigest=baseWalletDispatchScopeDigest(contractSetDigest,bundler);
 const feeCoverageBytes=Buffer.from('Fixture direct Base bundler attestation');
 const feePolicy={bundleOperationCount:1,relayer:address(99),attribution:'ENTRYPOINT_INCLUSIVE',policyDigest:'d'.repeat(64),
  coverageDigest:sha(feeCoverageBytes)};
 const {input,observed}=await admittedFixture(911000,hash(24),{bundlerScopeDigest,baseReaders:['first','second'],feePolicy});
 const release={deployment:input.deployment,approvals:input.approvals,gateEvidence:input.gateEvidence,
  trustRegistryBytes:input.launchTrustBytes,expectedTrustDigest:input.expectedLaunchTrustDigest};
 const authority={chain:observed,release,expectedOpeningEvidenceDigest:hash(24),feeCoverageBytes};
 const {quote,operationId,feeBasisDigest,walletActionDigest}=feeFixture('ENTRYPOINT_INCLUSIVE','0',905000);
 const tx=hash(87),userOperationHash=hash(88),executionRef='eip155:8453:userop:'+userOperationHash.slice(2);
 const authorizationDigest='9'.repeat(64),signedEnvelopeDigest='a'.repeat(64),signedRequestDigest='b'.repeat(64);
 const facts={chainId:'8453',userOperationHash,sender:quote.ownerRef,blockNumber:'11',transactionId:quote.transactionId,
  operationId,signedEnvelopeDigest,quoteDigest:quote.digest,callDigest:quote.operations[0]!.callDigest,authorizationDigest};
 const admissionDigest=gasDigest(facts);
 const archiveEnvelope={schemaVersion:1,contractSetDigest,firstProvider:'first',secondProvider:'second',
  operation:{nonce:'7',paymaster},report:{...facts,digest:admissionDigest,status:'BASE_SIGNED_WALLET_STATE_PREREQUISITES_MET',
   entryPointValidationVerified:false,bundlerAdmissionVerified:false,submitted:false}};
 const proofBytes=Buffer.from(JSON.stringify({...archiveEnvelope,pricing:{walletActionDigest,feeBasisDigest}}));
 const expectedProofSha256=sha(proofBytes);
 const request={authority,bundler,reservation:{quote,authorizationDigest,feeBasisDigest,walletActionDigest},
  recovery:{proofBytes,expectedProofSha256,fromBlock:'11',throughBlock:'12',
   first:{sourceId:'first',endpoint:'https://first.example/'},second:{sourceId:'second',endpoint:'https://second.example/'},
   binding:{status:'HOSTED_BASE_WALLET_BINDING_RECORDED',reportSha256:expectedProofSha256,admissionDigest,
    executionRef,archiveVersion:'fixture-private-version',broadcastAuthorized:false,financialExecutionEnabled:false}}};
 const event={address:entryPoint,transactionHash:tx,blockHash:hash(12),blockNumber:'0xc',logIndex:'0x2',removed:false,
  topics:[userOperationEventTopic,userOperationHash,addrWord(quote.ownerRef),addrWord(paymaster)],
  data:'0x'+[7,1,700,150].map(v=>hash(v).slice(2)).join('')};
 const prior={...event,logIndex:'0x1',topics:['0xbb47ee3e183a558b1a2ff0874b079f3fc5478b7454eacf2bfc5af2ff5878f972'],data:'0x'};
 const fetchImplementation:typeof fetch=async(url,init)=>{
  const {id,method,params}=JSON.parse(String(init?.body));
  let result;
  switch(method){
   case 'eth_chainId': result='0x2105'; break;
   case 'eth_getBlockByNumber': {
    const n=params[0]==='finalized'?15:Number(BigInt(params[0]));
    result={number:quantity(n),hash:hash(n),timestamp:quantity(900+n)};
    break;
   }
   case 'eth_getLogs': result=[event]; break;
   case 'eth_getTransactionReceipt':
    assert.deepEqual(params,[tx]);
    result={transactionHash:tx,blockHash:hash(12),blockNumber:'0xc',type:'0x2',status:'0x1',from:feePolicy.relayer,to:entryPoint,
     gasUsed:'0xc8',effectiveGasPrice:'0x5',l1Fee:'0x64',logs:[prior,event]};
    break;
   case 'eth_getCode':
    assert.deepEqual(params[1],{blockHash:hash(12),requireCanonical:true});
    result=String(url).includes('second')&&badHistoricalCode?'0x61':'0x60';
    break;
   case 'eth_call': result=hash(20); break;
   default: assert.fail('Unexpected wallet gas observation method');
  }
  return Response.json({jsonrpc:'2.0',result,id});
 };
 let badHistoricalCode=false;
 const identity=(login:string)=>({db:'orio_base_ledger',login,effective:login,tls:true,primary:true});
 const connectRead=async()=>({release(){},async query(sql:string){
  if(sql.startsWith('SELECT current_database'))return {rows:[identity('orio_base_wallet_dispatch_reader')]};
  if(sql.includes('read_hosted_base_wallet_settlement_quote'))return {rows:[{reservation:{quote,authorizationDigest}}]};
  if(sql.includes('read_hosted_base_wallet_dispatch'))return {rows:[{receipt:{status:'WALLET_DISPATCH_ATTEMPT_RECORDED',executionRef,
   admissionDigest,signedRequestDigest,bundlerScopeDigest,claimedAtMs:'912001',expiresAtMs:'920000',submissionObserved:false,
   retryAuthorized:false}}]};
  assert(['BEGIN READ ONLY','ROLLBACK'].includes(sql));
  return {rows:[]};
 }});
 const projection=await previewRecoveredHostedWalletGas(request,{connect:connectRead,fetchImplementation});
 assert.equal(projection.projection.chargeUnits,'700');
 assert.equal(projection.closureEvidence.command.nativeTransactionHash,tx);
 assert.equal(projection.closureEvidence.command.finalizedBlockHash,hash(12));
 const bucket='orio-base-wallet-admission-720232346199-useast1',versionId=request.recovery.binding.archiveVersion;
 const encryptionKeyArn='arn:aws:kms:us-east-1:720232346199:key/11111111-1111-1111-1111-111111111111';
 const archiveScope={bucket,encryptionKeyArn,contractSetDigest,firstProvider:'first',secondProvider:'second'};
 function archived(bytes:Buffer,changedVersion=false){
  const sha256=sha(bytes);
  const archiveClient={async send(command:{input:Record<string,unknown>}){
   assert.deepEqual(command.input,{Bucket:bucket,ExpectedBucketOwner:'720232346199',Key:'proof/'+sha256+'.json',
    VersionId:versionId,ChecksumMode:'ENABLED'});
   return {$metadata:{httpStatusCode:200},VersionId:changedVersion?'other-version':versionId,
    ServerSideEncryption:'aws:kms',SSEKMSKeyId:encryptionKeyArn,ChecksumType:'FULL_OBJECT',
    ChecksumSHA256:Buffer.from(sha256,'hex').toString('base64'),ContentLength:bytes.length,ContentType:'application/json',
    Body:{async *[Symbol.asyncIterator](){yield bytes;}}};
  }};
  const recovery={...request.recovery,binding:{...request.recovery.binding,reportSha256:sha256}};
  return {input:{recovery,reference:{sha256,bytes:bytes.length,versionId},archiveScope,authority,bundler},archiveClient};
 }
 const retained=archived(proofBytes);
 let loadedProof:Buffer|undefined;
 const loaded=await withHostedBaseWalletGasEvidence(retained.input,{connectRead,archiveClient:retained.archiveClient},
  async(bound:typeof request)=>{
   loadedProof=bound.recovery.proofBytes;
   return previewRecoveredHostedWalletGas(bound,{connect:connectRead,fetchImplementation});
  });
 assert.deepEqual(loaded,projection);
 assert(loadedProof?.every(byte=>byte===0));
 const rejectVersion=archived(proofBytes,true);
 await assert.rejects(withHostedBaseWalletGasEvidence(rejectVersion.input,
  {connectRead:async()=>assert.fail('Changed object version reached the database'),archiveClient:rejectVersion.archiveClient},
  async()=>assert.fail('Unverified input reached staging')),/version.*differs/);
 const legacy=archived(Buffer.from(JSON.stringify(archiveEnvelope)));
 assert.equal(await withHostedBaseWalletGasEvidence({...legacy.input,legacyPricing:{walletActionDigest,feeBasisDigest}},
  {connectRead,archiveClient:legacy.archiveClient},async(bound:typeof request)=>bound.reservation.quote.digest),quote.digest);
 await assert.rejects(withHostedBaseWalletGasEvidence({...legacy.input,legacyPricing:{walletActionDigest,feeBasisDigest:'1'.repeat(64)}},
  {connectRead,archiveClient:legacy.archiveClient},async()=>assert.fail('Changed pricing reached staging')),/differs from the committed quote/);
 const target={databaseHost:'orio-base-ledger-prod.abc123.us-east-1.rds.amazonaws.com',databaseResourceId:'db-EXAMPLE1',
  functionVersionArn:'arn:aws:lambda:us-east-1:720232346199:function:orio-base-wallet-gas-stage-prod:1',codeSha256:'c'.repeat(64)};
 const keys=generateKeyPairSync('ed25519'),trustKey=Buffer.from(keys.publicKey.export({type:'spki',format:'pem'}));
 const now=1_800_000_000_000,body={evidenceDigest:gasDigest(projection.closureEvidence),issuedAt:now,expiresAt:now+60_000};
 const bytes=walletGasClosureApprovalBytes(target,body),signature=sign(null,bytes,keys.privateKey);
 const approval={...body,signature:signature.toString('base64')};
 const approvalDigest=sha(Buffer.concat([bytes,signature]));
 const calls:string[]=[];
 const connectStage=async()=>({release(){calls.push('RELEASE');},async query(sql:string,parameters?:string[]){
  calls.push(sql.split(' ',1)[0]!);
  if(sql.startsWith('SELECT current_database'))return {rows:[identity('orio_base_wallet_gas_stager')]};
  if(sql.includes('stage_hosted_wallet_close')){
   assert.deepEqual(JSON.parse(parameters![0]!),{...projection.closureEvidence.command,approvalDigest,expiresAtMs:String(body.expiresAt)});
   return {rows:[{digest:approvalDigest}]};
  }
  return {rows:[],command:sql};
 }});
 const options={target,trustKey,trustKeySha256:sha(trustKey),connectRead,connectStage,fetchImplementation,clock:()=>now};
 assert.deepEqual(await stageHostedWalletGasClosure({...request,approval},options),
  {status:'HOSTED_BASE_WALLET_GAS_COMMAND_STAGED',approvalDigest,ledgerPosted:false});
 assert.deepEqual(calls,['BEGIN','SELECT','SELECT','COMMIT','RELEASE']);
 calls.length=0;
 await assert.rejects(stageHostedWalletGasClosure({...request,approval:{...approval,evidenceDigest:'f'.repeat(64)}},options),/signature/);
 const wrongBody={...body,evidenceDigest:'e'.repeat(64)};
 const wrongApproval={...wrongBody,signature:sign(null,walletGasClosureApprovalBytes(target,wrongBody),keys.privateKey).toString('base64')};
 await assert.rejects(stageHostedWalletGasClosure({...request,approval:wrongApproval},options),/differs from the finalized projection/);
 badHistoricalCode=true;
 await assert.rejects(stageHostedWalletGasClosure({...request,approval},options),/runtime differs at the finalized block/);
 assert.deepEqual(calls,[]);

 const keyArn='arn:aws:kms:us-east-1:720232346199:key/01876123-d123-4567-89ab-123456789abc';
 const keyMetadata={KeyId:keyArn,KeySpec:'ECC_NIST_EDWARDS25519',KeyUsage:'SIGN_VERIFY',SigningAlgorithms:['ED25519_SHA_512'],
  PublicKey:keys.publicKey.export({format:'der',type:'spki'})};
 const kmsCalls:string[]=[];
 let wrongPublicKey=false,wrongSignature=false;
 const transport={async request(action:string,parameters:{KeyId:string;Message:Buffer;SigningAlgorithm:string;MessageType:string}){
  assert.equal(parameters.KeyId,keyArn);
  kmsCalls.push(action);
  if(action==='GetPublicKey')return {...keyMetadata,PublicKey:wrongPublicKey?Buffer.alloc(44):keyMetadata.PublicKey};
  assert.equal(action,'Sign');
  assert.equal(parameters.SigningAlgorithm,'ED25519_SHA_512');
  assert.equal(parameters.MessageType,'RAW');
  assert.deepEqual(parameters.Message,walletGasClosureApprovalBytes(target,{...body,expiresAt:now+300_000}));
  return {KeyId:keyArn,SigningAlgorithm:'ED25519_SHA_512',
   Signature:wrongSignature?Buffer.alloc(64):sign(null,parameters.Message,keys.privateKey)};
 }};
 const issuer={...options,keyArn,transport,approvalIssuanceEnabled:true};
 await assert.rejects(issueHostedWalletGasClosureApproval(request,{...issuer,approvalIssuanceEnabled:false}),/disabled/);
 await assert.rejects(issueHostedWalletGasClosureApproval(request,issuer),/runtime differs at the finalized block/);
 assert.deepEqual(kmsCalls,[]);
 badHistoricalCode=false;
 const issued=await withHostedBaseWalletGasEvidence(retained.input,{connectRead,archiveClient:retained.archiveClient},
  async(bound:typeof request)=>issueHostedWalletGasClosureApproval(bound,issuer));
 assert.deepEqual(kmsCalls,['GetPublicKey','Sign']);
 assert.equal(issued.approval.evidenceDigest,body.evidenceDigest);
 assert.equal(issued.approval.expiresAt,now+300_000);
 assert.equal(issued.ledgerPosted,false);
 const issuedDigest=sha(Buffer.concat([walletGasClosureApprovalBytes(target,issued.approval),
  Buffer.from(issued.approval.signature,'base64')]));
 let commitTag='COMMIT';
 const stageIssued=async()=>({release(){},async query(sql:string){
  if(sql.startsWith('SELECT current_database'))return {rows:[identity('orio_base_wallet_gas_stager')]};
  if(sql.includes('stage_hosted_wallet_close'))return {rows:[{digest:issuedDigest}]};
  return {rows:[],command:sql==='COMMIT'?commitTag:sql};
 }});
 const staged=await withHostedBaseWalletGasEvidence(retained.input,{connectRead,archiveClient:retained.archiveClient},
  async(bound:typeof request)=>stageHostedWalletGasClosure({...bound,approval:issued.approval},{...options,connectStage:stageIssued}));
 assert.equal(staged.approvalDigest,issuedDigest);
 wrongPublicKey=true;
 await assert.rejects(issueHostedWalletGasClosureApproval(request,issuer),/approval unavailable/);
 assert.deepEqual(kmsCalls.slice(2),['GetPublicKey']);
 wrongPublicKey=false;
 wrongSignature=true;
 await assert.rejects(issueHostedWalletGasClosureApproval(request,issuer),/approval unavailable/);
 assert.deepEqual(kmsCalls.slice(3),['GetPublicKey','Sign']);

 wrongSignature=false;
 const issuerVersion='arn:aws:lambda:us-east-1:720232346199:function:orio-base-wallet-gas-approval-prod:3';
 const fixed={...options,authority,archiveScope,first:request.recovery.first,second:request.recovery.second,bundler};
 const evidence={reference:retained.input.reference,binding:request.recovery.binding,fromBlock:'11',throughBlock:'12'};
 const issueEvent={action:'issue-wallet-gas-approval',evidence};
 const stageEvent={action:'stage-wallet-gas-approval',evidence,approval:issued.approval};
 const issuerPorts={connectRead,archiveClient:retained.archiveClient,transport,fetchImplementation,clock:()=>now};
 const stagePorts={connectRead,connectStage:stageIssued,archiveClient:retained.archiveClient,fetchImplementation,clock:()=>now};
 const issuerContext={invokedFunctionArn:issuerVersion},stageContext={invokedFunctionArn:target.functionVersionArn};
 const reject={ok:false,error:'WALLET_GAS_PRIVATE_ACTION_REJECTED'};
 const pausedIssuer=createWalletGasApprovalIssuerHandler({...fixed,keyArn,versionArn:issuerVersion},issuerPorts);
 const liveFixtureIssuer=createWalletGasApprovalIssuerHandler({...fixed,keyArn,versionArn:issuerVersion,enabled:true},issuerPorts);
 const liveFixtureStager=createWalletGasApprovalStagerHandler({...fixed,versionArn:target.functionVersionArn,enabled:true},stagePorts);
 const beforeKms=kmsCalls.length;
 assert.deepEqual(await pausedIssuer(issueEvent,issuerContext),reject);
 assert.deepEqual(await liveFixtureIssuer(issueEvent,{invokedFunctionArn:issuerVersion.replace(':3',':$LATEST')}),reject);
 assert.deepEqual(await liveFixtureIssuer({...issueEvent,transport:{endpoint:'https://other.example/'}},issuerContext),reject);
 assert.deepEqual(await liveFixtureIssuer({...issueEvent,evidence:{...evidence,throughBlock:'211'}},issuerContext),reject);
 assert.deepEqual(await liveFixtureStager(stageEvent,issuerContext),reject);
 assert.equal(kmsCalls.length,beforeKms);
 assert.deepEqual(await liveFixtureIssuer(issueEvent,issuerContext),{ok:true,...issued});
 assert.deepEqual(kmsCalls.slice(beforeKms),['GetPublicKey','Sign']);
 assert.deepEqual(await liveFixtureStager(stageEvent,stageContext),
  {ok:true,status:'HOSTED_BASE_WALLET_GAS_COMMAND_STAGED',approvalDigest:issuedDigest,ledgerPosted:false});
 commitTag='ROLLBACK';
 assert.deepEqual(await liveFixtureStager(stageEvent,stageContext),reject);
 assert.deepEqual(kmsCalls.slice(beforeKms),['GetPublicKey','Sign']);
});

test('production ledger installation pins a finalized historical launch and a distinct current signed scope without writing',async()=>{
 const {input,p}=await admittedFixture();
 const result=await verifyBaseLedgerAdmission(input);
 assert.equal(result.authorizationId,p.authorizationId);
 assert.equal(result.scope.functionVersionArn,p.functionVersionArn);
 assert.deepEqual(result.cursor,{blockNumber:'11',logIndex:'2',blockHash:hash(11)});
 assert.equal(result.legalEvidence.termsVersion,'fixture-v1');
 assert.equal(result.legalEvidence.documentDigests.terms,sha(input.legalDocuments.terms));
 assert.equal(result.recoveryEvidence.databaseResourceId,p.databaseResourceId);
 assert.equal(result.recoveryEvidence.documentDigests.audit,sha(input.recoveryDocuments.audit));
 assert.equal(result.awsReadbackRequired,true);
 assert.equal(result.authorizationConsumed,false);
 assert.equal(result.ledgerPosted,false);
 assert.equal(result.financialExecutionEnabled,false);
});
test('installation binds the exact restored source and rejects a drill completed after activation',async()=>{
 const {input,p,signed}=await admittedFixture();
 const first={sourceId:input.first.sourceId,request:async()=>assert.fail('No chain reads expected')};
 await assert.rejects(verifyBaseLedgerAdmission({...input,first,permit:signed({...p,databaseResourceId:'db-OTHERINSTANCE'})}),
  /differs from the approved restore drill source/);
 await assert.rejects(verifyBaseLedgerAdmission({...input,first,recoveryDocuments:{...input.recoveryDocuments,
  teardown:Buffer.concat([input.recoveryDocuments.teardown,Buffer.from(' ')])}}),/completed production ledger restore drill/);
 const late=await admittedFixture(915000);
 await assert.rejects(verifyBaseLedgerAdmission(late.input),/completed after the finalized launch/);
});
test('installation refuses changed customer rights or absent legal evidence before chain observation',async()=>{
 const {input}=await admittedFixture();
 const first={sourceId:input.first.sourceId,request:async()=>assert.fail('No chain reads expected')};
 for(const role of Object.keys(input.legalDocuments) as (keyof typeof input.legalDocuments)[]){
  const legalDocuments={...input.legalDocuments,[role]:Buffer.concat([input.legalDocuments[role],Buffer.from('\n')])};
  await assert.rejects(verifyBaseLedgerAdmission({...input,first,legalDocuments}),/exact adopted terms/);
 }
 await assert.rejects(verifyBaseLedgerAdmission({...input,first,gateEvidence:{...input.gateEvidence,legal:null}}),/signed launch legal manifest/);
});
function awsFixture(p:BaseLedgerAdmission,concurrency=0){
 return {
  observedAt:960000,identity:{Account:'720232346199'},
  rds:{DBInstances:[{DBInstanceArn:p.databaseArn,DbiResourceId:p.databaseResourceId,Engine:'postgres',
   DBInstanceStatus:'available',DBName:p.databaseName,PubliclyAccessible:false,StorageEncrypted:true,IAMDatabaseAuthenticationEnabled:true,
   Endpoint:{Address:p.databaseHost,Port:5432},DBSubnetGroup:{VpcId:'vpc-123abcde'}}]},
  function:{FunctionArn:p.functionVersionArn,CodeSha256:p.codeSha256Base64,Role:p.executionRoleArn,State:'Active',LastUpdateStatus:'Successful',
   VpcConfig:{VpcId:'vpc-123abcde',SubnetIds:['subnet-123abcde'],SecurityGroupIds:['sg-123abcde']},Environment:{Variables:{
    ORIO_LEDGER_MODE:'BASE_LEDGER_PAUSED',ORIO_DATABASE_HOST:p.databaseHost,ORIO_DATABASE_NAME:p.databaseName,
    ORIO_DATABASE_USER:p.databaseLogin,ORIO_LEDGER_INSTALL_AUTHORIZATION_ID:p.authorizationId,
   }}},concurrency:{ReservedConcurrentExecutions:concurrency},
 };
}
test('paused readback requires the exact physical RDS identity, immutable Lambda and zero concurrency',async()=>{
 const {input,p}=await admittedFixture(),admission=await verifyBaseLedgerAdmission(input);
 const readback=awsFixture(p);
 const result=verifyPausedBaseLedgerAwsReadback(admission,readback,960001);
 const configuration={...readback.function,Version:p.functionVersionArn.split(':').at(-1),Runtime:'nodejs24.x',Handler:'src/base-ledger-writer-lambda-entry.handler',
  EnvironmentKeys:Object.keys(readback.function.Environment.Variables)};
 const calls:string[]=[];
 const inspect=(service:string,method:string,...args:string[])=>{
  calls.push(`${service}:${method}`);
  if(service==='sts')return readback.identity;
  if(service==='rds')return readback.rds;
  if(method==='get-function-concurrency')return readback.concurrency;
  assert.equal(args[args.indexOf('--qualifier')+1],configuration.Version);
  return configuration;
 };
 assert.deepEqual(collectPausedBaseLedgerAwsReadback(inspect,p,()=>readback.observedAt),readback);
 assert.deepEqual(calls,['sts:get-caller-identity','rds:describe-db-instances','lambda:get-function-configuration','lambda:get-function-concurrency']);
 assert.throws(()=>collectPausedBaseLedgerAwsReadback(()=>({Account:'710096437887'}),p,()=>960001),/Unexpected AWS account/);
 assert.throws(()=>collectRunningBaseLedgerAwsReadback(inspect,p,()=>960001),/running worker/);
 assert.deepEqual(collectRunningBaseLedgerAwsReadback((service,method,...args)=>method==='get-function-concurrency'
  ?{ReservedConcurrentExecutions:1}:inspect(service,method,...args),p,()=>readback.observedAt),awsFixture(p,1));
 assert.throws(()=>collectPausedBaseLedgerAwsReadback((service,method,...args)=>method==='get-function-configuration'
  ? {...configuration,EnvironmentKeys:[...configuration.EnvironmentKeys,'PGPASSWORD']}
  : inspect(service,method,...args),p,()=>960001),/environment key set/);
 assert.equal(result.status,'PAUSED_BASE_LEDGER_TARGET_MATCHED');
 assert.equal(result.policyAuditRequired,true);
 assert.equal(result.authorizationConsumed,false);
 const readbackBytes=Buffer.from(JSON.stringify(readback));
 const plan=prepareBaseLedgerInstallCommand(admission,readbackBytes,sha(readbackBytes),960001);
 assert.equal(plan.command.installer,'orio_base_ledger_install_worker');
 assert.equal(plan.command.readbackDigest,sha(readbackBytes));
 assert.equal(plan.command.deploymentId,deployment.id);
 assert.equal(plan.command.activationBlock,'11');
 assert.equal(plan.command.initialState.supplyAtoms,'0');
 assert.equal(plan.command.readbackObservedAtMs,readback.observedAt);
 assert.equal(plan.command.issuedAtMs,p.issuedAt);
 assert.equal(plan.command.expiresAtMs,p.expiresAt);
 assert.equal(plan.installationAuthorizedByTool,false);
 assert.throws(()=>prepareBaseLedgerInstallCommand(admission,readbackBytes,'d'.repeat(64),960001),/archive changed/);
 const evidence=prepareBaseLedgerWriterEvidence(admission,input.activationArchiveBytes,input.runtimeManifest);
 assert.equal(evidence.authorizationId,p.authorizationId);
 assert.equal(evidence.firstProvider,p.providers[0]);
 assert.equal(evidence.secondProvider,p.providers[1]);
 assert.deepEqual(Buffer.from(evidence.activationArchiveBase64,'base64'),input.activationArchiveBytes);
 assert.deepEqual(Buffer.from(evidence.runtimeManifestBase64,'base64'),input.runtimeManifest);
 assert.throws(()=>prepareBaseLedgerWriterEvidence(admission,Buffer.concat([input.activationArchiveBytes,Buffer.from('\n')]),input.runtimeManifest),/evidence bytes differ/);
 for(const corrupt of [
  (r:typeof readback)=>{r.rds.DBInstances[0]!.DbiResourceId='db-RESTORECOPY';},
  (r:typeof readback)=>{r.rds.DBInstances[0]!.PubliclyAccessible=true;},
  (r:typeof readback)=>{r.rds.DBInstances[0]!.DBSubnetGroup.VpcId='vpc-ffff0000';},
  (r:typeof readback)=>{r.function.Role+='-other';},
  (r:typeof readback)=>{r.function.CodeSha256=Buffer.alloc(32,2).toString('base64');},
  (r:typeof readback)=>{r.function.Environment.Variables.ORIO_LEDGER_INSTALL_AUTHORIZATION_ID='c'.repeat(64);},
  (r:typeof readback)=>{Object.assign(r.function.Environment.Variables,{PGPASSWORD:'synthetic-rejected'});},
  (r:typeof readback)=>{r.concurrency.ReservedConcurrentExecutions=1;},
 ]){
  const changed=structuredClone(readback);corrupt(changed);
  assert.throws(()=>verifyPausedBaseLedgerAwsReadback(admission,changed,960001),/signed scope|paused worker/);
 }
 assert.throws(()=>verifyPausedBaseLedgerAwsReadback(admission,readback,965000),/permit expired/);
});
test('opening captures only the exact running writer and zero-liability ledger at the committed finalized cursor',async()=>{
 const {input,p}=await admittedFixture(911000,hash(0)),admission=await verifyBaseLedgerAdmission(input);
 const initialReadbackDigest=sha(Buffer.from('reviewed installation AWS readback'));
 const endOfBlock=((1n<<256n)-1n).toString(),asset=`erc20:8453:${deployment.master}`;
 const frame={configuration:admission.configuration,state:initialMonetaryState(asset,'autonomous:fixed-master',6),
  block_number:'15',log_index:endOfBlock,version:'0',pending_units:'0',company_units:'0',
  receipt:{status:'HOSTED_BASE_LEDGER_INSTALL_RECORDED',authorizationId:admission.authorizationId,
   authorizationDigest:admission.authorizationDigest,readbackDigest:initialReadbackDigest,installedAtMs:'959999',financialExecutionEnabled:false},
  activation_archive_sha256:admission.activationArchiveSha256,runtime_manifest_sha256:admission.contractSetDigest,
  first_provider:p.providers[0],second_provider:p.providers[1]};
 const scope={...input,admission,initialReadbackDigest,runningAwsReadback:awsFixture(p,1)};
 const payload={schemaVersion:1,idempotencyKey:'company-treasury:test',externalRef:'fixture-deposit',postings:[]};
 const request_text=JSON.stringify(payload),request_hash=sha(Buffer.from(request_text)),accounts_text='[]';
 const header={sequence:'1',previousHash:'0'.repeat(64),requestHash:request_hash,accountsHash:sha(Buffer.from(accounts_text))};
 const header_text=JSON.stringify(header),event_hash=sha(Buffer.from(header_text));
 const journal={sequence:'1',payload,idempotency_key:payload.idempotencyKey,external_ref:payload.externalRef,header,
  event_hash,request_text,request_hash,header_text,accounts_text,account_snapshot:[]};
 const audit=(changes:{tls?:boolean;frame?:Partial<typeof frame>;hash?:string;clean?:boolean;ledgerHash?:string;noGas?:boolean}={})=>{
  const statements:string[]=[];
  const query=async(sql:string)=>{
   statements.push(sql);
   if(sql.includes('current_database() AS db'))return {rows:[{db:'orio_base_ledger',owner:true,tls:changes.tls??true,standby:false}]};
   if(sql.includes('base_install_receipts'))return {rows:[{...frame,...changes.frame}]};
   if(sql.includes("proof->>'blockHash' AS hash"))return {rows:[{hash:changes.hash??hash(15)}]};
   if(sql.includes('AS closed'))return {rows:[{closed:changes.clean??true}]};
   if(sql.includes("current_setting('transaction_read_only')"))return {rows:[{read_only:'on',isolation:'repeatable read'}]};
   if(sql.includes('base_company_credit_commands'))return {rows:changes.noGas?[]:[{authorization_id:'a'.repeat(64),
    evidence_digest:'b'.repeat(64),deposit_wei:'100',journal_sequence:'1',event_hash}]};
   if(sql.includes('FROM orio_ledger.journals'))return {rows:[journal]};
   if(sql.includes('FROM orio_ledger.outbox'))return {rows:[{journal_sequence:'1'}]};
   if(sql.includes('FROM orio_ledger.chain_head'))return {rows:[{sequence:'1',event_hash:changes.ledgerHash??event_hash}]};
   return {rows:[]};
  };
  const connect=async()=>({query,release:()=>statements.push('RELEASE')} as unknown as PoolClient);
  return {connect,statements};
 };
 const valid=audit();
 const result=await observeHostedBaseLedgerOpening({...scope,connect:valid.connect});
 assert.deepEqual(result.cursor,{blockNumber:'15',blockHash:hash(15),timestamp:'915',logIndex:endOfBlock});
 assert.equal(result.ledgerHead.sequence,'1');
 assert.equal(result.gasTreasury.depositWei,'100');
 assert.equal(result.writerVersionArn,p.functionVersionArn);
 assert.equal(result.financialExecutionEnabled,false);
 assert.equal(valid.statements[0],'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
 assert.deepEqual(valid.statements.slice(-2),['ROLLBACK','RELEASE']);
 for(const [changes,error] of [
  [{tls:false},/TLS session/],[{frame:{log_index:'2'}},/completed the common/],
  [{frame:{receipt:{...frame.receipt,readbackDigest:'f'.repeat(64)}}},/installation receipt/],
  [{hash:hash(19)},/canonical empty-range/],[{clean:false},/monetary activity/],
  [{ledgerHash:'f'.repeat(64)},/journal integrity/],[{noGas:true},/lacks its exact segregated/],
 ] as const){
  const invalid=audit(changes);
  await assert.rejects(observeHostedBaseLedgerOpening({...scope,connect:invalid.connect}),error);
  assert.deepEqual(invalid.statements.slice(-2),['ROLLBACK','RELEASE']);
 }
 const connect=async()=>assert.fail('Do not connect outside the approved closed state');
 await assert.rejects(observeHostedBaseLedgerOpening({...scope,connect,runningAwsReadback:awsFixture(p)}),/running worker/);
 const alreadyOpened=fixture({approvalSetDigest:p.approvalSetDigest,expiry:950});
 await assert.rejects(observeHostedBaseLedgerOpening({...scope,connect,first:alreadyOpened.first,second:alreadyOpened.second}),/committed and closed/);
 const mismatchedGas=fixture({approvalSetDigest:p.approvalSetDigest,openingEvidenceDigest:hash(0),differentGasDeposit:true});
 await assert.rejects(observeHostedBaseLedgerOpening({...scope,connect,first:mismatchedGas.first,second:mismatchedGas.second}),/providers disagree/);
});
test('ledger installation denies modified package, mutable ARN, other database, wrong approval, revoked signer and expiry',async()=>{
 const {input,p,signed,authority,writerKeys}=await admittedFixture();
 let unexpectedRpc=0;
 const guarded={...input,first:{sourceId:input.first.sourceId,async request(){unexpectedRpc++;throw Error('Untrusted request');}}};
 await assert.rejects(verifyBaseLedgerAdmission({...guarded,permit:{...input.permit,payload:{...p,
  codeSha256Base64:Buffer.alloc(32,2).toString('base64')}}}),/signature/);
 assert.equal(unexpectedRpc,0);
 for(const fields of [{functionVersionArn:p.functionVersionArn.replace(/4$/,'$LATEST')},
   {databaseHost:'existing-production.abc123.us-east-1.rds.amazonaws.com'},{databaseName:'orio_control'},
   {expiresAt:p.issuedAt+86_400_001}])
  await assert.rejects(verifyBaseLedgerAdmission({...input,permit:signed({...p,...fields})}),/Invalid or expired/);
 await assert.rejects(verifyBaseLedgerAdmission({...input,permit:signed({...p,finalizedActivationDigest:'c'.repeat(64)})}),/does not match/);
 await assert.rejects(verifyBaseLedgerAdmission({...input,expectedWriterTrustDigest:'d'.repeat(64)}),/Untrusted installation/);
 const wrongRole=authority(writerKeys,'writer-owner',['legal']);
 await assert.rejects(verifyBaseLedgerAdmission({...input,writerTrustBytes:wrongRole,expectedWriterTrustDigest:sha(wrongRole),
  permit:signed({...p,writerTrustDigest:sha(wrongRole)})}),/No authorized/);
 const revoked=Buffer.from(input.writerTrustBytes.toString().replace('"revoked":false','"revoked":true'));
 await assert.rejects(verifyBaseLedgerAdmission({...input,writerTrustBytes:revoked,expectedWriterTrustDigest:sha(revoked),
  permit:signed({...p,writerTrustDigest:sha(revoked)})}),/No authorized/);
 await assert.rejects(verifyBaseLedgerAdmission({...input,approvals:input.approvals.slice(1)}),/Exact public launch approvals/);
 await assert.rejects(verifyBaseLedgerAdmission({...input,activationArchiveBytes:Buffer.concat([input.activationArchiveBytes,Buffer.from('\n')])}),/Untrusted activation archive/);
 let reads=0;
 await assert.rejects(verifyBaseLedgerAdmission({...input,clock:()=>reads++===0?960000:965000}),/expired during verification/);
});
