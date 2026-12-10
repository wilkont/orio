import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { createBlock } from '@ethereumjs/block';
import { createTxFromRLP } from '@ethereumjs/tx';
import { runTx } from '@ethereumjs/vm';
import { AbiCoder, Interface, Transaction, TypedDataEncoder, Wallet, ZeroHash, concat, getAddress, id, keccak256, toBeHex } from 'ethers';
import { bytesToHex, createAddressFromString, hexToBytes } from '@ethereumjs/util';
import { compileAutonomousContracts } from '../scripts/compile-autonomous.mjs';
import { compileContracts } from '../scripts/compile.mjs';
import { prepareInactiveBaseDeployment } from '../scripts/prepare-base-inactive-deployment.mjs';
import { prepareBaseWalletFactory } from '../scripts/prepare-base-wallet-factory.mjs';
import { verifyBaseDeploymentPreflight } from '../scripts/verify-base-deployment-preflight.mjs';
import { baseDeploymentPermitBytes,prepareAuthorizedBaseDeployment } from '../scripts/prepare-base-deployment-authorization.mjs';
import { verifyBaseDeploymentFees } from '../scripts/verify-base-deployment-fees.mjs';
import { verifyBaseReserveOracle } from '../scripts/verify-base-reserve-oracle.mjs';
import { prepareBaseChroniclePriceDelivery } from '../scripts/prepare-base-chronicle-price-delivery.mjs';
import { verifyBaseGovernanceTransaction } from '../scripts/verify-base-governance-transaction.mjs';
import { observeBasePurchaseState,previewBasePurchase } from '../sdk/base-wallet-purchase-state.mjs';
import { prepareBaseWalletAction,prepareReservedBaseWalletPermit,quoteBaseWalletAction } from '../sdk/base-wallet-quote.mjs';
import { baseAccountAuthorizationHash,basePackedUserOperationHash } from '../sdk/base-wallet-signed-operation.mjs';
import { verifyBaseWalletReadyForBundlerCheck } from '../sdk/base-wallet-live-admission.mjs';
import { attachGasConsents } from '../sdk/gas-permit.mjs';
import { createFixture } from './helpers/vm.mjs';
import { prepareBaseActivation } from '../../services/control-foundation/src/base-launch-preflight.ts';
import { syntheticLegalBundle } from '../../services/control-foundation/test/fixtures/base-launch-legal.ts';
import { syntheticProviderBundle,syntheticPythId,syntheticStreamsId } from '../../services/control-foundation/test/fixtures/base-launch-providers.ts';
import {syntheticRecoveryBundle} from '../../services/control-foundation/test/fixtures/base-launch-recovery.ts';
import { approvalBytes, gates } from '../../services/control-foundation/src/release.ts';
import { verifyActivatedBaseDeployment,verifyObservedBaseSettlement } from '../../services/control-foundation/src/base-settlement-observer.ts';
import { rehearseBaseAccounting } from '../../services/control-foundation/src/base-shadow-accounting.ts';

const factoryFile='src/ORIOBaseLaunchController.sol',factoryName='ORIOBaseLaunchController';
const masterAddress='0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const entryPoint='0x4337084d9e255ff0702461cf8895ce9e3b5ff108';
const mockCircleImplementation='0x0000000000000000000000000000000000000c10';
const circleSlot='0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3';
const entrySource='@account-abstraction/contracts/core/EntryPoint.sol',gasSource='src/ORIOBaseGasContracts.sol';
const gasArtifacts=compileContracts(true,undefined,true);
const artifacts={...compileAutonomousContracts(true),[entrySource]:gasArtifacts[entrySource],[gasSource]:gasArtifacts[gasSource]};
const ok=result=>assert.equal(result.execResult.exceptionError,undefined,bytesToHex(result.execResult.returnValue));
const rejected=result=>assert.notEqual(result.execResult.exceptionError,undefined);
const child=(address,path,name)=>({address,api:new Interface(artifacts[path][name].abi)});
const launchArgs=(a,b,company,authority)=>[a.address,b.address,company,60,authority];
const fakeFeed=vm=>vm.deploy('test/AutonomousFixtures.sol','AutonomousTestFeed',[]);
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');

async function preflightForFixture(f,controller,a,b,currency,vault,payouts,[pythAdapter,streamsAdapter]){
 const runtime=address=>f.vm.stateManager.getCode(createAddressFromString(address));
 const entry=await f.deploy(entrySource,'EntryPoint',[]);
 const entryCode=await runtime(entry.address);
 // Disconnected VM only; the constructor-bound SenderCreator stays at its
 // fixture address. Here we use the real deposited balance and getters.
 await f.vm.stateManager.putCode(createAddressFromString(entryPoint),entryCode);
 const entryPointCodeHash=keccak256(entryCode);
 const pm=await f.deploy(gasSource,'ORIOBaseTreasuryPaymaster',[entryPointCodeHash,f.authority.address]);
 const paymasterCodeHash=keccak256(await runtime(pm.address));
 const wallet=await f.deploy(gasSource,'ORIOBaseRecoverableGasAccountFactory',[entryPointCodeHash,pm.address,paymasterCodeHash]);
 ok(await f.govern(pm,'configure',[f.sender,true,0]));
 const minimumDepositWei=10n**15n;
 const roles={'controller':controller.address,'launch-authority':f.authority.address,'master':masterAddress,
  'currency':currency.address,'reserve-vault':vault,'withdrawal-claims':payouts.address,
  'reserve-oracle':(await f.read(controller,'oracle'))[0],'settlement-locks':(await f.read(controller,'locks'))[0],
  'price-feed-first':a.address,'price-feed-second':b.address,'entry-point':entryPoint,'master-implementation':mockCircleImplementation,
  'pyth-source-adapter':pythAdapter.address,'streams-source-adapter':streamsAdapter.address,
  paymaster:pm.address,'wallet-factory':wallet.address};
 const runtimeManifest=Buffer.from(JSON.stringify({schemaVersion:1,chainId:'8453',contracts:
  await Promise.all(Object.entries(roles).map(async([role,address])=>({role,address:address.toLowerCase(),
   runtimeSha256:sha(await f.vm.stateManager.getCode(createAddressFromString(address)))})))}));
 const deployment={mode:'public-live',chainId:'8453',releaseDigest:'a'.repeat(64),projectId:'orio-spc-3-prod',contractSetDigest:sha(runtimeManifest)};
 const keys=generateKeyPairSync('ed25519'),signerId='disconnected-owner',now=Number(f.time())*1000,expiresAt=now+120_000;
 const trustRegistryBytes=Buffer.from(JSON.stringify([{id:signerId,principalId:signerId,roles:gates,
  publicKeyPem:keys.publicKey.export({type:'spki',format:'pem'}).toString(),revoked:false}]));
 const gateEvidence=Object.fromEntries(gates.map(gate=>[gate,Buffer.from('synthetic '+gate)]));
 const {legal,legalDocuments}=syntheticLegalBundle(deployment);
 const {providerDocuments,basePriceProviders}=syntheticProviderBundle(deployment,now,[a.address.toLowerCase(),b.address.toLowerCase()]);
 const {recoveryDocuments,baseLedgerRecovery}=syntheticRecoveryBundle(deployment,now);
 gateEvidence.legal=legal;
 gateEvidence.operations=Buffer.from(JSON.stringify({schemaVersion:1,basePriceProviders,baseLedgerRecovery,baseGas:{reservationSigner:f.sender.toLowerCase(),revision:'1',
  minimumDepositWei:String(minimumDepositWei),entryPointCodeHash,paymasterCodeHash},
  baseGovernance:{delaySeconds:'5',minimumDelayFloorSeconds:'5',proposers:[f.sender],executors:[f.sender],cancellers:[f.sender]}}));
 const approvals=gates.map(gate=>{
  const entry={...deployment,gate,evidenceDigest:sha(gateEvidence[gate]),signerId,issuedAt:now,expiresAt};
  return {...entry,signature:sign(null,approvalBytes(entry),keys.privateKey).toString('base64')};
 });
 const blockHash=id('disconnected launch checkpoint');
 let queue=Promise.resolve();
 const reader=sourceId=>({sourceId,async request(method,params){
  if(method==='eth_chainId')return '0x2105';
  if(method==='eth_getBlockByNumber')return {number:'0x1',hash:blockHash,timestamp:'0x'+f.time().toString(16)};
  const pin={blockHash,requireCanonical:true};
  if(method==='eth_getStorageAt'){
   assert.deepEqual(params,[masterAddress,circleSlot,pin]);
   return '0x'+mockCircleImplementation.slice(2).padStart(64,'0');
  }
  assert.deepEqual(params[1],pin);
  if(method==='eth_getCode')return bytesToHex(await f.vm.stateManager.getCode(createAddressFromString(params[0])));
  assert.equal(method,'eth_call');
  if(params[0].to===masterAddress&&(params[0].data==='0x5c975abb'||params[0].data.startsWith('0xfe575a87')))
   return '0x'+'0'.repeat(64);
  const call=queue.then(async()=>{
   const block=createBlock({header:{number:1n,timestamp:f.time(),gasLimit:30_000_000n,baseFeePerGas:7n}},{common:f.vm.common});
   const result=await f.vm.evm.runCall({to:createAddressFromString(params[0].to),caller:createAddressFromString(f.sender),
    data:hexToBytes(params[0].data),isStatic:true,skipNonceIncrement:true,block});
   assert.equal(result.execResult.exceptionError,undefined,params[0].data);
   return bytesToHex(result.execResult.returnValue);
  });
  queue=call.then(()=>{},()=>{});
  return call;
 }});
 const preflight=timelock=>prepareBaseActivation({deployment,approvals,gateEvidence,legalDocuments,providerDocuments,recoveryDocuments,trustRegistryBytes,expectedTrustDigest:sha(trustRegistryBytes),
  runtimeManifest,first:reader('fixture-one'),second:reader('fixture-two'),clock:()=>Number(f.time())*1000,timelock});
 await assert.rejects(preflight(),/Gas Treasury deposit/);
 ok(await f.call(pm,'deposit',[],f.key,minimumDepositWei));
 const draft=await preflight({stage:'schedule'});
 assert.equal(draft.gasTreasury.depositWei,String(minimumDepositWei));
 return {draft,runtimeManifest,reader,preflight,pm,wallet};
}

for(const marketData of ['Pyth','Chronicle'])test(`inactive ${marketData} deployment and factory handoffs verify in a disconnected Base VM`,async()=>{
 const f=await createFixture(artifacts,8453,false);
 const chronicle=marketData==='Chronicle';
 const fixtureFile='test/ProductionFeedFixture.sol',feedId=id(`disconnected ${marketData} feed`);
 const priceSource=chronicle?await f.deploy(fixtureFile,'ChronicleSourceFixture',[]):await f.deploy(fixtureFile,'PythCoreFixture',[feedId]);
 if(chronicle)ok(await f.call(priceSource,'setIdentity',[feedId,8]));
 const streams=await f.deploy(fixtureFile,'StreamsVerifierFixture',[]);
 const sequencer=await fakeFeed(f);
 const entry=await f.deploy(entrySource,'EntryPoint',[]);
 const token=await f.deploy('test/AutonomousFixtures.sol','AutonomousTestAsset',[]);
 const runtime=address=>f.vm.stateManager.getCode(createAddressFromString(address));
 await f.vm.stateManager.putCode(createAddressFromString(masterAddress),await runtime(token.address));
 await f.vm.stateManager.putCode(createAddressFromString(entryPoint),await runtime(entry.address));
 const signer=new Wallet(bytesToHex(f.outsiderKey)).address.toLowerCase();
 const starting=(await f.vm.stateManager.getAccount(createAddressFromString(f.sender))).nonce;
 const sourceCodeHash=keccak256(await runtime(priceSource.address));
 const config={schemaVersion:1,chainId:'8453',releaseDigest:'a'.repeat(64),sender:f.sender,startingNonce:String(starting),
  companyFeeRecipient:'0x'+'2'.repeat(40),entryPointCodeHash:keccak256(await runtime(entryPoint)),admissionSeconds:'60',
  governance:{delaySeconds:'5',proposers:[signer],executors:[signer]},
  oracle:{sequencer:sequencer.address,recoverySeconds:'3600',...(chronicle?
   {chronicle:{source:priceSource.address,sourceCodeHash,feedId,precision:'8'}}:
   {pyth:{source:priceSource.address,feedId,precision:'8',confidencePpm:'5000'}}),
   streams:{verifier:streams.address,feedId:'0x0003'+'4'.repeat(60),precision:'8'}}};
 const bytes=Buffer.from(JSON.stringify(config)),load=()=>artifacts;
 assert.throws(()=>prepareInactiveBaseDeployment(bytes,'0'.repeat(64),load),/independently supplied SHA-256/);
 for(const changed of [{...config,chainId:'84532'},{...config,startingNonce:'00'},{...config,broadcast:true},
  {...config,governance:{...config.governance,executors:['0x'+'0'.repeat(40)]}}]){
  const raw=Buffer.from(JSON.stringify(changed));
  assert.throws(()=>prepareInactiveBaseDeployment(raw,sha(raw),()=>assert.fail('Invalid input reached compilation')),/Invalid exact/);
 }
 const plan=prepareInactiveBaseDeployment(bytes,sha(bytes),load);
 assert.deepEqual(plan,prepareInactiveBaseDeployment(bytes,sha(bytes),load));
 assert.equal(plan.authorizationVerified,false);
 assert.equal(plan.nonceAndExternalDependenciesVerified,false);
 const planBytes=Buffer.from(JSON.stringify(plan));
 const externalRoles=[...Object.entries(plan.externalDependencies),['entry-point',entryPoint],
  ['master',masterAddress],['master-implementation',token.address]];
 const externalRuntimeManifest=Buffer.from(JSON.stringify({schemaVersion:1,chainId:'8453',contracts:
  await Promise.all(externalRoles.map(async ([role,address])=>({role,address,runtimeSha256:sha(await runtime(address))})))}));
 const preBlock=id('same finalized fixture before deployment'),quantity=n=>'0x'+BigInt(n).toString(16);
 const preReader=(sourceId,drift)=>({sourceId,async request(method,params){
  const target=typeof params[0]==='string'?params[0]:params[0]?.to;
  const pin={blockHash:preBlock,requireCanonical:true};
  if(method==='eth_chainId')return '0x2105';
  if(method==='eth_getBlockByNumber')return {number:'0x1',hash:preBlock,timestamp:quantity(f.time())};
  if(method==='eth_getStorageAt'){
   assert.deepEqual(params,[masterAddress,circleSlot,pin]);
   return '0x'+(drift==='proxy'?'a'.repeat(40):token.address.slice(2)).padStart(64,'0');
  }
  if(params[1]!=='pending')assert.deepEqual(params[1],pin);
  if(method==='eth_getCode')return bytesToHex(await runtime(target));
  if(method==='eth_getTransactionCount'){
   if(drift==='pending'&&params[1]==='pending'||drift==='occupied'&&target===plan.children.currency)return '0x1';
   return quantity((await f.vm.stateManager.getAccount(createAddressFromString(target)))?.nonce??0n);
  }
  assert.equal(method,'eth_call');
  if(chronicle&&target===priceSource.address){
   if(params[0].data===id('wat()').slice(0,10))return drift==='chronicle-feed'?id('other source'):feedId;
   assert.equal(params[0].data,'0x313ce567');
   return '0x'+(drift==='chronicle-precision'?'9':'8').padStart(64,'0');
  }
  assert.equal(target,masterAddress);
  return '0x'+(params[0].data==='0x313ce567'?'6':drift==='paused'?'1':'0').padStart(64,'0');
 }});
 const preInput={planBytes,expectedPlanDigest:sha(planBytes),externalRuntimeManifest,
  externalContractSetDigest:sha(externalRuntimeManifest),nowSeconds:Number(f.time()),first:preReader('first'),second:preReader('second')};
 for(const [drift,error] of [['pending',/sender nonce differs/],['occupied',/creation address is occupied/],
  ['proxy',/USDC implementation/],['paused',/USDC implementation/]])
  await assert.rejects(verifyBaseDeploymentPreflight({...preInput,second:preReader('second',drift)}),error);
 const preflight=await verifyBaseDeploymentPreflight(preInput);
 assert.equal(preflight.startingNonce,String(starting));
 assert.equal(Object.keys(preflight.predictedVacantAddresses).length,13);
 assert.equal(preflight.authorizationVerified,false);
 assert.equal(preflight.productionProvidersQualified,false);
 if(chronicle){
  assert.equal(preflight.externalDependencies['chronicle-source'],priceSource.address);
  assert.equal(plan.steps[1].contract,'ORIOChroniclePriceFeed');
  const mixed=Buffer.from(JSON.stringify({...config,oracle:{...config.oracle,
   pyth:{source:priceSource.address,feedId,precision:'8',confidencePpm:'5000'}}}));
  assert.throws(()=>prepareInactiveBaseDeployment(mixed,sha(mixed),()=>assert.fail('Mixed provider configuration reached compilation')),/Invalid exact/);
  for(const drift of ['chronicle-feed','chronicle-precision'])
   await assert.rejects(verifyBaseDeploymentPreflight({...preInput,second:preReader('second',drift)}),/Chronicle source identity/);
  const wrong=Buffer.from(JSON.stringify({...plan,oracleParameters:{...plan.oracleParameters,chronicleSourceCodeHash:id('wrong bytecode')}}));
  await assert.rejects(verifyBaseDeploymentPreflight({...preInput,planBytes:wrong,expectedPlanDigest:sha(wrong)}),/Chronicle source identity/);
 }
 const clock=()=>Number(f.time())*1000;
 const rehearsalBytes=Buffer.from(JSON.stringify({schemaVersion:1,chainId:'8453',originalPlanSha256:sha(planBytes),
  creations:plan.steps.map(step=>({role:step.role,initCodeHash:step.initCodeHash,gasUsed:'10000000'}))}));
 const financial=generateKeyPairSync('ed25519'),signerId='isolated-deployment-owner';
 const trustBytes=Buffer.from(JSON.stringify([{id:signerId,roles:['financial'],revoked:false,
  publicKeyPem:financial.publicKey.export({type:'spki',format:'pem'}).toString()}]));
 const permitData={schemaVersion:1,purpose:'BASE_INACTIVE_CONTRACT_CREATIONS',chainId:'8453',
  originalPlanSha256:sha(planBytes),externalContractSetDigest:sha(externalRuntimeManifest),releaseDigest:plan.releaseDigest,
  trustDigest:sha(trustBytes),rehearsalDigest:sha(rehearsalBytes),authorizationId:'c'.repeat(64),
  signerId,issuedAtMs:clock()-1,expiresAtMs:clock()+120000,maximumTotalFeeWei:'2000000000',
  fees:plan.steps.map(step=>({role:step.role,gasLimit:'25000000',maxFeePerGasWei:'10',maxPriorityFeePerGasWei:'2',
   maximumL1FeeWei:'100',maximumOperatorFeeWei:'100'}))};
 const signPermit=payload=>({payload,signature:sign(null,baseDeploymentPermitBytes(payload),financial.privateKey).toString('base64')});
 const resources=(sourceId,drift)=>({state:preReader(sourceId),
  balance:{sourceId,async request(method,params){
   assert.equal(method,'eth_getBalance');
   assert.deepEqual(params,[f.sender,{blockHash:preBlock,requireCanonical:true}]);
   return quantity(drift==='balance'?1n:10n**18n);
  }},
  fees:{sourceId,async request(method,params){
   if(method==='eth_chainId')return '0x2105';
   if(method==='eth_getBlockByNumber')return {number:'0x1',hash:preBlock,timestamp:quantity(f.time()),baseFeePerGas:'0x1'};
   assert.equal(method,'eth_call');
   return '0x'+(drift==='price'?'ff':'02').padStart(64,'0');
  }}});
 const authorizationInput={...preInput,clock,rehearsalBytes,trustBytes,expectedTrustDigest:sha(trustBytes),
  permit:signPermit(permitData),first:resources('first'),second:resources('second')};
 await assert.rejects(prepareAuthorizedBaseDeployment({...authorizationInput,
  permit:signPermit({...permitData,maximumTotalFeeWei:'100'})}),/fee ceilings exceed/);
 await assert.rejects(prepareAuthorizedBaseDeployment({...authorizationInput,permit:signPermit({...permitData,expiresAtMs:clock()})}),
  /exact inactive deployment spend authorization/);
 await assert.rejects(prepareAuthorizedBaseDeployment({...authorizationInput,rehearsalBytes:Buffer.from('altered')}),/rehearsal differs/);
 await assert.rejects(prepareAuthorizedBaseDeployment({...authorizationInput,second:resources('second','balance')}),/sender funding/);
 await assert.rejects(prepareAuthorizedBaseDeployment({...authorizationInput,first:resources('first','price'),second:resources('second','price')}),
  /prices exceed/);
 const authorized=await prepareAuthorizedBaseDeployment(authorizationInput);
 assert.equal(authorized.transactions.length,7);
 assert.equal(authorized.signed,false);
 assert.equal(authorized.onchainAllInFeeCap,false);
 const deployed=new Map(),gasUsed=[];
 for(const [index,step] of plan.steps.entries()){
  assert.equal(step.nonce,String(starting+BigInt(index)));
  assert.equal(step.value,'0');
  assert.equal(step.to,null);
  assert.equal(step.initCodeHash,keccak256(step.data));
  const unsigned=Transaction.from(authorized.transactions[index].unsignedType2);
  assert.equal(unsigned.data,step.data);
  assert.equal(unsigned.chainId,8453n);
  assert.equal(unsigned.nonce,Number(step.nonce));
  assert.equal(unsigned.signature,null);
  const result=await f.transact(step.data);
  ok(result);
  assert.ok(result.totalGasSpent<=BigInt(permitData.fees[index].gasLimit));
  gasUsed.push(result.totalGasSpent);
  assert.equal(result.createdAddress.toString(),step.predictedAddress);
  deployed.set(step.role,child(step.predictedAddress,step.source,step.contract));
 }
 assert.equal(plan.steps.length,7);
 const controller=deployed.get('controller'),authority=deployed.get('launch-authority'),paymaster=deployed.get('paymaster');
 assert.equal((await f.read(controller,'launchApprovalDigest'))[0],ZeroHash);
 for(const [role,getter] of Object.entries({'reserve-oracle':'oracle',currency:'currency','settlement-locks':'locks',
  'reserve-vault':'vault','withdrawal-claims':'payouts'})){
  assert.equal((await f.read(controller,getter))[0].toLowerCase(),plan.children[role]);
  assert.ok((await runtime(plan.children[role])).length>0);
 }
 assert.equal((await f.read(authority,'getRoleMember',[id('EXECUTOR_ROLE'),0]))[0].toLowerCase(),signer);
 assert.equal((await f.read(paymaster,'executionEnabled'))[0],false);
 assert.equal((await f.read(paymaster,'revision'))[0],0n);
 assert.equal((await f.read(paymaster,'getDeposit'))[0],0n);
 assert.equal((await f.read(paymaster,'owner'))[0].toLowerCase(),authority.address);
 assert.equal(plan.deferredWalletFactory.paymaster,paymaster.address);
 assert.equal(plan.deferredWalletFactory.requiresFinalizedPaymasterRuntimeHash,true);
 const transactionHashes=plan.steps.map(step=>id('local fixture receipt '+step.role));
 const blockHash=id('same finalized fixture block'),pin={blockHash,requireCanonical:true};
 const manifestRoles=[...plan.steps.map(step=>[step.role,step.predictedAddress]),...Object.entries(plan.children),['entry-point',entryPoint]];
 const runtimeManifest=Buffer.from(JSON.stringify({schemaVersion:1,chainId:'8453',contracts:
  await Promise.all(manifestRoles.map(async ([role,address])=>({role,address,runtimeSha256:sha(await runtime(address))})))}));
 const hex=n=>'0x'+BigInt(n).toString(16);
 let callQueue=Promise.resolve();
 const reader=(sourceId,drift,laterCheckpoint)=>({sourceId,async request(method,params){
  const observedBlockHash=laterCheckpoint?.hash??blockHash;
  const observedBlockNumber=laterCheckpoint?.number??1n;
  const observedPin={blockHash:observedBlockHash,requireCanonical:true};
  if(method==='eth_chainId')return '0x2105';
  if(method==='eth_getBlockByNumber')return {number:hex(observedBlockNumber),hash:observedBlockHash,timestamp:hex(f.time()+(drift==='expired'?120n:0n))};
  if(method==='eth_getTransactionReceipt'||method==='eth_getTransactionByHash'){
   const index=transactionHashes.indexOf(params[0]),step=plan.steps[index];
   assert.ok(step);
   const common={blockHash,blockNumber:'0x1',transactionIndex:hex(index),from:f.sender,to:null,type:'0x2'};
   return method==='eth_getTransactionReceipt'?{...common,status:'0x1',transactionHash:params[0],contractAddress:step.predictedAddress,
    gasUsed:hex(gasUsed[index]),effectiveGasPrice:'0x3',l1Fee:hex(drift==='l1'?101:drift==='fee-disagree'?3:2),operatorFee:'0x2'}:
    {...common,hash:params[0],nonce:hex(step.nonce),value:'0x0',input:drift==='creation'&&index===6?'0x00':step.data,
     chainId:'0x2105',accessList:[],gas:hex(permitData.fees[index].gasLimit),
     maxFeePerGas:hex(drift==='envelope'?11:permitData.fees[index].maxFeePerGasWei),
     maxPriorityFeePerGas:hex(permitData.fees[index].maxPriorityFeePerGasWei)};
  }
  if(method==='eth_getCode'){
   assert.deepEqual(params[1],observedPin);
   return bytesToHex(await runtime(params[0]));
  }
  if(method==='eth_getTransactionCount'){
   assert.ok(params[1]==='pending'||JSON.stringify(params[1])===JSON.stringify(pin));
   if(drift==='nonce'&&params[1]==='pending'||drift==='collision'&&params[0]!==f.sender)return '0x1';
   return hex((await f.vm.stateManager.getAccount(createAddressFromString(params[0])))?.nonce??0n);
  }
  assert.equal(method,'eth_call');
  assert.deepEqual(params[1],observedPin);
  if(params[0].data.startsWith('0x275aedd2')){
   assert.equal(params[0].to,'0x420000000000000000000000000000000000000f');
   assert.ok(gasUsed.includes(BigInt('0x'+params[0].data.slice(10))));
   return '0x'+(drift==='operator'?'3':'2').padStart(64,'0');
  }
  if(drift==='active'&&params[0].data==='0xc7dee18f')return '0x'+'1'.padStart(64,'0');
  const reading=callQueue.then(async()=>{
   const result=await f.vm.evm.runCall({to:createAddressFromString(params[0].to),caller:createAddressFromString(f.sender),
    data:hexToBytes(params[0].data),isStatic:true,skipNonceIncrement:true,block:createBlock({header:{
     number:observedBlockNumber,timestamp:f.time(),gasLimit:30_000_000n,baseFeePerGas:7n}},{common:f.vm.common})});
   assert.equal(result.execResult.exceptionError,undefined);
   return bytesToHex(result.execResult.returnValue);
  });
  callQueue=reading.then(()=>{},()=>{});
  return reading;
 }});
 const walletInput={planBytes,expectedPlanDigest:sha(planBytes),runtimeManifest,contractSetDigest:sha(runtimeManifest),
  transactionHashes,first:reader('first'),second:reader('second'),nowSeconds:Number(f.time())};
 const auditInput={...authorizationInput,transactionHashes,first:walletInput.first,second:walletInput.second};
 for(const [drift,error] of [['l1',/execution or L1 fee exceeds/],['operator',/operator fee exceeds/],
  ['expired',/outside the signed time window/],['envelope',/differs from the signed fee envelope/],
  ['fee-disagree',/fee evidence differs across providers/]])
  await assert.rejects(verifyBaseDeploymentFees({...auditInput,second:reader('second',drift)}),error);
 const settlement=await verifyBaseDeploymentFees(auditInput);
 assert.equal(settlement.totalFeeWei,String(gasUsed.reduce((sum,gas)=>sum+gas*3n+4n,0n)));
 assert.equal(settlement.authorizationDigest,authorized.authorizationDigest);
 assert.equal(settlement.ledgerPosted,false);
 await assert.rejects(prepareBaseWalletFactory({...walletInput,expectedPlanDigest:'0'.repeat(64)},load),/Untrusted inactive deployment/);
 const tamperedPlanBytes=Buffer.from(JSON.stringify({...plan,deferredWalletFactory:{...plan.deferredWalletFactory,creationSha256:'0'.repeat(64)}}));
 await assert.rejects(prepareBaseWalletFactory({...walletInput,planBytes:tamperedPlanBytes,
  expectedPlanDigest:sha(tamperedPlanBytes)},load),/Factory compiler artifact differs/);
 for(const [drift,error] of [['creation',/exact planned creation/],['nonce',/nonce has changed/],
  ['active',/inactive opening state/],['collision',/creation address is occupied/]])
  await assert.rejects(prepareBaseWalletFactory({...walletInput,second:reader('second',drift)},load),error);
 const factory=await prepareBaseWalletFactory(walletInput,load);
 assert.equal(factory.paymasterCodeHash,keccak256(await runtime(paymaster.address)));
 assert.equal(factory.verifiedCreations.length,7);
 assert.equal(factory.submitted,false);
 assert.equal(factory.authorized,false);
 const created=await f.transact(factory.transaction.data);
 ok(created);
 assert.equal(created.createdAddress.toString(),factory.transaction.predictedAddress);
 const walletFactory=child(factory.transaction.predictedAddress,gasSource,'ORIOBaseRecoverableGasAccountFactory');
 assert.equal((await f.read(walletFactory,'paymaster'))[0].toLowerCase(),paymaster.address);
 assert.equal((await f.read(walletFactory,'paymasterCodeHash'))[0],factory.paymasterCodeHash);
 f.advance(5000);
 const now=f.time(),price=100_000_000n;
 const updatePrice=value=>chronicle?f.call(priceSource,'setObservation',[value,now-10n,true]):
  f.call(priceSource,'setPrice',[value,10n,-8,now-10n]);
 ok(await f.call(sequencer,'set',[0n,now-4000n]));
 ok(await updatePrice(price));
 const streamsAdapter=deployed.get('streams-source-adapter');
 const payload=AbiCoder.defaultAbiCoder().encode(['bytes32','uint32','uint32','uint192','uint192','uint32','int192','int192','int192'],
  [plan.oracleParameters.streamsFeedId,now-12n,now-11n,0n,0n,now+200n,price,price-1n,price+1n]);
 ok(await f.call(streams,'setReport',['0x1234',payload]));
 ok(await f.call(streamsAdapter,'submit',['0x1234']));
 const oracleRoles=[...manifestRoles,...Object.entries(plan.externalDependencies)];
 const oracleManifest=Buffer.from(JSON.stringify({schemaVersion:1,chainId:'8453',contracts:
  await Promise.all(oracleRoles.map(async ([role,address])=>({role,address,runtimeSha256:sha(await runtime(address))})))}));
 const oracleInput={...walletInput,runtimeManifest:oracleManifest,contractSetDigest:sha(oracleManifest),nowSeconds:Number(now)};
 const observation=await verifyBaseReserveOracle(oracleInput);
 assert.equal(observation.masterUsd36,String(10n**36n));
 assert.equal(observation.oracleAllowsIssuanceAtCheckpoint,true);
 assert.deepEqual(observation.feeds.map(feed=>feed.ageSeconds),['10','11']);
 assert.equal(observation.feeds[0].source,chronicle?'CHRONICLE_SCRIBE':'PYTH_CORE');
 assert.equal(observation.currentUpdateCadenceQualified,false);
 const wrongPlanBytes=Buffer.from(JSON.stringify({...plan,oracleParameters:{...plan.oracleParameters,
  [chronicle?'chronicleFeedId':'pythFeedId']:id('wrong')}}));
 await assert.rejects(verifyBaseReserveOracle({...oracleInput,planBytes:wrongPlanBytes,expectedPlanDigest:sha(wrongPlanBytes)}),/binding changed/);
 if(chronicle){
  f.advance(30);
  const observed=f.time();
  ok(await f.call(priceSource,'setObservation',[price,observed-10n,true]));
  const nextPayload=AbiCoder.defaultAbiCoder().encode(['bytes32','uint32','uint32','uint192','uint192','uint32','int192','int192','int192'],
   [plan.oracleParameters.streamsFeedId,observed-12n,observed-11n,0n,0n,observed+200n,price,price-1n,price+1n]);
  ok(await f.call(streams,'setReport',['0x1235',nextPayload]));
  ok(await f.call(streamsAdapter,'submit',['0x1235']));
  const nextCheckpoint={number:2n,hash:id('next finalized fixture block')};
  const next=await verifyBaseReserveOracle({...oracleInput,first:reader('first',undefined,nextCheckpoint),
   second:reader('second',undefined,nextCheckpoint),nowSeconds:Number(f.time())});
  const input={planBytes,expectedPlanDigest:sha(planBytes),manifestBytes:oracleManifest,contractSetDigest:sha(oracleManifest),
   observations:[observation,next],nowMs:Number(f.time())*1000};
  const attachment=prepareBaseChroniclePriceDelivery(input);
  assert.deepEqual(attachment.observations.map(sample=>sample.blockNumber),[1,2]);
  assert.equal(attachment.sources[0].sourceCodeHash,sourceCodeHash);
  assert.throws(()=>prepareBaseChroniclePriceDelivery({...input,observations:[next,observation]}));
  assert.throws(()=>prepareBaseChroniclePriceDelivery({...input,observations:[observation,{...next,contractSetDigest:'0'.repeat(64)}]}),/exact plan/);
 }
 ok(await updatePrice(99_000_000n));
 assert.equal((await verifyBaseReserveOracle({...oracleInput,nowSeconds:Number(f.time())})).oracleAllowsIssuanceAtCheckpoint,false);
 ok(await updatePrice(96_000_000n));
 await assert.rejects(verifyBaseReserveOracle({...oracleInput,nowSeconds:Number(f.time())}),/differ by more/);
 ok(await f.call(sequencer,'set',[1n,now-4000n]));
 await assert.rejects(verifyBaseReserveOracle({...oracleInput,nowSeconds:Number(f.time())}),/Sequencer unavailable/);
});

test('Base-only candidate starts closed, permits one accountable launch, then settles withdrawals without launch authority',async t=>{
 const f=await createFixture(artifacts,8453,'base-launch'),owner=new Wallet(bytesToHex(f.key)),outsider=new Wallet(bytesToHex(f.outsiderKey));
 assert.equal((await f.read(f.authority,'getRoleMemberCount',[id('PROPOSER_ROLE')]))[0],1n);
 await assert.rejects(f.deploy('src/ORIOBaseLaunchTimelock.sol','ORIOBaseLaunchTimelock',[5,[f.sender],['0x'+'0'.repeat(40)]]),/deployment/);
 const sequencer=await fakeFeed(f);
 ok(await f.call(sequencer,'set',[0n,f.time()-120n]));
 const [pythAdapter,streamsAdapter]=[
  await f.deploy('test/AutonomousFixtures.sol','AutonomousTestNamedFeed',[syntheticPythId]),
  await f.deploy('test/AutonomousFixtures.sol','AutonomousTestNamedFeed',[syntheticStreamsId]),
 ];
 const guarded=adapter=>f.deploy('src/ORIOBaseSequencerPriceFeed.sol','ORIOBaseSequencerPriceFeed',[adapter.address,sequencer.address,60]);
 const [a,b]=[await guarded(pythAdapter),await guarded(streamsAdapter)];
 const args=launchArgs(a,b,owner.address,f.authority.address);
 await assert.rejects(f.deploy(factoryFile,factoryName,args),/deployment/); // no native asset in disconnected state
 const tokenFile='test/AutonomousFixtures.sol',tokenName='AutonomousTestAsset';
 // Fixture code at Circle's address is a disconnected test only; no RPC or customer asset.
 const code=artifacts[tokenFile][tokenName].evm.deployedBytecode.object;
 await f.vm.stateManager.putCode(createAddressFromString(masterAddress),hexToBytes('0x'+code));
 await f.vm.stateManager.putCode(createAddressFromString(mockCircleImplementation),hexToBytes('0x'+code));
 await assert.rejects(f.deploy(factoryFile,factoryName,launchArgs(a,b,owner.address,outsider.address)),/deployment/);
 await assert.rejects(f.deploy('src/ORIOAutonomousController.sol','ORIOAutonomousController',[masterAddress,a.address,b.address,owner.address,60]),/deployment/);
 const controller=await f.deploy(factoryFile,factoryName,args);
 const master=child(masterAddress,tokenFile,tokenName);
 const currency=child((await f.read(controller,'currency'))[0],'src/ORIOCurrency.sol','ORIOCurrency');
 const vault=(await f.read(controller,'vault'))[0];
 const payouts=child((await f.read(controller,'payouts'))[0],'src/ORIOWithdrawalClaims.sol','ORIOWithdrawalClaims');
 assert.equal((await f.read(controller,'master'))[0].toLowerCase(),masterAddress);
 assert.equal((await f.read(controller,'launchApprovalDigest'))[0],ZeroHash);
 ok(await f.call(master,'mintFixture',[owner.address,1000_000n]));
 ok(await f.call(master,'approve',[vault,1000_000n]));
 const purchase=[id('first Base purchase'),0,1000_000n,990_000_000_000_000_000n];
 rejected(await f.call(controller,'purchase',purchase));
 assert.equal((await f.read(master,'balanceOf',[vault]))[0],0n);
 const record=id('synthetic exact approval set');
 const opening=id('synthetic verified hosted ledger evidence');
 const expiration=f.time()+120n,argsFor=digest=>[digest,expiration];
 rejected(await f.govern(controller,'openIssuance',[record,opening,f.time()+120n]));
 rejected(await f.call(controller,'commitLaunch',argsFor(record),f.outsiderKey));
 rejected(await f.call(controller,'commitLaunch',argsFor(record),f.key));
 rejected(await f.govern(controller,'commitLaunch',[record,f.time()+5n])); // expires at execution
 rejected(await f.govern(controller,'commitLaunch',argsFor(ZeroHash)));
 ok(await f.call(pythAdapter,'set',[99_000_000,f.time()]));
 ok(await f.call(streamsAdapter,'set',[99_000_000,f.time()]));
 rejected(await f.govern(controller,'commitLaunch',argsFor(record)));
 assert.equal((await f.read(controller,'launchApprovalDigest'))[0],ZeroHash);
 ok(await f.call(pythAdapter,'set',[100_000_000,f.time()]));
 ok(await f.call(streamsAdapter,'set',[100_000_000,f.time()]));
 const {draft,runtimeManifest,reader,preflight,pm,wallet:walletFactory}=await preflightForFixture(f,controller,a,b,currency,vault,payouts,[pythAdapter,streamsAdapter]);
 ok(await f.govern(f.authority,'grantRole',[id('CANCELLER_ROLE'),outsider.address]));
 await assert.rejects(preflight({stage:'schedule'}),/governance role count/);
 ok(await f.govern(f.authority,'revokeRole',[id('CANCELLER_ROLE'),outsider.address]));
 const refreshed=await preflight({stage:'schedule'});
 assert.equal(refreshed.calldata,draft.calldata);
 const generated=[...controller.api.decodeFunctionData('commitLaunch',draft.calldata)];
 assert.deepEqual(generated,[draft.approvalSetDigest,BigInt(draft.authorizationExpiresAt)]);
 const proposal=draft.timelock;
 const execute={stage:'execute',expectedOperationId:proposal.operationId};
 assert.equal(proposal.status,'UNSIGNED_TIMELOCK_SCHEDULE');
 await assert.rejects(preflight(execute),/not finalized and ready/);
 const decoded=[...f.authority.api.decodeFunctionData('schedule',proposal.data)];
 assert.deepEqual(decoded,[getAddress(controller.address),0n,draft.calldata,ZeroHash,proposal.salt,5n]);
 assert.equal((await f.read(f.authority,'hashOperation',decoded.slice(0,5)))[0],proposal.operationId);
 const reviewSignature=async(current,stage)=>{
  const t=current.timelock, draftBytes=Buffer.from(JSON.stringify(current)), expectedDraftDigest=sha(draftBytes);
  const account=await f.vm.stateManager.getAccount(createAddressFromString(owner.address));
  const fields={type:2,chainId:8453,to:t.to,value:0,data:t.data,nonce:Number(account.nonce),gasLimit:1000000,maxFeePerGas:1000,maxPriorityFeePerGas:1};
  const envelope={schemaVersion:1,draftDigest:expectedDraftDigest,operationId:t.operationId,stage,
   signer:owner.address.toLowerCase(),unsignedType2:Transaction.from(fields).unsignedSerialized,
   expiresAtMs:Number(current.authorizationExpiresAt)*1000-1000,maximumL1FeeWei:'1000000',maximumOperatorFeeWei:'0'};
  const envelopeBytes=Buffer.from(JSON.stringify(envelope)),expectedEnvelopeDigest=sha(envelopeBytes);
  const signedBytes=Buffer.from(await owner.signTransaction(fields));
  const evidence={draftBytes,expectedDraftDigest,envelopeBytes,expectedEnvelopeDigest,signedBytes,nowMs:Number(f.time())*1000};
  const checked=verifyBaseGovernanceTransaction(evidence);
  assert.equal(checked.transactionHash,keccak256(signedBytes.toString()));
  assert.equal(checked.operationId,t.operationId);
  assert.equal(checked.submitted,false);
  assert.equal(checked.freshChainStateVerified,false);
  assert.equal(checked.feePlanningCeilingWei,'1001000000');
  assert.throws(()=>verifyBaseGovernanceTransaction({...evidence,nowMs:envelope.expiresAtMs}),/expiry/);
  assert.throws(()=>verifyBaseGovernanceTransaction({...evidence,envelopeBytes:Buffer.concat([envelopeBytes,Buffer.from(' ')])}),/trusted pins/);
  for(const different of [{nonce:fields.nonce+1},{data:'0x01'},{maxFeePerGas:1001},{chainId:84532}]){
   const changed=Buffer.from(await owner.signTransaction({...fields,...different}));
   assert.throws(()=>verifyBaseGovernanceTransaction({...evidence,signedBytes:changed}),/approved transaction or signer/);
  }
  const wrongSigner=Buffer.from(await outsider.signTransaction(fields));
  assert.throws(()=>verifyBaseGovernanceTransaction({...evidence,signedBytes:wrongSigner}),/approved transaction or signer/);
  const common=f.vm.common,tx=createTxFromRLP(hexToBytes(signedBytes.toString()),{common});
  return runTx(f.vm,{tx,block:createBlock({header:{number:1n,timestamp:f.time(),gasLimit:30000000n,baseFeePerGas:7n}},{common})});
 };
 ok(await reviewSignature(draft,'schedule'));
 await assert.rejects(preflight({stage:'schedule'}),/already known/);
 await assert.rejects(preflight(execute),/not finalized and ready/);
 f.advance(5);
 await assert.rejects(preflight({...execute,expectedOperationId:id('unexpected proposal')}),/unexpected exact timelock operation ID/i);
 const executionDraft=await preflight(execute),ready=executionDraft.timelock;
 assert.equal(ready.status,'UNSIGNED_TIMELOCK_EXECUTION');
 assert.equal(ready.observedReadyAt,String(f.time()));
 rejected(await f.transact(ready.data,ready.to,f.outsiderKey));
 const activated=await reviewSignature(executionDraft,'execute');ok(activated);
 await assert.rejects(preflight(execute),/fresh inactive/);
 const activationTime=f.time();
 assert.deepEqual([...f.logs(activated,controller).find(log=>log.name==='LaunchCommitted').args],generated);
 rejected(await f.govern(controller,'commitLaunch',argsFor(id('replacement approval'))));
 assert.equal((await f.read(controller,'launchApprovalDigest'))[0],draft.approvalSetDigest);
 assert.equal((await f.read(controller,'launchOpeningDigest'))[0],ZeroHash);
 rejected(await f.call(controller,'purchase',purchase));
 assert.equal((await f.read(master,'balanceOf',[vault]))[0],0n);
 const openingArgs=[draft.approvalSetDigest,opening,f.time()+120n];
 rejected(await f.call(controller,'openIssuance',openingArgs,f.outsiderKey));
 rejected(await f.call(controller,'openIssuance',openingArgs,f.key));
 rejected(await f.govern(controller,'openIssuance',[record,opening,f.time()+120n]));
 rejected(await f.govern(controller,'openIssuance',[draft.approvalSetDigest,ZeroHash,f.time()+120n]));
 rejected(await f.govern(controller,'openIssuance',[draft.approvalSetDigest,opening,f.time()+5n]));
 ok(await f.call(pythAdapter,'set',[99_000_000,f.time()]));
 ok(await f.call(streamsAdapter,'set',[99_000_000,f.time()]));
 rejected(await f.govern(controller,'openIssuance',[draft.approvalSetDigest,opening,f.time()+120n]));
 ok(await f.call(pythAdapter,'set',[100_000_000,f.time()]));
 ok(await f.call(streamsAdapter,'set',[100_000_000,f.time()]));
 const exactOpening=[draft.approvalSetDigest,opening,f.time()+120n];
 const openingCalldata=controller.api.encodeFunctionData('openIssuance',exactOpening),openingSalt=id('reviewed opening operation');
 const openArgs=[getAddress(controller.address),0n,openingCalldata,ZeroHash,openingSalt];
 const [openingId]=await f.read(f.authority,'hashOperation',openArgs);
 const openingDraft={...draft,status:'UNSIGNED_ISSUANCE_OPENING_DRAFT',calldata:openingCalldata,openingEvidenceDigest:opening,
  authorizationExpiresAt:String(exactOpening[2])};
 const openingTx=(stage)=>({...openingDraft,timelock:{...draft.timelock,operationId:openingId,salt:openingSalt,
  status:stage==='schedule'?'UNSIGNED_TIMELOCK_SCHEDULE':'UNSIGNED_TIMELOCK_EXECUTION',
  data:f.authority.api.encodeFunctionData(stage,stage==='schedule'?[...openArgs,5n]:openArgs)}});
 ok(await reviewSignature(openingTx('schedule'),'schedule'));
 rejected(await f.call(controller,'purchase',purchase));
 f.advance(5);
 const opened=await reviewSignature(openingTx('execute'),'execute');ok(opened);
 assert.deepEqual([...f.logs(opened,controller).find(log=>log.name==='IssuanceOpened').args],exactOpening);
 assert.equal((await f.read(controller,'launchOpeningDigest'))[0],opening);
 rejected(await f.govern(controller,'openIssuance',[draft.approvalSetDigest,id('replacement opening'),f.time()+120n]));
 const bought=await f.call(controller,'purchase',purchase);ok(bought);
 const purchaseTime=f.time();
 const atoms=(await f.read(currency,'balanceOf',[owner.address]))[0];
 assert.equal(atoms,990_000_000_000_000_000n);
 const moved=await f.call(currency,'transfer',[outsider.address,1n]);ok(moved);
 const returned=await f.call(currency,'transfer',[owner.address,1n],f.outsiderKey);ok(returned);
 const origin=(await f.read(controller,'origin'))[0],epochId=(await f.read(controller,'currentEpochId'))[0],close=origin+epochId*60n;
 const request={requestId:id('public full payout'),epochId,owner:owner.address,recipient:outsider.address,atoms,minimumPayout:980_100n,nonce:1n,deadline:close+120n};
 const types={Withdrawal:[['requestId','bytes32'],['epochId','uint256'],['owner','address'],['recipient','address'],
  ['atoms','uint256'],['minimumPayout','uint256'],['nonce','uint256'],['deadline','uint48']].map(([name,type])=>({name,type}))};
 const digest=TypedDataEncoder.hash({name:'ORIO Autonomous Withdrawal',version:'1',chainId:8453,verifyingContract:controller.address},types,request);
 ok(await f.call(controller,'enqueue',[request,owner.signingKey.sign(digest).serialized],f.outsiderKey));
 f.setTime(close);
 const settled=await f.call(controller,'settleEpoch',[],f.outsiderKey);ok(settled);
 const paid=await f.call(payouts,'claimFor',[outsider.address],f.outsiderKey);ok(paid);
 assert.equal((await f.read(master,'balanceOf',[outsider.address]))[0],980_100n);
 assert.equal((await f.read(currency,'totalSupply'))[0],0n);
 for(const name of ['pause','unpause','setLaunchAuthority','sweep','upgradeToAndCall']) assert.equal(controller.api.hasFunction(name),false);
 // Observer uses actual logs from the disconnected execution, with synthetic canonical RPC anchors.
 const hex=value=>'0x'+BigInt(value).toString(16),blockHash=height=>id('offline block '+height);
 const records=new Map();
 const recordReceipt=(result,height,timestamp,topic)=>{
  const transactionHash=id('offline transaction '+height),identity={transactionHash,blockNumber:hex(height),blockHash:blockHash(height)};
  const logs=result.execResult.logs.map(([address,topics,data],index)=>({...identity,address:bytesToHex(address),
   topics:topics.map(bytesToHex),data:bytesToHex(data),logIndex:hex(index),removed:false}));
  const position=logs.findIndex(log=>log.topics[0]===id(topic));assert.ok(position>=0);
  records.set(transactionHash,{height,timestamp,receipt:{...identity,status:'0x1',logs}});
  return {transactionHash,logIndex:String(position)};
 };
 const launch=recordReceipt(activated,2,activationTime,'LaunchCommitted(bytes32,uint48)');
 const timelockLogIndex=records.get(launch.transactionHash).receipt.logs.findIndex(log=>
  log.topics[0]===id('CallExecuted(bytes32,uint256,address,uint256,bytes)'));
 assert.ok(timelockLogIndex>=0);
 const execution=recordReceipt(bought,3,purchaseTime,'AutonomousCheckpoint(uint256,uint8,bytes32,bytes)');
 recordReceipt(moved,4,purchaseTime,'Transfer(address,address,uint256)');
 recordReceipt(returned,5,purchaseTime,'Transfer(address,address,uint256)');
 const redemption=recordReceipt(settled,6,f.time(),'AutonomousCheckpoint(uint256,uint8,bytes32,bytes)');
 const payout=recordReceipt(paid,7,f.time(),'PayoutClaimed(address,uint256)');
 let disputedCursor=0;
 const observedReader=sourceId=>({sourceId,async request(method,params){
  if(method==='eth_chainId')return '0x2105';
  if(method==='eth_getTransactionReceipt')return records.get(params[0]).receipt;
  if(method==='eth_getLogs'){
   const q=params[0];
   return structuredClone([...records.values()].flatMap(r=>r.receipt.logs).filter(l=>
    BigInt(l.blockNumber)>=BigInt(q.fromBlock)&&BigInt(l.blockNumber)<=BigInt(q.toBlock)&&
    q.address.includes(l.address)&&q.topics[0].includes(l.topics[0])));
  }
  if(method==='eth_getBlockByNumber'){
   const n=params[0]==='finalized'?8:Number(BigInt(params[0]));
   const timestamp=[...records.values()].find(r=>r.height===n)?.timestamp??f.time();
   return {number:hex(n),hash:sourceId==='vm-provider-two'&&n===disputedCursor?id('changed cursor'):blockHash(n),timestamp:hex(timestamp)};
  }
  if(method==='eth_getStorageAt'){
   assert.deepEqual(params,[masterAddress,circleSlot,{blockHash:blockHash(8),requireCanonical:true}]);
   return '0x'+BigInt(mockCircleImplementation).toString(16).padStart(64,'0');
  }
  assert.deepEqual(params[1],{blockHash:blockHash(8),requireCanonical:true});
  // The local test token does not model an issuer; its pause/list reads are
  // synthetic. Cash balances and reserve obligations come from compiled code.
  if(method==='eth_call'&&params[0].to===masterAddress&&
    (params[0].data==='0x5c975abb'||params[0].data.startsWith('0xfe575a87')))return '0x'+'0'.repeat(64);
  return reader(sourceId).request(method,[params[0],{blockHash:id('disconnected launch checkpoint'),requireCanonical:true}]);
 }});
 const scope={deployment:{id:'base-fixture',chainId:'8453',deploymentBlock:'1',controller:controller.address,
   currency:currency.address,vault,master:masterAddress,claims:payouts.address,companyRecipient:owner.address,masterDecimals:6},
  contractSetDigest:sha(runtimeManifest),runtimeManifest,activation:{...launch,approvalSetDigest:draft.approvalSetDigest,
   operationId:proposal.operationId,timelockLogIndex:String(timelockLogIndex),authorizationExpiresAt:draft.authorizationExpiresAt},
  first:observedReader('vm-provider-one'),second:observedReader('vm-provider-two'),nowSeconds:Number(f.time())};
 const facts=[];
 for(const [action,receipt] of [['execution',execution],['execution',redemption],['payout',payout]]){
  const {observation,fact}=await verifyObservedBaseSettlement({...scope,receipt:{...receipt,action}});
  assert.equal(observation.receipt.transactionHash,receipt.transactionHash);assert.equal(observation.ledgerPosted,false);
  facts.push(fact);
 }
 const observedLaunch=await verifyActivatedBaseDeployment(scope);
 const purchaseState=await observeBasePurchaseState(observedLaunch,scope);
 assert.equal(purchaseState.stateVersion,'2');
 assert.equal(purchaseState.phase,'2');
 assert.equal(purchaseState.activeEpoch,'0');
 assert.equal(purchaseState.supplyAtoms,'0');
 assert.throws(()=>previewBasePurchase(observedLaunch,purchaseState,
  {version:'2',grossMasterUnits:'1000000',minimumAtoms:'1'}),/matching open monetary state/);
 const second={...scope.second,async request(method,params){
  if(method==='eth_call'&&params[0].to===controller.address.toLowerCase()&&params[0].data===id('phase()').slice(0,10))
   return '0x'+'3'.padStart(64,'0');
  return scope.second.request(method,params);
 }};
 await assert.rejects(observeBasePurchaseState(observedLaunch,{...scope,second}),/providers disagree/);
 const now=new Date(Number(f.time())*1000).toISOString();
 const projection=rehearseBaseAccounting(scope.deployment,facts,now);
 assert.deepEqual(projection.balances,{reserve:'0',company:'19900',claims:'0'});
 assert.equal(projection.version,'2');
 assert.equal(projection.journals.length,3);
 assert.equal(projection.ledgerPosted,false);
 assert.deepEqual(rehearseBaseAccounting(scope.deployment,facts,now),projection);
 assert.throws(()=>rehearseBaseAccounting(scope.deployment,[facts[0],facts[2]],now),/outstanding funded claims/);
 assert.throws(()=>rehearseBaseAccounting(scope.deployment,[...facts,facts[2]],now),/out-of-order/);
 const altered=structuredClone(facts);altered[1].proof.allocations[0].fee='999999';
 assert.throws(()=>rehearseBaseAccounting(scope.deployment,altered,now),/allocation mismatch/);
 if(process.env.ORIO_TEST_CONTAINER)await t.test('scoped PostgreSQL mainnet-shaped rehearsal imports finalized events without skipping or replaying money',async()=>{
  const {verifyBaseLedgerFixture}=await import('./helpers/base-ledger-fixture.mjs');
  await verifyBaseLedgerFixture(scope,{payout},(change,height=4)=>{disputedCursor=change?height:0;});
 });
 await t.test('one exact purchase passes wallet preflight and runs through real EntryPoint sponsored validation',async()=>{
  ok(await f.call(controller,'reconcileZeroSupply',[],f.outsiderKey));
  const guardians=['0x'+'22'.repeat(20),'0x'+'33'.repeat(20)];
  const walletArgs=[outsider.address,guardians,2,172800,ZeroHash];
  const sender=(await f.read(walletFactory,'getAddress',walletArgs))[0].toLowerCase();
  ok(await f.call(walletFactory,'createAccount',walletArgs));
  ok(await f.call(master,'mintFixture',[sender,1000000n]));
  const runtimeHash=keccak256(await f.vm.stateManager.getCode(createAddressFromString(sender)));
  const reopened=await verifyActivatedBaseDeployment(scope),pState=await observeBasePurchaseState(reopened,scope);
  const input={requestId:id('full wallet funded purchase'),version:pState.stateVersion,grossMasterUnits:'1000000',minimumAtoms:'1'};
  const action=prepareBaseWalletAction(reopened,sender,'PURCHASE',input);
  const estimate={...action,operationId:'base-test-vm-purchase',estimatedAt:now,
   expiresAt:new Date(Number(f.time()+60n)*1000).toISOString(),feeObservation:{
    status:'UNFINALIZED_PRICE_ESTIMATE_ONLY',chainId:'8453',oracle:'0x420000000000000000000000000000000000000f',
    blockNumber:'8',blockHash:blockHash(8),blockTimestamp:String(f.time()),baseFeeWei:'7',l1FeeWei:'1000',
    operatorFeeWei:'0',unsignedBundleBytes:'4096',outerGasLimit:'2000000',sources:['fixture-one','fixture-two']},
   feePolicy:{bundleOperationCount:1,executionGasLimit:'1900000',preVerificationGas:'100000',maxFeePerGasWei:'100000000',
    maxPriorityFeePerGasWei:'1000000',bufferBps:10000,policyDigest:'1'.repeat(64),coverageDigest:'2'.repeat(64),attribution:{mode:'SEPARATE'}}};
  const quoteInput={verified:reopened,account:sender,phase:'PURCHASE',input,purchaseState:pState,estimate,now,
   charge:{transactionId:'disconnected-funded-wallet-purchase',paymentAsset:'prepaid:USDC',paymentKind:'STABLECOIN',
    paymentMethod:'PREPAID',rate:{unitsNumerator:'1',weiDenominator:'1000000000',evidenceDigest:'3'.repeat(64)}}};
  const {quote,purchase:mint}=quoteBaseWalletAction(quoteInput);
  const reservation={quote,authorizationDigest:'4'.repeat(64),reserveReceipt:{sequence:'10',requestHash:'5'.repeat(64),eventHash:'6'.repeat(64)}};
  const ep=child(entryPoint,entrySource,'EntryPoint');
  const operation={sender,nonce:String((await f.read(ep,'getNonce',[sender,0]))[0]),initCode:'0x',callData:action.callData,
   accountGasLimits:concat([toBeHex(450000,16),toBeHex(450000,16)]),preVerificationGas:'100000',
   gasFees:concat([toBeHex(1000000,16),toBeHex(100000000,16)]),
   paymasterAndData:concat([pm.address,toBeHex(650000,16),toBeHex(150000,16)]),signature:'0x'};
  const material=prepareReservedBaseWalletPermit(quoteInput,reservation,operation,'1');
  const authorizes=hash=>outsider.signingKey.sign(baseAccountAuthorizationHash(sender,'0',hash)).serialized;
  operation.paymasterAndData=attachGasConsents(material,authorizes(material.digest),owner.signingKey.sign(material.digest).serialized);
  operation.signature=authorizes(basePackedUserOperationHash(operation));
  const options={quoteInput,reservation,operation,expectedWalletRuntimeHash:runtimeHash,clock:()=>Number(f.time())*1000,
   authorization:{wallet:sender,owner:outsider.address.toLowerCase(),ownerRevision:'0',ownerKind:'EOA',
    treasurySigner:owner.address.toLowerCase(),treasurySignerKind:'EOA',paymasterRevision:'1',recoveryPending:false},
   first:{sourceId:'vm-one',endpoint:'https://one.example/'},second:{sourceId:'vm-two',endpoint:'https://two.example/'}};
  let serial=Promise.resolve();
  const transport={
   makeStateReader(config){return observedReader(config.sourceId);},
   makeSimulationReader(config,exact){
    const r=observedReader(config.sourceId);
    const anchor={number:'0x8',hash:blockHash(8),timestamp:hex(f.time())};
    return {chain:()=>r.request('eth_chainId',[]),block:async()=>anchor,
     walletCode:hash=>r.request('eth_getCode',[sender,{blockHash:hash,requireCanonical:true}]),
     simulate(hash){
      assert.equal(hash,anchor.hash);
      const run=serial.then(async()=>{
       await f.vm.stateManager.checkpoint();
       try {
        const common=f.vm.common,block=createBlock({header:{number:8n,timestamp:f.time(),gasLimit:30000000n,baseFeePerGas:7n}},{common});
        const outcome=await f.vm.evm.runCall({to:createAddressFromString(exact.sender),caller:createAddressFromString(entryPoint),
         data:hexToBytes(exact.callData),gasLimit:BigInt(exact.gasLimit),block,skipNonceIncrement:true});
        ok(outcome);return bytesToHex(outcome.execResult.returnValue);
       }finally{await f.vm.stateManager.revert();}
      });serial=run.then(()=>{},()=>{});return run;
     }};
   }};
  await assert.rejects(verifyBaseWalletReadyForBundlerCheck(options,transport),/outside its validity/);
  const tooEarly=await f.call(ep,'handleOps',[[operation],f.sender]);rejected(tooEarly);
  assert.equal(ep.api.parseError(bytesToHex(tooEarly.execResult.returnValue)).args[1],'AA32 paymaster expired or not due');
  f.advance(1);
  const before=(await f.read(ep,'balanceOf',[pm.address]))[0];
  const gate=await verifyBaseWalletReadyForBundlerCheck(options,transport);
  assert.equal(gate.userOperationHash,(await f.read(ep,'getUserOpHash',[operation]))[0]);
  assert.equal(await f.balance(sender),0n);
  assert.equal((await f.read(currency,'balanceOf',[sender]))[0],0n);
  const submitted=await f.call(ep,'handleOps',[[operation],f.sender]);ok(submitted);
  const event=f.logs(submitted,ep).find(item=>item.name==='UserOperationEvent').args;
  assert.equal(event.success,true);
  assert.equal(event.userOpHash,gate.userOperationHash);
  assert.equal((await f.read(currency,'balanceOf',[sender]))[0],BigInt(mint.expectedMintAtoms));
  assert.equal((await f.read(ep,'balanceOf',[pm.address]))[0],before-event.actualGasCost);
  assert.equal(await f.balance(sender),0n);
  assert.equal((await f.read(pm,'usedReservations',[material.permit.reservationId]))[0],true);
  rejected(await f.call(ep,'handleOps',[[operation],f.sender]));
 });

 await t.test('company fee delivery cannot spend backing or change its recipient',async()=>{
  const reserveVault=child(vault,'src/ORIOReserveVault.sol','ORIOReserveVault');
  const readVault=async(method,args=[])=>(await f.read(reserveVault,method,args))[0];
  const balance=async(address)=>(await f.read(master,'balanceOf',[address]))[0];
  const companyFees=await readVault('companyFees',[masterAddress]);
  const backing=await readVault('reserveUnits');
  const vaultBalance=await balance(vault);
  const ownerBalance=await balance(owner.address);
  const outsiderBalance=await balance(outsider.address);
  const claimBalance=await balance(payouts.address);
  const supply=(await f.read(currency,'totalSupply'))[0];
  assert.ok(companyFees>0n && backing>0n);
  assert.equal((await readVault('controller')).toLowerCase(),controller.address.toLowerCase());

  rejected(await f.call(reserveVault,'disburse',[[owner.address],[1n],0n],f.key));
  rejected(await f.call(reserveVault,'withdrawCompany',[masterAddress,outsider.address,1n],f.key));
  rejected(await f.call(controller,'deliverCompanyFees',[companyFees+1n],f.outsiderKey));
  assert.equal(await balance(vault),vaultBalance);
  assert.equal(await readVault('companyFees',[masterAddress]),companyFees);

  ok(await f.call(controller,'deliverCompanyFees',[companyFees],f.outsiderKey));
  assert.equal(await balance(owner.address),ownerBalance+companyFees);
  assert.equal(await balance(outsider.address),outsiderBalance);
  assert.equal(await balance(vault),vaultBalance-companyFees);
  assert.equal(await balance(payouts.address),claimBalance);
  assert.equal(await readVault('reserveUnits'),backing);
  assert.equal(await readVault('companyFees',[masterAddress]),0n);
  assert.equal((await f.read(currency,'totalSupply'))[0],supply);
 });
});

test('Base retains the exact one-atom appreciation through funded full redemption and zero-supply reopening',async()=>{
 const f=await createFixture(artifacts,8453,'base-launch');
 const holder=new Wallet(bytesToHex(f.key)),residualHolder=new Wallet(bytesToHex(f.outsiderKey));
 const [a,b]=[await fakeFeed(f),await fakeFeed(f)];
 const tokenFile='test/AutonomousFixtures.sol',tokenName='AutonomousTestAsset';
 await f.vm.stateManager.putCode(createAddressFromString(masterAddress),
  hexToBytes('0x'+artifacts[tokenFile][tokenName].evm.deployedBytecode.object));
 const controller=await f.deploy(factoryFile,factoryName,launchArgs(a,b,holder.address,f.authority.address));
 const master=child(masterAddress,tokenFile,tokenName);
 const currency=child((await f.read(controller,'currency'))[0],'src/ORIOCurrency.sol','ORIOCurrency');
 const vault=child((await f.read(controller,'vault'))[0],'src/ORIOReserveVault.sol','ORIOReserveVault');
 const payouts=child((await f.read(controller,'payouts'))[0],'src/ORIOWithdrawalClaims.sol','ORIOWithdrawalClaims');
 const read=async(contract,method,args=[]) => (await f.read(contract,method,args))[0];
 const version=()=>read(controller,'stateVersion');
 const price=()=>read(controller,'referencePriceUsd36');
 const company=()=>read(vault,'companyFees',[masterAddress]);
 const supply=()=>read(currency,'totalSupply');
 const reserve=()=>read(vault,'reserveUnits');
 const usd=10n**36n,microUsd54=10n**48n;
 const verifyConservation=async()=>{
  assert.equal(await reserve()*microUsd54,await supply()*await price()+await read(controller,'roundingUsd54'));
  assert.equal(await read(master,'balanceOf',[vault.address]),await reserve()+await company());
  assert.equal(await read(master,'balanceOf',[payouts.address]),await read(payouts,'totalOwed'));
 };
 const approval=id('disconnected residual test');
 ok(await f.govern(controller,'commitLaunch',[approval,f.time()+300n]));
 ok(await f.govern(controller,'openIssuance',[approval,id('disconnected ledger checkpoint'),f.time()+300n]));
 ok(await f.call(master,'mintFixture',[holder.address,1_010_000_000n]));
 ok(await f.call(master,'approve',[vault.address,1_010_000_000n]));
 ok(await f.call(controller,'purchase',[id('initial residual purchase'),0,1_000_000_000n,1]));
 assert.equal(await supply(),990n*10n**18n);
 ok(await f.call(currency,'transfer',[residualHolder.address,1n]));
 async function redeem(wallet,atoms,nonce,payout){
  const epochId=await read(controller,'currentEpochId');
  const close=await read(controller,'origin')+epochId*60n;
  const request={requestId:id('residual test '+wallet.address+' '+nonce),epochId,owner:wallet.address,recipient:wallet.address,
   atoms,minimumPayout:payout,nonce,deadline:close+120n};
  const sig=wallet.signingKey.sign(await read(controller,'withdrawalHash',[request])).serialized;
  ok(await f.call(controller,'enqueue',[request,sig],f.outsiderKey));
  f.setTime(close);
  const settlement=await f.call(controller,'settleEpoch',[],f.outsiderKey);ok(settlement);
  return f.logs(settlement,controller).find(log=>log.name==='WithdrawalAllocation').args;
 }
 const allocation=await redeem(holder,await supply()-1n,1n,980_099_999n);
 assert.deepEqual([allocation.payout,allocation.fee,allocation.company],[980_099_999n,9_900_000n,1_980_000n]);
 const retainedPrice=usd+7_920_000n*microUsd54;
 assert.equal(await price(),retainedPrice);
 assert.equal(await supply(),1n);
 assert.equal(await reserve(),7_920_001n);
 await verifyConservation();
 const last=await redeem(residualHolder,1n,1n,7_840_799n);
 assert.deepEqual([last.payout,last.fee,last.company],[7_840_799n,79_201n,79_201n]);
 assert.equal(await supply(),0n);
 assert.equal(await reserve(),1n);
 assert.equal(await read(controller,'phase'),2n);
 const reopening=id('reopening at retained price');
 rejected(await f.call(controller,'purchase',[reopening,await version(),10_000_000n,1]));
 await verifyConservation();
 ok(await f.call(controller,'reconcileZeroSupply',[],f.outsiderKey));
 assert.equal(await read(controller,'phase'),3n);
 assert.equal(await price(),retainedPrice);
 rejected(await f.call(controller,'purchase',[reopening,await version(),8_000_001n,1]));
 ok(await f.call(controller,'purchase',[reopening,await version(),8_000_002n,1]));
 assert.equal(await supply(),1n);
 assert.equal(await price(),retainedPrice);
 assert.equal(await company(),12_139_202n);
 assert.equal(await read(payouts,'totalOwed'),987_940_798n);
 await verifyConservation();
 ok(await f.call(payouts,'claimFor',[holder.address],f.outsiderKey));
 ok(await f.call(payouts,'claimFor',[residualHolder.address],f.outsiderKey));
 assert.equal(await read(payouts,'totalOwed'),0n);
 await verifyConservation();
});

test('Base launch controller refuses a qualification chain',async()=>{
 const f=await createFixture(artifacts,84532),[a,b]=[await fakeFeed(f),await fakeFeed(f)];
 await assert.rejects(f.deploy(factoryFile,factoryName,launchArgs(a,b,f.sender,f.authority.address)),/deployment/);
});
