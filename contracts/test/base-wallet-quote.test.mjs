import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync,sign as signApproval } from 'node:crypto';
import { Readable } from 'node:stream';
import { S3Client } from '@aws-sdk/client-s3';
import { Interface,Transaction,Wallet,id,keccak256,sha256 } from 'ethers';
import { baseAutonomousWallet } from '../sdk/autonomous-wallet.mjs';
import { prepareBaseWalletAction,quoteBaseWalletAction,prepareReservedBaseWalletPermit } from '../sdk/base-wallet-quote.mjs';
import { bindBaseWalletFeeBasis } from '../../services/control-foundation/src/base-network-fees.ts';
import { HttpsBaseWalletSimulationReader } from '../../services/control-foundation/src/chain-rpc.ts';
import { simulateReservedBaseWalletCalls } from '../sdk/base-wallet-call-simulation.mjs';
import { baseAccountAuthorizationHash,basePackedUserOperationHash,verifySignedBaseWalletOperation } from '../sdk/base-wallet-signed-operation.mjs';
import { attachGasConsents } from '../sdk/gas-permit.mjs';
import { bindHostedBaseWalletAdmission,prepareHostedBaseWalletAdmission,retainHostedBaseWalletAdmission,
 verifyBaseWalletReadyForBundlerCheck } from '../sdk/base-wallet-live-admission.mjs';
import { verifyBaseWalletBundlerEstimate } from '../sdk/base-wallet-bundler-estimate.mjs';
import { dispatchAuthorizedHostedBaseWalletOperation,rehearseHostedBaseWalletDispatchSender } from '../sdk/base-wallet-dispatch-sender.mjs';
import { consumeHostedBaseWalletDispatchAttempt,prepareHostedBaseWalletDispatch }
 from '../sdk/base-wallet-dispatch-preparation.mjs';
import { observePimlicoBaseWalletFees } from '../sdk/base-wallet-pimlico-fees.mjs';
import { prepareUnsignedCompanyBaseBundle,verifySignedCompanyBaseBundleSubmission } from '../sdk/base-company-bundle-submission.mjs';
import { bindCompanyBaseBundleQuote } from '../../services/control-foundation/src/base-company-bundle-fees.ts';
import { observeCompanyBaseBundleLiquidity } from '../sdk/base-company-bundle-liquidity.mjs';
import { rehearseProtectedCompanyBundleSigning } from '../sdk/base-company-bundle-protected-signing.mjs';
import { companyBundleSigningApprovalBytes } from '../../services/control-foundation/src/company-bundle-signing-approval.ts';
import { fixtureKeyArn,kmsFixtureClient } from './helpers/kms-signing-fixture.mjs';
import { companyBundleArchiveAuthorizationBytes,companyBundleArchiveWriteAuthorizationBytes,storeVersionedCompanyBaseBundleArchive,
 verifyVersionedCompanyBaseBundleSubmission } from '../sdk/base-company-bundle-archive-store.mjs';
import { inspectHostedBaseWalletDispatchSession } from '../../services/control-foundation/src/base-wallet-dispatch-access.ts';
import { gasDigest } from '../../services/control-foundation/src/gas-policy.ts';

test('dispatch access inspection uses a read-only transaction and rejects excess privileges',async()=>{
 const role='orio_base_wallet_dispatch_worker';
 const calls=[];
 const connect=(change={})=>async()=>({async query(sql){
  calls.push(sql);
  if(sql.startsWith('SELECT current_database'))return {rows:[{db:'orio_base_ledger',login:role,effective:role,tls:true,primary:true}]};
  if(sql.startsWith('SELECT'))return {rows:[{claim:true,read_attempt:true,bind:false,create_schema_objects:false,elevated:false,direct_table_access:false,...change}]};
  return {command:sql};
 },release(){calls.push('release');}});
 assert.deepEqual(await inspectHostedBaseWalletDispatchSession(connect()),{status:'HOSTED_BASE_WALLET_DISPATCH_ACCESS_VERIFIED',
  claimExecuted:false,submitted:false,financialExecutionEnabled:false});
 assert.equal(calls[0],'BEGIN READ ONLY');
 assert.deepEqual(calls.slice(-2),['ROLLBACK','release']);
 for(const change of [{claim:false},{read_attempt:false},{bind:true},{direct_table_access:true},{create_schema_objects:true},{elevated:true}]){
  await assert.rejects(inspectHostedBaseWalletDispatchSession(connect(change)),/unexpected permissions/);
  assert.deepEqual(calls.slice(-2),['ROLLBACK','release']);
 }
});

const address=n=>'0x'+n.toString(16).padStart(40,'0');
const native='0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const entryPoint='0x4337084d9e255ff0702461cf8895ce9e3b5ff108';
const roles={controller:address(1),currency:address(2),'reserve-vault':address(3),
 master:native,'withdrawal-claims':address(5),'entry-point':entryPoint,paymaster:address(7),'wallet-factory':address(8)};
const verified={configuration:{chainId:'8453',controller:roles.controller,currency:roles.currency,vault:roles['reserve-vault'],
 master:roles.master,claims:roles['withdrawal-claims']},runtime:{status:'VERIFIED_LISTED_RUNTIME_ONLY',chainId:'8453',
 contractSetDigest:'a'.repeat(64),blockHash:id('synthetic finalized block'),blockNumber:'10',blockTimestamp:String(Date.parse('2026-11-28T21:40:00Z')/1000),
 contracts:Object.entries(roles).map(([role,address])=>({role,address,runtimeSha256:sha256('0x6000').slice(2)}))},
 approvalSetDigest:id('synthetic launch commitment'),openingEvidenceDigest:id('synthetic issuance opening')};
const batchAbi=new Interface(['function executeBatch((address target,uint256 value,bytes data)[] calls)']);
const tokenAbi=new Interface(['function approve(address,uint256)','function transfer(address,uint256)']);
const controllerAbi=new Interface(['function purchase(bytes32,uint256,uint256,uint256)']);
const owner=address(10),input={requestId:id('purchase-1'),version:'0',grossMasterUnits:'1000000',minimumAtoms:'989000000000000000'};
const now='2026-11-28T22:00:05.000Z';
const usd=10n**36n;
const purchaseState={chainId:'8453',contractSetDigest:verified.runtime.contractSetDigest,blockHash:verified.runtime.blockHash,
 stateVersion:'0',phase:'0',activeEpoch:'0',supplyAtoms:'0',referencePriceUsd36:String(usd),masterUsd36:String(usd),
 roundingUsd54:'0',reserveMasterUnits:'0'};
function fixture(phase='PURCHASE',params=input){
 const action=prepareBaseWalletAction(verified,owner,phase,params);
 const estimate={...action,operationId:'bundled-operation:1',estimatedAt:'2026-11-28T22:00:00.000Z',
  expiresAt:'2026-11-28T22:01:00.000Z',feeObservation:{status:'UNFINALIZED_PRICE_ESTIMATE_ONLY',chainId:'8453',
   oracle:'0x420000000000000000000000000000000000000f',blockNumber:'1',blockHash:id('pricing'),
   blockTimestamp:String(Date.parse('2026-11-28T22:00:00Z')/1000),baseFeeWei:'100000',l1FeeWei:'20000000000',
   operatorFeeWei:'0',unsignedBundleBytes:'2048',outerGasLimit:'1500000',sources:['one','two']},
  feePolicy:{bundleOperationCount:1,executionGasLimit:'1200000',preVerificationGas:'50000',maxFeePerGasWei:'1000000',
   maxPriorityFeePerGasWei:'100000',bufferBps:10000,policyDigest:'1'.repeat(64),coverageDigest:'2'.repeat(64),attribution:{mode:'SEPARATE'}}};
 return {verified,account:owner,phase,input:params,estimate,purchaseState,charge:{transactionId:'wallet-flow:1',paymentAsset:`erc20:8453:${native}`,
  paymentKind:'STABLECOIN',paymentMethod:'PREPAID',rate:{unitsNumerator:'3',weiDenominator:'1000000000',evidenceDigest:'b'.repeat(64)}},now};
}

test('Base purchase plans one bounded quote for the exact approval and purchase calls',()=>{
 const f=fixture(),result=quoteBaseWalletAction(f);
 assert.equal(result.status,'UNSIGNED_BASE_WALLET_QUOTE');
 assert.equal(result.submitted,false);
 assert.equal(result.ledgerReserved,false);
 assert.equal(result.purchase.expectedMintAtoms,'990000000000000000');
 assert.equal(result.purchase.minimumGrossMasterUnits,'2');
 assert.equal(result.quote.actionDigest,bindBaseWalletFeeBasis(result.walletActionDigest,result.feeBasisDigest));
 assert.notEqual(result.walletActionDigest,result.action.actionDigest);
 const [calls]=batchAbi.decodeFunctionData('executeBatch',result.action.callData);
 assert.equal(calls.length,2);
 assert.equal(calls[0].target.toLowerCase(),native);
 assert.deepEqual([...tokenAbi.decodeFunctionData('approve',calls[0].data)],[roles['reserve-vault'],1000000n]);
 assert.deepEqual([...controllerAbi.decodeFunctionData('purchase',calls[1].data)],[input.requestId,0n,1000000n,989000000000000000n]);
 assert.equal(result.quote.operations.length,1);
 assert.equal(result.quote.operations[0].callDigest,sha256(result.action.callData).slice(2));
 assert.equal(result.quote.maximumNetworkWei,'1220000000000');
 assert.equal(result.quote.maximumPaymentUnits,'3660');
 const operation={sender:owner,nonce:'0',initCode:'0x',callData:result.action.callData,
  accountGasLimits:'0x'+(400000n).toString(16).padStart(32,'0')+(300000n).toString(16).padStart(32,'0'),
  preVerificationGas:'50000',gasFees:'0x'+(100000n).toString(16).padStart(32,'0')+(1000000n).toString(16).padStart(32,'0'),
  paymasterAndData:roles.paymaster+'0'.repeat(64)};
 const reservation={quote:result.quote,reserveReceipt:{sequence:'1',requestHash:'b'.repeat(64),eventHash:'c'.repeat(64)}};
 const permit=prepareReservedBaseWalletPermit(f,reservation,operation,'1');
 assert.equal(permit.domain.chainId,'8453');
 assert.equal(permit.domain.verifyingContract.toLowerCase(),roles.paymaster);
 assert.equal(permit.permit.maximumPaymentUnits,result.quote.maximumPaymentUnits);
 assert.throws(()=>prepareReservedBaseWalletPermit(f,reservation,{...operation,initCode:'0x01'},'1'),/existing wallet/);
 assert.throws(()=>prepareReservedBaseWalletPermit(f,reservation,{...operation,preVerificationGas:'49999'},'1'),/fee fields/);
 assert.throws(()=>prepareReservedBaseWalletPermit(f,reservation,{...operation,paymasterAndData:address(99)+'0'.repeat(64)},'1'),/Wrong paymaster/);
 assert.throws(()=>prepareReservedBaseWalletPermit(f,{...reservation,quote:{...reservation.quote,digest:'0'.repeat(64)}},operation,'1'),/committed quote/);
 const included=quoteBaseWalletAction({...f,estimate:{...f.estimate,feePolicy:{...f.estimate.feePolicy,
  attribution:{mode:'ENTRYPOINT_INCLUSIVE',includedL1Wei:'20000000000',includedOperatorWei:'0'}}}});
 assert.equal(included.quote.operations[0].l1DataFeeCapWei,'0');
 assert.equal(included.quote.maximumNetworkWei,'1200000000000');
 assert.notEqual(included.quote.actionDigest,result.quote.actionDigest);
});

test('a Pimlico quote commits the fresh provider, tier and fees before customer authorization',async()=>{
 const plain=fixture();
 const epoch=Date.parse(plain.estimate.estimatedAt);
 const selected={sourceId:'pimlico-example',endpoint:'https://api.pimlico.io/v2/8453/rpc',pimlicoFeeTier:'standard'};
 const methods=[];
 const transports={clock:()=>epoch,async fetchImplementation(url,init){
  assert.equal(url,selected.endpoint);
  const {method,params}=JSON.parse(init.body);
  assert.deepEqual(params,[]);
  methods.push(method);
  const result={eth_chainId:'0x2105',eth_supportedEntryPoints:[entryPoint],
   pimlico_getUserOperationGasPrice:{standard:{maxFeePerGas:'0x100',maxPriorityFeePerGas:'0x2'},
    fast:{maxFeePerGas:'0x100000',maxPriorityFeePerGas:'0x1'}}}[method];
  assert(result);
  return Response.json({jsonrpc:'2.0',id:1,result});
 }};
 const observation=await observePimlicoBaseWalletFees(selected,transports);
 const quoted={...plain,estimate:{...plain.estimate,pimlicoFeeObservation:observation}};
 const plainQuote=quoteBaseWalletAction(plain);
 const bound=quoteBaseWalletAction(quoted);
 assert.notEqual(bound.quote.digest,plainQuote.quote.digest);
 assert.equal(bound.quote.maximumPaymentUnits,plainQuote.quote.maximumPaymentUnits);
 assert.deepEqual(methods,['eth_chainId','eth_supportedEntryPoints','pimlico_getUserOperationGasPrice']);
 assert.throws(()=>quoteBaseWalletAction({...quoted,estimate:{...quoted.estimate,
  pimlicoFeeObservation:{...observation,tier:'slow'}}}),/Invalid or expired Pimlico/);
 const expensive=await observePimlicoBaseWalletFees({...selected,pimlicoFeeTier:'fast'},transports);
 assert.throws(()=>quoteBaseWalletAction({...quoted,estimate:{...quoted.estimate,
  pimlicoFeeObservation:expensive}}),/exceeds the proposed fee limits/);
 const stale=await observePimlicoBaseWalletFees(selected,{...transports,clock:()=>epoch-10_000});
 assert.throws(()=>quoteBaseWalletAction({...quoted,estimate:{...quoted.estimate,
  pimlicoFeeObservation:stale}}),/Invalid or expired Pimlico/);
 await assert.rejects(verifyBaseWalletBundlerEstimate({quoteInput:quoted},{...selected,pimlicoFeeTier:'fast'}),/authorized quote fee basis/);
});

test('wallet rejects unfunded, stale, pending and too-small reopening purchases before gas consent',()=>{
 const state={...purchaseState,phase:'3',referencePriceUsd36:String(usd+7_920_000n*10n**48n),
  roundingUsd54:String(10n**48n),reserveMasterUnits:'1'};
 const low=fixture('PURCHASE',{...input,grossMasterUnits:'8000001',minimumAtoms:'1'});
 assert.throws(()=>quoteBaseWalletAction({...low,purchaseState:state}),/minimum gross units: 8000002/);
 const exact=fixture('PURCHASE',{...low.input,grossMasterUnits:'8000002'});
 const accepted=quoteBaseWalletAction({...exact,purchaseState:state});
 assert.equal(accepted.purchase.expectedMintAtoms,'1');
 assert.equal(accepted.purchase.minimumGrossMasterUnits,'8000002');
 for(const patch of [{stateVersion:'1'},{blockHash:id('other checkpoint')},{activeEpoch:'3'},{phase:'2'}])
  assert.throws(()=>quoteBaseWalletAction({...exact,purchaseState:{...state,...patch}}),/matching open monetary state/);
 assert.throws(()=>quoteBaseWalletAction({...exact,purchaseState:{...state,reserveMasterUnits:'0'}}),/impaired/);
 assert.throws(()=>quoteBaseWalletAction({...exact,purchaseState:undefined}),/matching open monetary state/);
 const changed=quoteBaseWalletAction({...exact,purchaseState:{...state,referencePriceUsd36:String(2n*usd+7_920_000n*10n**48n)}});
 assert.notEqual(changed.quote.digest,accepted.quote.digest);
});

test('ordinary quote prices holder appreciation before new minting and keeps gas separate',()=>{
 const f=fixture(),supply=990n*10n**18n;
 const current={...purchaseState,phase:'1',supplyAtoms:String(supply),reserveMasterUnits:'990000000'};
 const {purchase,quote}=quoteBaseWalletAction({...f,purchaseState:current});
 const appreciated=usd+8000n*10n**48n/supply;
 assert.equal(purchase.postFeeReferencePriceUsd36,String(appreciated));
 assert.equal(purchase.expectedMintAtoms,String(990000n*10n**48n/appreciated));
 assert.equal(purchase.minimumGrossMasterUnits,null);
 assert.equal(purchase.conversionFeeUnits,'10000');
 assert.equal(purchase.companyFeeUnits,'2000');
 assert.equal(quote.maximumPaymentUnits,'3660');
});

test('changed wallet, release, calls, estimate, or prepaid method cannot be quoted',()=>{
 const f=fixture();
 for(const mutation of [
  {account:address(17)}, {input:{...input,grossMasterUnits:'2000000'}},
  {verified:{...verified,approvalSetDigest:id('another approval set')}},
  {verified:{...verified,openingEvidenceDigest:id('another hosted opening evidence digest')}},
  {estimate:{...f.estimate,paymaster:address(99)}},{estimate:{...f.estimate,callDigest:'0'.repeat(64)}},
 ])assert.throws(()=>quoteBaseWalletAction({...f,...mutation}),/exact wallet operation/);
 assert.throws(()=>quoteBaseWalletAction({...f,charge:{...f.charge,paymentMethod:'ADDITIONAL_BALANCE'}}),/prepaid/);
 assert.throws(()=>quoteBaseWalletAction({...f,now:f.estimate.expiresAt}),/expire/);
 assert.throws(()=>quoteBaseWalletAction({...f,verified:{...verified,runtime:{...verified.runtime,blockTimestamp:'1000'}}}),/checkpoint/);
 assert.throws(()=>baseAutonomousWallet({...verified,approvalSetDigest:'0x'+'0'.repeat(64)}),/launch required/);
 assert.throws(()=>baseAutonomousWallet({...verified,openingEvidenceDigest:'0x'+'0'.repeat(64)}),/launch required/);
});

test('redemption admission must use the authenticated owner and each lifecycle phase has its own digest',()=>{
 const wallet=baseAutonomousWallet(verified);
 const consent=wallet.withdrawal({requestId:id('withdrawal'),epochId:'1',owner,recipient:owner,atoms:'1',
  minimumPayout:'1',nonce:'1',deadline:'180'},{origin:'0',period:'60',now:'1'});
 assert.equal(consent.domain.chainId,'8453');
 const args={consent,signature:'0x0102'};
 const admission=quoteBaseWalletAction(fixture('REDEMPTION_ADMISSION',args));
 assert.equal(admission.quote.action,'REDEMPTION');
 assert.throws(()=>prepareBaseWalletAction(verified,address(99),'REDEMPTION_ADMISSION',args),/authenticated wallet/);
 const claim=quoteBaseWalletAction(fixture('REDEMPTION_CLAIM',{recipient:owner}));
 const settle=quoteBaseWalletAction(fixture('REDEMPTION_SETTLEMENT',{}));
 assert.equal(new Set([admission.action.actionDigest,claim.action.actionDigest,settle.action.actionDigest]).size,3);
 const transfer=quoteBaseWalletAction(fixture('TRANSFER',{recipient:address(11),atoms:'1'}));
 assert.equal(transfer.quote.action,'TRANSFER');
 assert.equal(transfer.action.bundledCalls,1);
 assert.equal(transfer.quote.operations.length,1);
});

test('fresh simulation uses the exact authorized wallet call and rejects stale, mismatched or failed reads',async()=>{
 const f=fixture(),{quote,action}=quoteBaseWalletAction(f);
 const userOperation={sender:owner,nonce:'0',initCode:'0x',callData:action.callData,
  accountGasLimits:'0x'+(400000n).toString(16).padStart(32,'0')+(300000n).toString(16).padStart(32,'0'),
  preVerificationGas:'50000',gasFees:'0x'+(100000n).toString(16).padStart(32,'0')+(1000000n).toString(16).padStart(32,'0'),
  paymasterAndData:roles.paymaster+'0'.repeat(64)};
 const reservation={quote,reserveReceipt:{sequence:'1',requestHash:'b'.repeat(64),eventHash:'c'.repeat(64)}};
 const memory={quoteInput:f,reservation,userOperation,revision:'1',clock:()=>Date.parse(now),
  first:{sourceId:'first',endpoint:'https://one.example/'},second:{sourceId:'second',endpoint:'https://two.example/'},
  expectedWalletRuntimeHash:keccak256('0x6000')};
 const pinned=id('fresh simulation head');
 const validBlock={number:'0x15',hash:pinned,timestamp:'0x'+BigInt(Date.parse(now)/1000).toString(16)};
 const observed=[];
 const readers=option=>(config,act)=>new HttpsBaseWalletSimulationReader(config,act,async(url,request)=>{
  assert.equal(request.method,'POST');
  const {method,params}=JSON.parse(request.body);
  observed.push([url,method]);
  let result;
  if(method==='eth_chainId')result='0x2105';
  else if(method==='eth_getBlockByNumber'){
   assert.ok(params[0]==='latest'||params[0]===validBlock.number);
   result={...validBlock,...(option==='stale'?{timestamp:'0x1'}:{}),
    ...(option==='split'&&config.sourceId==='second'?{hash:id('divergent canonical anchor')}: {})};
  }else if(method==='eth_getCode')result=option==='different-wallet'?'0x6001':'0x6000';
  else{
   assert.equal(method,'eth_call');
   assert.deepEqual(params[0],{from:entryPoint,to:owner,data:action.callData,gas:'0x493e0'});
   assert.equal(params[1].requireCanonical,true);
   result=option==='revert'?'0x01':'0x';
  }
  return Response.json({jsonrpc:'2.0',id:1,result});
 });
 const accepted=await simulateReservedBaseWalletCalls(memory,readers());
 assert.equal(accepted.status,'BASE_WALLET_CALLS_SIMULATED_ONLY');
 assert.equal(accepted.quoteDigest,quote.digest);
 assert.equal(accepted.operationDigest,prepareReservedBaseWalletPermit(f,reservation,userOperation,'1').value.operationDigest);
 assert.equal(accepted.callDigest,action.callDigest);
 assert.equal(accepted.entryPointValidationVerified,false);
 assert.equal(accepted.submitted,false);
 assert.equal(observed.filter(([,method])=>method==='eth_call').length,2);
 await assert.rejects(simulateReservedBaseWalletCalls(memory,readers('stale')),/stale/);
 await assert.rejects(simulateReservedBaseWalletCalls(memory,readers('split')),/disagrees/);
 await assert.rejects(simulateReservedBaseWalletCalls(memory,readers('different-wallet')),/runtime differs/);
 await assert.rejects(simulateReservedBaseWalletCalls(memory,readers('revert')),/did not return/);
 await assert.rejects(simulateReservedBaseWalletCalls({...memory,
  userOperation:{...userOperation,callData:'0x34fcd5be00'}},()=>assert.fail('contacted provider for unapproved call')),/call differs from quoted digest/i);
});

function signedWalletFixture(f){
 const quoted=quoteBaseWalletAction(f),{quote,action}=quoted;
 const customer=new Wallet('0x'+'5a'.repeat(32)),signer=new Wallet('0x'+'6a'.repeat(32));
 const authorization={wallet:owner,owner:customer.address.toLowerCase(),ownerRevision:'2',ownerKind:'EOA',
  treasurySigner:signer.address.toLowerCase(),treasurySignerKind:'EOA',paymasterRevision:'1',recoveryPending:false};
 const operation={sender:owner,nonce:'9',initCode:'0x',callData:action.callData,
  accountGasLimits:'0x'+(400000n).toString(16).padStart(32,'0')+(300000n).toString(16).padStart(32,'0'),
  preVerificationGas:'50000',gasFees:'0x'+(100000n).toString(16).padStart(32,'0')+(1000000n).toString(16).padStart(32,'0'),
  paymasterAndData:roles.paymaster+(100000n).toString(16).padStart(32,'0')+(50000n).toString(16).padStart(32,'0'),signature:'0x'};
 const reservation={quote,reserveReceipt:{sequence:'1',requestHash:'b'.repeat(64),eventHash:'c'.repeat(64)}};
 const material=prepareReservedBaseWalletPermit(f,reservation,operation,authorization.paymasterRevision);
 const userConsent=customer.signingKey.sign(baseAccountAuthorizationHash(owner,authorization.ownerRevision,material.digest)).serialized;
 const operatorConsent=signer.signingKey.sign(material.digest).serialized;
 operation.paymasterAndData=attachGasConsents(material,userConsent,operatorConsent);
 const hash=basePackedUserOperationHash(operation);
 operation.signature=customer.signingKey.sign(baseAccountAuthorizationHash(owner,authorization.ownerRevision,hash)).serialized;
 const args={quoteInput:f,reservation:{...reservation,authorizationDigest:'d'.repeat(64)},operation,authorization};
 return {args,quote,quoted,operation,authorization,userConsent,material,hash,customer,signer};
}

test('company relayer verifies the archived native signature against the exact quote and signed UserOperation',async t=>{
 const relayer=new Wallet('0x'+'7a'.repeat(32)),other=new Wallet('0x'+'8a'.repeat(32));
 const f=fixture();
 f.companyRelayer=relayer.address.toLowerCase();
 f.estimate.feeObservation.outerGasLimit='1200000';
 const {args,quoted,operation,hash}=signedWalletFixture(f);
 assert.equal(quoted.quote.actionDigest,bindCompanyBaseBundleQuote(quoted.walletActionDigest,quoted.feeBasisDigest,f.companyRelayer));
 assert.throws(()=>quoteBaseWalletAction({...f,companyRelayer:owner}),/Invalid company relayer/);
 const clock=()=>Date.parse(now);
 const draft=prepareUnsignedCompanyBaseBundle({...args,relayerNonce:'29'},clock);
 assert.equal(draft.userOperationHash,hash);
 assert.equal(draft.relayer,f.companyRelayer);
 const unsigned=Transaction.from(draft.unsignedType2);
 const method=new Interface(['function handleOps((address,uint256,bytes,bytes,bytes32,uint256,bytes32,bytes,bytes)[],address)']);
 const [operations,beneficiary]=method.decodeFunctionData('handleOps',unsigned.data);
 assert.equal(beneficiary.toLowerCase(),f.companyRelayer);
 assert.equal(operations.length,1);
 assert.equal(operations[0][8],operation.signature);
 assert.equal(unsigned.gasLimit,1200000n);
 assert.equal(unsigned.unsignedHash,draft.signingDigest);
 const sign=async(wallet,mutate={})=>wallet.signTransaction({...unsigned.toJSON(),...mutate});
 const raw=await sign(relayer);
 const pack=(signedTransaction,override={})=>{
  const draftBytes=Buffer.from(JSON.stringify({...draft,...override}));
  const archiveBytes=Buffer.from(JSON.stringify({schemaVersion:1,preparationDigest:draft.preparationDigest,signedTransaction}));
  return {draftBytes,expectedDraftSha256:sha256(draftBytes).slice(2),archiveBytes,expectedArchiveSha256:sha256(archiveBytes).slice(2)};
 };
 const proof=verifySignedCompanyBaseBundleSubmission(pack(raw),clock);
 assert.equal(proof.transactionHash,Transaction.from(raw).hash);
 assert.equal(proof.bundleCalldataSha256,sha256(unsigned.data).slice(2));
 assert.equal(proof.signedEnvelopeDigest,draft.signedEnvelopeDigest);
 assert.equal(proof.broadcastAuthorized,false);
 assert.ok(!JSON.stringify(proof).includes(raw));
 assert.ok(!JSON.stringify(proof).includes(unsigned.unsignedSerialized));
 assert.throws(()=>verifySignedCompanyBaseBundleSubmission({...pack(raw),expectedArchiveSha256:'f'.repeat(64)},clock),/pinned archive/);
 assert.throws(()=>verifySignedCompanyBaseBundleSubmission(pack(raw,{relayerNonce:'30'}),clock),/trusted draft/);
 assert.throws(()=>verifySignedCompanyBaseBundleSubmission(pack(raw),()=>Date.parse(quoted.quote.expiresAt)),/submission window/);
 for(const signed of [await sign(other),await sign(relayer,{nonce:30}),await sign(relayer,{maxFeePerGas:1000001n})])
  assert.throws(()=>verifySignedCompanyBaseBundleSubmission(pack(signed),clock),/signature or signed transaction/);
 assert.throws(()=>prepareUnsignedCompanyBaseBundle({...args,relayerNonce:'0',
  quoteInput:{...f,estimate:{...f.estimate,feeObservation:{...f.estimate.feeObservation,outerGasLimit:'1100000'}}}},clock),
  /committed quote/);
 const overGas=structuredClone(f);
 overGas.estimate.feeObservation.outerGasLimit='1300000';
 assert.throws(()=>prepareUnsignedCompanyBaseBundle({...signedWalletFixture(overGas).args,relayerNonce:'29'},clock),
  /outer gas limit exceeds/);
 const belowSize=structuredClone(f);
 belowSize.estimate.feeObservation.unsignedBundleBytes=String((operation.callData.length-2)/2+1);
 assert.throws(()=>prepareUnsignedCompanyBaseBundle({...signedWalletFixture(belowSize).args,relayerNonce:'29'},clock),
  /bytes exceed/);

 await t.test('the protected broker requests only the claimed native digest and stops after an uncertain signing response',async()=>{
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  const publicKeyPem=Buffer.from(publicKey.export({format:'pem',type:'spki'})),packageSha256='f'.repeat(64);
  const trust={publicKeyPem,expectedPublicKeySha256:sha256(publicKeyPem).slice(2),expectedPackageSha256:packageSha256,
   expectedKeyArn:fixtureKeyArn,expectedRelayer:f.companyRelayer};
  const {draftBytes,expectedDraftSha256}=pack(raw);
  const fields={transactionId:draft.transactionId,quoteDigest:draft.quoteDigest,draftSha256:expectedDraftSha256,
   liquidityEvidenceDigest:'e'.repeat(64),signingDigest:draft.signingDigest,relayer:f.companyRelayer,keyArn:fixtureKeyArn,
   packageSha256,issuedAt:clock()-1000,expiresAt:clock()+1000};
  const authorized=(changes={})=>{
   const data={...fields,...changes},bytes=companyBundleSigningApprovalBytes(data);
   const signature=signApproval(null,bytes,privateKey);
   return {approval:{...data,signature:signature.toString('base64')},
    approvalDigest:sha256(Buffer.concat([bytes,signature])).slice(2)};
  };
  const {approval,approvalDigest}=authorized();
  const claimResult={status:'LOCAL_COMPANY_BUNDLE_SIGNING_CLAIM_CONSUMED',transactionId:draft.transactionId,
   approvalDigest,liquidityEvidenceDigest:fields.liquidityEvidenceDigest,signingDigest:draft.signingDigest,
   expiresAt:fields.expiresAt,claimedAt:new Date(clock()).toISOString(),broadcastAuthorized:false,signingAuthorized:false};
  const input={draftBytes,expectedDraftSha256,approval,trust};
  let used=false,requests=0;
  const claim=async a=>{
   assert.deepEqual(a,approval);
   if(used)throw Error('Company signing claim is already consumed');
   used=true;return claimResult;
  };
  const fixture=(signer=relayer,options={})=>config=>{
   assert.equal(config.region,'us-east-1');
   assert.equal(config.maxAttempts,1);
   const sdk=kmsFixtureClient(signer,()=>{
    requests+=1;
    if(options.fail)throw Error('synthetic uncertain signing response');
   });
   return {destroy(){sdk.destroy();},send(command){
    if(command.constructor.name==='SignCommand')assert.equal('0x'+Buffer.from(command.input.Message).toString('hex'),draft.signingDigest);
    return sdk.send(command);
   }};
  };
  await assert.rejects(rehearseProtectedCompanyBundleSigning({...input,approval:authorized({signingDigest:'0x'+'3'.repeat(64)}).approval},
   {clock,claim,createFixtureKmsClient:()=>assert.fail('KMS opened for a mismatched digest')}),/different draft/);
  await assert.rejects(rehearseProtectedCompanyBundleSigning(input,{clock,claim,createFixtureKmsClient:fixture(other)}),
   /KMS public key does not match/);
  assert.equal(used,false);
  await assert.rejects(rehearseProtectedCompanyBundleSigning(input,{clock,
   claim:async()=>({...claimResult,liquidityEvidenceDigest:'9'.repeat(64)}),createFixtureKmsClient:fixture()}),/unverified/);
  const ticks=[clock(),clock(),fields.expiresAt];
  await assert.rejects(rehearseProtectedCompanyBundleSigning(input,{clock:()=>ticks.shift(),
   claim:async()=>claimResult,createFixtureKmsClient:fixture()}),/unverified or expired/);
  assert.equal(requests,0);
  const signed=await rehearseProtectedCompanyBundleSigning(input,{clock,claim,createFixtureKmsClient:fixture()});
  assert.equal(signed.broadcastAuthorized,false);
  assert.equal(signed.completion.approvalDigest,approvalDigest);
  assert.equal(signed.completion.archiveSha256,signed.archiveSha256);
  assert.ok(!JSON.stringify(signed.completion).includes(raw));
  assert.equal(signed.transactionHash,proof.transactionHash);
  const confirmed=verifySignedCompanyBaseBundleSubmission({draftBytes,expectedDraftSha256,archiveBytes:signed.archiveBytes,
   expectedArchiveSha256:signed.archiveSha256},clock);
  assert.equal(confirmed.transactionHash,signed.transactionHash);
  assert.equal(signed.completion.signedNativePayloadSha256,confirmed.signedNativePayloadSha256);
  await assert.rejects(rehearseProtectedCompanyBundleSigning(input,{clock,claim,createFixtureKmsClient:fixture()}),/already consumed/);
  assert.equal(requests,1);
  used=false;
  await assert.rejects(rehearseProtectedCompanyBundleSigning(input,{clock,claim,createFixtureKmsClient:fixture(relayer,{fail:true})}),
   /claim consumed; reconcile/);
  await assert.rejects(rehearseProtectedCompanyBundleSigning(input,{clock,claim,createFixtureKmsClient:fixture()}),/already consumed/);
  assert.equal(requests,2);
 });

 await t.test('two providers verify company ETH, canonical and pending nonce, and current fee caps',async()=>{
  const first={sourceId:'one'},second={sourceId:'two'},draftInput={...args,relayerNonce:'29'};
  const hash=id('synthetic company liquidity block'),pin={blockHash:hash,requireCanonical:true};
  const number=BigInt(Math.floor(clock()/1000));
  const hex=quantity=>'0x'+quantity.toString(16),word=quantity=>'0x'+quantity.toString(16).padStart(64,'0');
  const transport=(changes={})=>(configuration,relayerAddress)=>{
   const source=configuration.sourceId;
   const header={number:'0xa',hash,timestamp:hex(number-(changes.age??0n)),baseFeePerGas:hex(changes.baseFee??100000n)};
   let pendingCalls=0;
   return {fees:{sourceId:source,async request(method,params){
    if(method==='eth_chainId')return '0x2105';
    if(method==='eth_getBlockByNumber')return header;
    assert.equal(method,'eth_call');
    assert.deepEqual(params[1],pin);
    return word(params[0].data.startsWith('0xf1c7a58b')?(changes.l1??20000000000n):0n);
   }},state:{sourceId:source,async request(method,params){
    if(method==='eth_getBlockByNumber'){assert.deepEqual(params,['0xa',false]);return header;}
    assert.equal(params[0],relayerAddress);
    if(method==='eth_getCode'){assert.deepEqual(params[1],pin);return changes.code??'0x';}
    assert.equal(method,'eth_getTransactionCount');
    if(params[1]==='pending')return hex(++pendingCalls===2&&changes.nonceShift?30n:29n);
    assert.deepEqual(params[1],pin);
    return '0x1d';
   }},balance:{sourceId:source,async request(method,params){
    assert.equal(method,'eth_getBalance');
    assert.deepEqual(params,[relayerAddress,pin]);
    return hex(changes.funding??(source==='two'?changes.secondFunding??2000000000000n:2000000000000n));
   }}};
  };
  const observe=(changes={})=>observeCompanyBaseBundleLiquidity(draftInput,first,second,{clock,makeReaders:transport(changes)});
  const {draft:checked,liquidity}=await observe();
  assert.equal(checked.preparationDigest,draft.preparationDigest);
  assert.equal(liquidity.requiredNativeWei,'1220000000000');
  assert.equal(liquidity.signingDigest,draft.signingDigest);
  assert.equal(liquidity.onChainNonceLocked,false);
  assert.equal(liquidity.signingAuthorized,false);
  for(const [changes,error] of [
   [{funding:1n},/funding or nonce/],[{code:'0xef0100'},/non-delegated/],[{secondFunding:3000000000000n},/disagree on/],
   [{nonceShift:true},/nonce or fee checkpoint changed/],[{age:16n},/expired/],
   [{l1:20000000001n},/fees exceed/],[{baseFee:999999n},/fees exceed/],
  ])await assert.rejects(observe(changes),error);
 });

 await t.test('archive PUT and GET bind encrypted versions and stop after an uncertain write',async()=>{
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  const publicKeyPem=publicKey.export({format:'pem',type:'spki'});
  const trust={publicKeyPem:Buffer.from(publicKeyPem),expectedPublicKeySha256:sha256(Buffer.from(publicKeyPem)).slice(2)};
  const scope={bucket:'orio-private-archive-test',encryptionKeyArn:'arn:aws:kms:us-east-1:720232346199:key/'+
   '00000000-0000-4000-8000-000000000001'};
  const {draftBytes,expectedDraftSha256,archiveBytes,expectedArchiveSha256}=pack(raw);
  const refs={draft:{versionId:'draft-v1',sha256:expectedDraftSha256,bytes:draftBytes.length},
   submission:{versionId:'submission-v1',sha256:expectedArchiveSha256,bytes:archiveBytes.length}};
  const manifest={...scope,transactionId:quoted.quote.transactionId,quoteDigest:quoted.quote.digest,
   preparationDigest:draft.preparationDigest,...refs,submissionVerifiedAt:clock()-1000,issuedAt:clock()-1000,expiresAt:clock()+1000};
  const approval=(changes={})=>{
   const body={...manifest,...changes};
   return {...body,signature:signApproval(null,companyBundleArchiveAuthorizationBytes(body),privateKey).toString('base64')};
  };
  const directory='protected/base/company-bundles/'+gasDigest(quoted.quote.transactionId)+'/';
  const requested=[];
  const client=(change={})=>({async send(command,options){
   assert.equal(command.constructor.name,'GetObjectCommand');
   assert.ok(options.abortSignal instanceof AbortSignal);
   const isDraft=command.input.Key.endsWith('/draft.json');
   const spec=isDraft?refs.draft:refs.submission,bytes=isDraft?draftBytes:archiveBytes;
   requested.push(command.input);
   assert.deepEqual(command.input,{Bucket:scope.bucket,ExpectedBucketOwner:'720232346199',
    Key:directory+(isDraft?'draft.json':'signed.json'),VersionId:spec.versionId,ChecksumMode:'ENABLED'});
   return {$metadata:{httpStatusCode:200},VersionId:spec.versionId,ContentLength:spec.bytes,ContentType:'application/json',
    ServerSideEncryption:'aws:kms',SSEKMSKeyId:scope.encryptionKeyArn,ChecksumType:'FULL_OBJECT',
    ChecksumSHA256:Buffer.from(spec.sha256,'hex').toString('base64'),Body:Readable.from([bytes.subarray(0,20),bytes.subarray(20)]),...change};
  }});
  const input={scope,trust,approval:approval()};
  const checked=await verifyVersionedCompanyBaseBundleSubmission(input,{clock,client:client()});
  assert.equal(checked.status,'VERSIONED_COMPANY_BUNDLE_ARCHIVE_VERIFIED');
  assert.equal(checked.verifiedSubmission.transactionHash,proof.transactionHash);
  assert.equal(checked.broadcastAuthorized,false);
  assert.ok(!JSON.stringify(checked).includes(raw));
  assert.equal(requested.length,2);
  const afterQuote=Date.parse(quoted.quote.expiresAt)+120_000;
  const historical=await verifyVersionedCompanyBaseBundleSubmission({...input,
   approval:approval({issuedAt:afterQuote-1000,expiresAt:afterQuote+1000})},{clock:()=>afterQuote,client:client()});
  assert.equal(historical.verifiedSubmission.transactionHash,proof.transactionHash);
  assert.equal(historical.submissionVerifiedAt,manifest.submissionVerifiedAt);
  assert.equal(historical.broadcastAuthorized,false);
  await assert.rejects(verifyVersionedCompanyBaseBundleSubmission({...input,
   approval:approval({issuedAt:afterQuote-1000,expiresAt:afterQuote+1000,submissionVerifiedAt:afterQuote-1000})},
  {clock:()=>afterQuote,client:client()}),/submission window/);
  const wire=[];
  const simulatedSdk=new S3Client({region:'us-east-1',maxAttempts:1,credentials:{accessKeyId:'FAKE_ARCHIVE_KEY',
   secretAccessKey:'synthetic-local-only'},requestHandler:{async handle(request){
   const draftRequest=request.path.endsWith('/draft.json');
   const spec=draftRequest?refs.draft:refs.submission,bytes=draftRequest?draftBytes:archiveBytes;
   assert.equal(request.method,'GET');
   assert.equal(request.hostname,scope.bucket+'.s3.us-east-1.amazonaws.com');
   assert.equal(request.query.versionId,spec.versionId);
   assert.equal(request.headers['x-amz-expected-bucket-owner'],'720232346199');
   assert.equal(request.headers['x-amz-checksum-mode'],'ENABLED');
   assert.ok(request.headers.authorization.startsWith('AWS4-HMAC-SHA256 '));
   wire.push(request.path);
   return {response:{statusCode:200,headers:{'content-type':'application/json','content-length':String(spec.bytes),
    'x-amz-version-id':spec.versionId,'x-amz-server-side-encryption':'aws:kms',
    'x-amz-server-side-encryption-aws-kms-key-id':scope.encryptionKeyArn,'x-amz-checksum-type':'FULL_OBJECT',
    'x-amz-checksum-sha256':Buffer.from(spec.sha256,'hex').toString('base64')},body:Readable.from([Buffer.from(bytes)])}};
  }}});
  try{
   const serialized=await verifyVersionedCompanyBaseBundleSubmission(input,{clock,client:simulatedSdk});
   assert.equal(serialized.verifiedSubmission.transactionHash,proof.transactionHash);
   assert.deepEqual(wire,['/'+directory+'draft.json','/'+directory+'signed.json']);
  }finally{simulatedSdk.destroy();}
  requested.length=0;
  await assert.rejects(verifyVersionedCompanyBaseBundleSubmission({...input,
   approval:{...input.approval,expiresAt:manifest.expiresAt+1}},{clock,client:client()}),/archive read signature/);
  await assert.rejects(verifyVersionedCompanyBaseBundleSubmission({...input,approval:approval({bucket:'different-private-archive'})},
   {clock,client:client()}),/Untrusted/);
  assert.equal(requested.length,0);
  for(const changed of [{VersionId:'current-version'},{SSEKMSKeyId:'wrong-key'},{ChecksumType:'COMPOSITE'}]){
   await assert.rejects(verifyVersionedCompanyBaseBundleSubmission(input,{clock,client:client(changed)}),/metadata differs/);
  }
  await assert.rejects(verifyVersionedCompanyBaseBundleSubmission(input,{clock,
   client:client({Body:Readable.from([Buffer.alloc(draftBytes.length)])})}),/differs from signed SHA/);
  const ticks=[clock(),manifest.expiresAt];
  await assert.rejects(verifyVersionedCompanyBaseBundleSubmission(input,{clock:()=>ticks.shift(),client:client()}),/expired/);

  const authorizedWrite=(changes={})=>{
   const {submissionVerifiedAt:_readOnly,...scope}=manifest;
   const body={...scope,draft:{sha256:expectedDraftSha256,bytes:draftBytes.length},
    submission:{sha256:expectedArchiveSha256,bytes:archiveBytes.length},...changes};
   return {...body,signature:signApproval(null,companyBundleArchiveWriteAuthorizationBytes(body),privateKey).toString('base64')};
  };
  const writeInput={scope,trust,approval:authorizedWrite(),draftBytes,archiveBytes};
  const puts=[];
  const simulatedWriter=new S3Client({region:'us-east-1',maxAttempts:1,credentials:{accessKeyId:'FAKE_ARCHIVE_KEY',
   secretAccessKey:'synthetic-local-only'},requestHandler:{async handle(request){
   const writingDraft=request.path.endsWith('/draft.json');
   const spec=writingDraft?refs.draft:refs.submission;
   assert.equal(request.method,'PUT');
   assert.equal(request.hostname,scope.bucket+'.s3.us-east-1.amazonaws.com');
   assert.equal(request.headers['if-none-match'],'*');
   assert.equal(request.headers['x-amz-expected-bucket-owner'],'720232346199');
   assert.equal(request.headers['x-amz-server-side-encryption'],'aws:kms');
   assert.equal(request.headers['x-amz-server-side-encryption-aws-kms-key-id'],scope.encryptionKeyArn);
   assert.equal(request.headers['x-amz-server-side-encryption-bucket-key-enabled'],'false');
   const sha=Buffer.from(spec.sha256,'hex').toString('base64');
   assert.equal(request.headers['x-amz-checksum-sha256'],sha);
   assert.equal(sha256(request.body).slice(2),spec.sha256);
   puts.push(request.path);
   return {response:{statusCode:200,headers:{'x-amz-version-id':spec.versionId,'x-amz-server-side-encryption':'aws:kms',
    'x-amz-server-side-encryption-aws-kms-key-id':scope.encryptionKeyArn,'x-amz-checksum-type':'FULL_OBJECT',
    'x-amz-checksum-sha256':sha},body:Readable.from([])}};
  }}});
  try{
   const written=await storeVersionedCompanyBaseBundleArchive(writeInput,{clock,client:simulatedWriter});
   assert.equal(written.status,'VERSIONED_COMPANY_BUNDLE_ARCHIVE_STORED');
   assert.deepEqual(written.versions,refs);
   assert.equal(written.submissionVerifiedAt,clock());
   assert.deepEqual(puts,['/'+directory+'draft.json','/'+directory+'signed.json']);
   assert.ok(!JSON.stringify(written).includes(raw));
  }finally{simulatedWriter.destroy();}

  const callRoles=[];
  const partialClient={async send(command){
   assert.equal(command.constructor.name,'PutObjectCommand');
   const drafting=command.input.Key.endsWith('/draft.json');
   callRoles.push(drafting?'draft':'submission');
   if(!drafting)throw Error('simulated lost response');
   return {$metadata:{httpStatusCode:200},VersionId:refs.draft.versionId,ServerSideEncryption:'aws:kms',
    SSEKMSKeyId:scope.encryptionKeyArn,ChecksumType:'FULL_OBJECT',ChecksumSHA256:Buffer.from(refs.draft.sha256,'hex').toString('base64')};
  }};
  const partial=await storeVersionedCompanyBaseBundleArchive(writeInput,{clock,client:partialClient});
  assert.equal(partial.status,'COMPANY_ARCHIVE_WRITE_RECONCILIATION_REQUIRED');
  assert.deepEqual(partial.completed,{draft:refs.draft});
  assert.equal(partial.uncertainObject,'submission');
  assert.deepEqual(callRoles,['draft','submission']);
  await assert.rejects(storeVersionedCompanyBaseBundleArchive({...writeInput,approval:input.approval},
   {clock,client:partialClient}),/Untrusted or expired/);
  await assert.rejects(storeVersionedCompanyBaseBundleArchive({...writeInput,draftBytes:Buffer.alloc(draftBytes.length)},
   {clock,client:partialClient}),/differs from the signed bytes/);
  const invalid=pack(await sign(other));
  await assert.rejects(storeVersionedCompanyBaseBundleArchive({...writeInput,archiveBytes:invalid.archiveBytes,
   approval:authorizedWrite({submission:{sha256:invalid.expectedArchiveSha256,bytes:invalid.archiveBytes.length}})},
  {clock,client:partialClient}),/signature or signed transaction/);
  assert.equal(callRoles.length,2);
  callRoles.length=0;
  const writeTicks=[clock(),clock(),manifest.expiresAt];
  const timedOut=await storeVersionedCompanyBaseBundleArchive(writeInput,{clock:()=>writeTicks.shift(),client:partialClient});
  assert.equal(timedOut.uncertainObject,null);
  assert.deepEqual(timedOut.completed,{draft:refs.draft});
  assert.deepEqual(callRoles,['draft']);
  let rejectedPuts=0;
  const conflict=await storeVersionedCompanyBaseBundleArchive(writeInput,{clock,client:{async send(){
   rejectedPuts+=1;
   throw Object.assign(Error('precondition failed'),{$metadata:{httpStatusCode:412}});
  }}});
  assert.equal(rejectedPuts,1);
  assert.equal(conflict.uncertainObject,'draft');
  assert.deepEqual(conflict.completed,{});
  const resumedInput={...writeInput,approval:authorizedWrite({retainedDraftVersion:refs.draft.versionId})};
  const resumed=await storeVersionedCompanyBaseBundleArchive(resumedInput,{clock,client:{async send(command){
   assert.equal(command.input.Key,directory+'signed.json');
   return {$metadata:{httpStatusCode:200},VersionId:refs.submission.versionId,ServerSideEncryption:'aws:kms',
    SSEKMSKeyId:scope.encryptionKeyArn,ChecksumType:'FULL_OBJECT',ChecksumSHA256:Buffer.from(refs.submission.sha256,'hex').toString('base64')};
  }}});
  assert.deepEqual(resumed.versions,refs);
  await assert.rejects(storeVersionedCompanyBaseBundleArchive({...resumedInput,
   approval:{...resumedInput.approval,retainedDraftVersion:'substituted-version'}},{clock,client:partialClient}),/write signature/);
 });
});

test('signed operation verifies separate signatures and canonical nonce, owner and paymaster state',async()=>{
 const f=fixture(),{args,quote,operation,authorization,userConsent,material,hash,customer,signer}=signedWalletFixture(f);
 const verify=input=>verifySignedBaseWalletOperation(input,()=>Date.parse(now));
 const proof=verify(args);
 assert.equal(proof.quoteDigest,quote.digest);
 assert.equal(proof.userOperationHash,hash);
 assert.equal(proof.operationDigest,material.value.operationDigest);
 assert.equal(proof.entryPointValidationVerified,false);
 assert.ok(!JSON.stringify(proof).includes(operation.signature));
 for(const changed of [
  {operation:{...operation,nonce:'10'}},
  {operation:{...operation,signature:userConsent}},
  {operation:{...operation,paymasterAndData:attachGasConsents(material,userConsent,userConsent)}},
  {operation:{...operation,paymasterAndData:operation.paymasterAndData+'00'}},
  {authorization:{...authorization,ownerRevision:'3'}},
  {authorization:{...authorization,paymasterRevision:'2'}},
  {authorization:{...authorization,recoveryPending:true}},
  {authorization:{...authorization,ownerKind:'ERC1271'}},
 ])assert.throws(()=>verify({...args,...changed}),/authority|authorities|permit bytes/);
 assert.throws(()=>verifySignedBaseWalletOperation(args,()=>Date.parse(quote.expiresAt)),/expired/);
 const bindings={...args,clock:()=>Date.parse(now),expectedWalletRuntimeHash:keccak256('0x6000'),
  first:{sourceId:'one',endpoint:'https://one.example'},second:{sourceId:'two',endpoint:'https://two.example'}};
 const block={number:'0x15',hash:id('live-admission fixture checkpoint'),timestamp:'0x'+BigInt(Date.parse(now)/1000).toString(16)};
 const views=new Interface(['function owner() view returns (address)','function ownerRevision() view returns (uint256)',
 'function ownerUsesERC1271() view returns (bool)', 'function reservationSignerUsesERC1271() view returns (bool)',
  'function pendingRecovery() view returns (address,uint48,bytes32)','function entryPoint() view returns (address)',
  'function paymaster() view returns (address)','function revision() view returns (uint64)',
  'function reservationSigner() view returns (address)','function executionEnabled() view returns (bool)',
  'function usedReservations(bytes32) view returns (bool)','function getNonce(address,uint192) view returns (uint256)',
  'function balanceOf(address) view returns (uint256)']);
 const transport=changes=>({
  makeSimulationReader(){return {chain:async()=>'0x2105',block:async()=>block,walletCode:async()=>'0x6000',simulate:async()=>'0x'};},
  makeStateReader(config){return {sourceId:config.sourceId,async request(method,params){
   if(method==='eth_chainId')return '0x2105';
   if(method==='eth_getBlockByNumber')return block;
   assert.deepEqual(params[1],{blockHash:block.hash,requireCanonical:true});
   if(method==='eth_getCode')return [authorization.owner,authorization.treasurySigner].includes(params[0])?
    (changes.code??'0x'):'0x6000';
   assert.equal(method,'eth_call');
   const decoded=views.parseTransaction({data:params[0].data});
   const values={owner:[authorization.owner],ownerRevision:[2n],pendingRecovery:[address(0),0n,'0x'+'0'.repeat(64)],
    entryPoint:[entryPoint],paymaster:[roles.paymaster],revision:[1n],reservationSigner:[authorization.treasurySigner],
    ownerUsesERC1271:[false],reservationSignerUsesERC1271:[false],
    executionEnabled:[true],usedReservations:[false],getNonce:[9n],balanceOf:[900_000_000_000n],...changes.values};
   if(decoded.name==='usedReservations')assert.equal(decoded.args[0],changes.usedReservation??proof.reservationId);
   if(decoded.name==='getNonce')assert.deepEqual([decoded.args[0].toLowerCase(),decoded.args[1]],[owner,0n]);
   return views.encodeFunctionResult(decoded.name,values[decoded.name]);
  }};}
 });
 const ready=await verifyBaseWalletReadyForBundlerCheck(bindings,transport({}));
 assert.equal(ready.requiredPrefundWei,'900000000000');
 assert.equal(ready.userOperationHash,hash);
 assert.equal(ready.status,'BASE_SIGNED_WALLET_STATE_PREREQUISITES_MET');
 assert.equal(ready.bundlerAdmissionVerified,false);
 const hosted={...bindings,quoteInput:{...bindings.quoteInput,verified:{...bindings.quoteInput.verified,
  runtime:{...bindings.quoteInput.verified.runtime,sources:['one','two']}}}};
 const noConnect=async()=>assert.fail('Unverified wallet state must not open a database connection');
 await assert.rejects(prepareHostedBaseWalletAdmission({...hosted,second:{...hosted.second,sourceId:'other'}},transport({})),/release-bound Base readers/);
 await assert.rejects(prepareHostedBaseWalletAdmission(hosted,transport({values:{usedReservations:[true]}})),/reservation has changed/);
 const preparedArchive=await prepareHostedBaseWalletAdmission(hosted,transport({}));
 assert.deepEqual(JSON.parse(preparedArchive.bytes).report,ready);
 assert(!preparedArchive.bytes.toString().includes(operation.signature));
 const scope={bucket:'orio-base-wallet-admission-720232346199-useast1',contractSetDigest:hosted.quoteInput.verified.runtime.contractSetDigest,
  firstProvider:'one',secondProvider:'two',encryptionKeyArn:'arn:aws:kms:us-east-1:720232346199:key/11111111-1111-1111-1111-111111111111'};
 const version='exact-wallet-proof-version';
 const metadata={$metadata:{httpStatusCode:200},VersionId:version,ServerSideEncryption:'aws:kms',SSEKMSKeyId:scope.encryptionKeyArn,
  ChecksumType:'FULL_OBJECT',ChecksumSHA256:Buffer.from(preparedArchive.reference.sha256,'hex').toString('base64')};
 const store=(patch={})=>({async send(command){
  assert.equal(command.input.Key,'proof/'+preparedArchive.reference.sha256+'.json');
  assert.equal(command.input.ExpectedBucketOwner,'720232346199');
  if(command.constructor.name==='PutObjectCommand'){
   assert.equal(command.input.IfNoneMatch,'*');
   assert.equal(command.input.ChecksumSHA256,metadata.ChecksumSHA256);
   assert.deepEqual(Buffer.from(command.input.Body),preparedArchive.bytes);
   return metadata;
  }
  assert.equal(command.constructor.name,'GetObjectCommand');
  assert.equal(command.input.VersionId,version);
  return {...metadata,ContentType:'application/json',ContentLength:preparedArchive.bytes.length,
   Body:{async *[Symbol.asyncIterator](){yield preparedArchive.bytes;}},...patch};
 }});
 const retained=await retainHostedBaseWalletAdmission(preparedArchive,scope,{client:store()});
 assert.equal(retained.versionId,version);
 let archiveAttempts=0;
 await assert.rejects(retainHostedBaseWalletAdmission(preparedArchive,scope,{client:{async send(){
  archiveAttempts++;throw Error('Ambiguous archive response');
 }}}),/Ambiguous archive response/);
 assert.equal(archiveAttempts,1);
 await assert.rejects(bindHostedBaseWalletAdmission(retained,scope,noConnect,{client:store({VersionId:'other-version'})}),/version.*differs/);
 await assert.rejects(bindHostedBaseWalletAdmission(retained,scope,noConnect,{client:store({ChecksumSHA256:Buffer.alloc(32).toString('base64')})}),/checksum metadata differs/);
 await assert.rejects(bindHostedBaseWalletAdmission(retained,{...scope,secondProvider:'other'},noConnect,{client:store()}),/approved Base deployment/);
 const statements=[];
 const connection=async()=>({async query(sql,parameters){
  statements.push(sql);
  if(sql.startsWith('SELECT current_database'))return {rows:[{db:'orio_base_ledger',login:'orio_base_wallet_admission_worker',
   effective:'orio_base_wallet_admission_worker',tls:true,primary:true}]};
  if(sql.includes('bind_hosted_base_wallet_admission')){
   const command=JSON.parse(parameters[0]);
   assert.equal(command.userOperationHash,hash);
   assert.equal(command.admissionDigest,ready.digest);
   assert(!JSON.stringify(command).includes(operation.signature));
   return {rows:[{receipt:{status:'HOSTED_BASE_WALLET_BINDING_RECORDED',executionRef:'eip155:8453:userop:'+hash.slice(2),
    admissionDigest:command.admissionDigest,reportSha256:command.reportSha256,archiveVersion:command.archiveVersion,
    broadcastAuthorized:false,financialExecutionEnabled:false}}]};
  }
  return {command:sql};
 },release(){statements.push('release');}});
 const hostedBinding=await bindHostedBaseWalletAdmission(retained,scope,connection,{client:store()});
 assert.equal(hostedBinding.receipt.broadcastAuthorized,false);
 assert.equal(hostedBinding.receipt.archiveVersion,version);
 assert.deepEqual(statements.slice(-2),['COMMIT','release']);
 const bundler={sourceId:'bundler',endpoint:'https://bundler.example/'};
 const methodHistory=[];
 const estimateTransport=(override={},chainId='0x2105',recommendation={maxFeePerGas:'0x10',maxPriorityFeePerGas:'0x1'},
  expectedOperation=operation)=>({...transport({}),async bundlerFetch(url,init){
  assert.equal(url,bundler.endpoint);
  assert.equal(init.redirect,'error');
  const {method,params}=JSON.parse(init.body);
  methodHistory.push(method);
  let result;
  if(method==='eth_chainId')result=chainId;
  else if(method==='eth_supportedEntryPoints')result=[entryPoint];
  else if(method==='pimlico_getUserOperationGasPrice'){
   assert.deepEqual(params,[]);
   result={standard:recommendation};
  }
  else{
   assert.equal(method,'eth_estimateUserOperationGas');
   assert.equal(params.length,2);
   assert.equal(params[1],entryPoint);
   assert.equal(params[0].sender,operation.sender);
   assert.equal(params[0].callData,operation.callData);
   assert.equal(params[0].paymasterData,'0x'+expectedOperation.paymasterAndData.slice(106));
   assert.equal(params[0].signature,'0x'+'ff'.repeat(65));
   assert(!init.body.includes(expectedOperation.signature));
   assert(!Object.hasOwn(params[0],'factory'));
   result={callGasLimit:'0x1',verificationGasLimit:'0x1',preVerificationGas:'0x1',
    paymasterVerificationGasLimit:'0x1',paymasterPostOpGasLimit:'0x0',...override};
  }
  return Response.json({jsonrpc:'2.0',id:1,result});
 }});
 const estimate=await verifyBaseWalletBundlerEstimate(bindings,bundler,estimateTransport());
 assert.equal(estimate.status,'BASE_BUNDLER_GAS_ESTIMATE_WITHIN_SIGNED_LIMITS');
 assert.equal(estimate.readinessDigest,ready.digest);
 assert.equal(estimate.userOperationHash,hash);
 assert.equal(estimate.bundlerAdmissionVerified,false);
 assert.equal(estimate.submitted,false);
 assert.deepEqual(methodHistory,['eth_chainId','eth_supportedEntryPoints','eth_estimateUserOperationGas']);
 const scopeDigest=gasDigest(['ORIO-BASE-WALLET-DISPATCH-SCOPE/v1','8453',entryPoint,
  bindings.quoteInput.verified.runtime.contractSetDigest,bundler.sourceId,bundler.endpoint,null]);
 const dispatch=await prepareHostedBaseWalletDispatch(bindings,hostedBinding.receipt,retained,bundler,scopeDigest,estimateTransport());
 assert.equal(dispatch.claim.executionRef,hostedBinding.receipt.executionRef);
 assert.equal(dispatch.claim.reportSha256,retained.sha256);
 assert.equal(dispatch.claim.signedEnvelopeDigest,ready.signedEnvelopeDigest);
 assert.match(dispatch.claim.signedRequestDigest,/^[a-f0-9]{64}$/);
 assert.equal(dispatch.broadcastAuthorized,false);
 assert(!JSON.stringify(dispatch).includes(operation.signature));
 await assert.rejects(prepareHostedBaseWalletDispatch(bindings,hostedBinding.receipt,retained,
  {...bundler,endpoint:'https://other.example/'},scopeDigest),/approved bundler/);
 await assert.rejects(prepareHostedBaseWalletDispatch(bindings,hostedBinding.receipt,{...retained,versionId:'other'},
  bundler,scopeDigest),/retained binding/);
 await assert.rejects(prepareHostedBaseWalletDispatch(bindings,{...hostedBinding.receipt,executionRef:'different'},
  retained,bundler,scopeDigest),/bound UserOperation/);
 const dispatchStatements=[];
 const dispatchRole='orio_base_wallet_dispatch_worker';
 const dispatchConnection=(commit='COMMIT',login=dispatchRole)=>async()=>({async query(sql,parameters){
  dispatchStatements.push(sql);
  if(sql.startsWith('SELECT current_database'))return {rows:[{db:'orio_base_ledger',login,effective:login,tls:true,primary:true}]};
  if(sql.includes('claim_hosted_base_wallet_dispatch')){
   assert.deepEqual(JSON.parse(parameters[0]),dispatch.claim);
   const {executionRef,signedRequestDigest,bundlerScopeDigest,expiresAtMs}=dispatch.claim;
   return {rows:[{receipt:{status:'HOSTED_BASE_WALLET_DISPATCH_ATTEMPT_CONSUMED',executionRef,signedRequestDigest,
    bundlerScopeDigest,expiresAtMs,submitted:false,financialExecutionEnabled:false}}]};
  }
  return {command:sql==='COMMIT'?commit:sql};
 },release(){dispatchStatements.push('release');}});
 const consumed=await consumeHostedBaseWalletDispatchAttempt(dispatch,dispatchConnection());
 assert.equal(consumed.receipt.signedRequestDigest,dispatch.claim.signedRequestDigest);
 assert.equal(consumed.broadcastAuthorized,false);
 assert.deepEqual(dispatchStatements.slice(-2),['COMMIT','release']);
 await assert.rejects(consumeHostedBaseWalletDispatchAttempt(dispatch,dispatchConnection('ROLLBACK')),/commit must be reconciled/);
 await assert.rejects(consumeHostedBaseWalletDispatchAttempt(dispatch,dispatchConnection('COMMIT','orio_base_wallet_admission_worker')),
  /Unexpected private hosted wallet dispatch session/);
 const contractSetDigest=bindings.quoteInput.verified.runtime.contractSetDigest;
 const sendFixture=(overrides={},target=bundler)=>rehearseHostedBaseWalletDispatchSender(
  dispatch,operation,target,contractSetDigest,{connect:dispatchConnection(),clock:bindings.clock,
   exchange:async()=>assert.fail('No wallet dispatch request expected'),...overrides});
 await assert.rejects(dispatchAuthorizedHostedBaseWalletOperation(null,null,null,null,null),/dispatch is paused/);
 const acknowledgment=()=>Response.json({jsonrpc:'2.0',id:1,result:hash});
 let posts=0;
 const accepted=await sendFixture({async exchange(url,init){
  posts++;
  assert.deepEqual(dispatchStatements.slice(-2),['COMMIT','release']);
  assert.equal(url,bundler.endpoint);
  assert.equal(init.redirect,'error');
  assert.equal(init.credentials,'omit');
  const wire=JSON.parse(init.body);
  assert.equal(wire.method,'eth_sendUserOperation');
  assert.equal(wire.params[0].signature,operation.signature);
  assert.equal(wire.params[1],entryPoint);
  assert.equal(gasDigest(['ORIO-BASE-WALLET-DISPATCH-WIRE/v1',wire.method,...wire.params]),dispatch.claim.signedRequestDigest);
  return acknowledgment();
 }});
 assert.equal(posts,1);
 assert.equal(accepted.userOperationHash,hash);
 assert.equal(accepted.submitted,true);
 assert.equal(accepted.finalized,false);
 assert.equal(accepted.ledgerPosted,false);
 assert(!JSON.stringify(accepted).includes(operation.signature));

 await assert.rejects(sendFixture({connect:dispatchConnection('ROLLBACK')}),/commit must be reconciled/);
 const expired=Number(dispatch.claim.expiresAtMs);
 const ticks=[bindings.clock(),expired];
 await assert.rejects(sendFixture({clock:()=>ticks.shift()}),/expired after the attempt was recorded/);
 await assert.rejects(sendFixture({}, {...bundler,headers:{cookie:'fixture-auth-secret'}}),/Unsupported wallet dispatch HTTP header/);
 const declined=[async()=>{throw Error('fixture response lost');},
  async()=>Response.json({jsonrpc:'2.0',id:1,result:'0x'+'c'.repeat(64)}),
  async()=>Response.redirect('https://other.example/'),async()=>new Response('x'.repeat(4097))];
 for(const respond of declined){
  let attempts=0;
  await assert.rejects(sendFixture({exchange:async()=>{attempts++;return respond();}}),/outcome is uncertain/);
  assert.equal(attempts,1);
 }
 const pimlico={...bundler,pimlicoFeeTier:'standard'};
 await assert.rejects(verifyBaseWalletBundlerEstimate(bindings,pimlico,estimateTransport()),/fee observation in the authorized quote/);
 const observation=await observePimlicoBaseWalletFees(pimlico,{clock:()=>Date.parse(f.estimate.estimatedAt),
  fetchImplementation:estimateTransport().bundlerFetch});
 const pimlicoInput={...f,estimate:{...f.estimate,pimlicoFeeObservation:observation}};
 const pimlicoQuote=quoteBaseWalletAction(pimlicoInput).quote;
 const pimlicoReservation={...bindings.reservation,quote:pimlicoQuote};
 const pimlicoOperation={...operation,paymasterAndData:operation.paymasterAndData.slice(0,106)};
 const pimlicoPermit=prepareReservedBaseWalletPermit(pimlicoInput,pimlicoReservation,pimlicoOperation,authorization.paymasterRevision);
 const pimlicoConsent=customer.signingKey.sign(baseAccountAuthorizationHash(owner,authorization.ownerRevision,pimlicoPermit.digest)).serialized;
 pimlicoOperation.paymasterAndData=attachGasConsents(pimlicoPermit,pimlicoConsent,signer.signingKey.sign(pimlicoPermit.digest).serialized);
 pimlicoOperation.signature=customer.signingKey.sign(baseAccountAuthorizationHash(owner,authorization.ownerRevision,
  basePackedUserOperationHash(pimlicoOperation))).serialized;
 const pimlicoBindings={...bindings,quoteInput:pimlicoInput,reservation:pimlicoReservation,operation:pimlicoOperation};
 const knownReservation={usedReservation:pimlicoPermit.permit.reservationId};
 const priced=await verifyBaseWalletBundlerEstimate(pimlicoBindings,pimlico,{...estimateTransport(undefined,undefined,undefined,pimlicoOperation),
  makeStateReader:transport(knownReservation).makeStateReader});
 assert.deepEqual(priced.feeRecommendation,{tier:'standard',maxFeePerGasWei:'16',maxPriorityFeePerGasWei:'1'});
 assert.deepEqual(methodHistory.slice(-2),['pimlico_getUserOperationGasPrice','eth_estimateUserOperationGas']);
 await assert.rejects(verifyBaseWalletBundlerEstimate(pimlicoBindings,pimlico,{...estimateTransport({},'0x2105',
  {maxFeePerGas:'0x100000',maxPriorityFeePerGas:'0x1'},pimlicoOperation),makeStateReader:transport(knownReservation).makeStateReader}),/signed fee limits/);
 assert.equal(methodHistory.at(-1),'pimlico_getUserOperationGasPrice');
 await assert.rejects(verifyBaseWalletBundlerEstimate(bindings,{...bundler,endpoint:'https://api.pimlico.io/v2/8453/rpc'},
  estimateTransport()),/reviewed Pimlico fee tier/);
 await assert.rejects(verifyBaseWalletBundlerEstimate(bindings,bundler,estimateTransport({callGasLimit:'0xffffffff'})),/signed callGasLimit/);
 await assert.rejects(verifyBaseWalletBundlerEstimate(bindings,bundler,estimateTransport({},'0x14a34')),/Bundler chain identity mismatch/);
 let observedTime=Date.parse(now);
 const slowBundler=estimateTransport(),fetchEstimate=slowBundler.bundlerFetch;
 slowBundler.bundlerFetch=async(url,init)=>{
  const response=await fetchEstimate(url,init);
  if(JSON.parse(init.body).method==='eth_estimateUserOperationGas')observedTime=Date.parse(quote.expiresAt);
  return response;
 };
 await assert.rejects(verifyBaseWalletBundlerEstimate({...bindings,clock:()=>observedTime},bundler,slowBundler),/outlasted the quote/);
 for(const [values,error] of [[{getNonce:[10n]},/nonce/],[{balanceOf:[899_999_999_999n]},/prefund/],
  [{usedReservations:[true]},/reservation/],[{executionEnabled:[false]},/paymaster binding/],
  [{ownerRevision:[3n]},/owner, revision/],[{ownerUsesERC1271:[true]},/signer type/],
  [{reservationSignerUsesERC1271:[true]},/signer type/],[{pendingRecovery:[address(13),19n,id('new proposal')]},/recovery/]])
  await assert.rejects(verifyBaseWalletReadyForBundlerCheck(bindings,transport({values})),error);
 await assert.rejects(verifyBaseWalletReadyForBundlerCheck(bindings,transport({code:'0x6000'})),/signer type/);
});
