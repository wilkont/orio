import test from 'node:test';
import assert from 'node:assert/strict';
import { Interface, Wallet, id, keccak256, sha256 } from 'ethers';
import { baseAutonomousWallet } from '../sdk/autonomous-wallet.mjs';
import { prepareBaseWalletAction,quoteBaseWalletAction,prepareReservedBaseWalletPermit } from '../sdk/base-wallet-quote.mjs';
import { bindBaseWalletFeeBasis } from '../../services/control-foundation/src/base-network-fees.ts';
import { HttpsBaseWalletSimulationReader } from '../../services/control-foundation/src/chain-rpc.ts';
import { simulateReservedBaseWalletCalls } from '../sdk/base-wallet-call-simulation.mjs';
import { baseAccountAuthorizationHash,basePackedUserOperationHash,verifySignedBaseWalletOperation } from '../sdk/base-wallet-signed-operation.mjs';
import { attachGasConsents } from '../sdk/gas-permit.mjs';
import { verifyBaseWalletReadyForBundlerCheck } from '../sdk/base-wallet-live-admission.mjs';
import { verifyBaseWalletBundlerEstimate } from '../sdk/base-wallet-bundler-estimate.mjs';

const address=n=>'0x'+n.toString(16).padStart(40,'0');
const native='0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const entryPoint='0x4337084d9e255ff0702461cf8895ce9e3b5ff108';
const roles={controller:address(1),currency:address(2),'reserve-vault':address(3),
 master:native,'withdrawal-claims':address(5),'entry-point':entryPoint,paymaster:address(7),'wallet-factory':address(8)};
const verified={configuration:{chainId:'8453',controller:roles.controller,currency:roles.currency,vault:roles['reserve-vault'],
 master:roles.master,claims:roles['withdrawal-claims']},runtime:{status:'VERIFIED_LISTED_RUNTIME_ONLY',chainId:'8453',
 contractSetDigest:'a'.repeat(64),blockHash:id('synthetic finalized block'),blockNumber:'10',blockTimestamp:String(Date.parse('2026-11-28T21:40:00Z')/1000),
 contracts:Object.entries(roles).map(([role,address])=>({role,address,runtimeSha256:sha256('0x6000').slice(2)}))},approvalSetDigest:id('synthetic activation')};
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
  {estimate:{...f.estimate,paymaster:address(99)}},{estimate:{...f.estimate,callDigest:'0'.repeat(64)}},
 ])assert.throws(()=>quoteBaseWalletAction({...f,...mutation}),/exact wallet operation/);
 assert.throws(()=>quoteBaseWalletAction({...f,charge:{...f.charge,paymentMethod:'ADDITIONAL_BALANCE'}}),/prepaid/);
 assert.throws(()=>quoteBaseWalletAction({...f,now:f.estimate.expiresAt}),/expire/);
 assert.throws(()=>quoteBaseWalletAction({...f,verified:{...verified,runtime:{...verified.runtime,blockTimestamp:'1000'}}}),/checkpoint/);
 assert.throws(()=>baseAutonomousWallet({...verified,approvalSetDigest:'0x'+'0'.repeat(64)}),/launch required/);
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

test('signed operation verifies separate signatures and canonical nonce, owner and paymaster state',async()=>{
 const f=fixture(),{quote,action}=quoteBaseWalletAction(f);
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
    executionEnabled:[true],usedReservations:[false],getNonce:[9n],balanceOf:[900_000_000_000n],...changes.values};
   if(decoded.name==='usedReservations')assert.equal(decoded.args[0],proof.reservationId);
   if(decoded.name==='getNonce')assert.deepEqual([decoded.args[0].toLowerCase(),decoded.args[1]],[owner,0n]);
   return views.encodeFunctionResult(decoded.name,values[decoded.name]);
  }};}
 });
 const ready=await verifyBaseWalletReadyForBundlerCheck(bindings,transport({}));
 assert.equal(ready.requiredPrefundWei,'900000000000');
 assert.equal(ready.userOperationHash,hash);
 assert.equal(ready.status,'BASE_SIGNED_WALLET_STATE_PREREQUISITES_MET');
 assert.equal(ready.bundlerAdmissionVerified,false);
 const bundler={sourceId:'bundler',endpoint:'https://bundler.example/'};
 const methodHistory=[];
 const estimateTransport=(override={},chainId='0x2105',recommendation={maxFeePerGas:'0x10',maxPriorityFeePerGas:'0x1'})=>({...transport({}),async bundlerFetch(url,init){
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
   assert.equal(params[0].paymasterData,'0x'+operation.paymasterAndData.slice(106));
   assert.equal(params[0].signature,'0x'+'ff'.repeat(65));
   assert(!init.body.includes(operation.signature));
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
 const pimlico={...bundler,pimlicoFeeTier:'standard'};
 const priced=await verifyBaseWalletBundlerEstimate(bindings,pimlico,estimateTransport());
 assert.deepEqual(priced.feeRecommendation,{tier:'standard',maxFeePerGasWei:'16',maxPriorityFeePerGasWei:'1'});
 assert.deepEqual(methodHistory.slice(-2),['pimlico_getUserOperationGasPrice','eth_estimateUserOperationGas']);
 await assert.rejects(verifyBaseWalletBundlerEstimate(bindings,pimlico,estimateTransport({},'0x2105',
  {maxFeePerGas:'0x100000',maxPriorityFeePerGas:'0x1'})),/signed fee limits/);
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
  [{ownerRevision:[3n]},/owner, revision/],[{pendingRecovery:[address(13),19n,id('new proposal')]},/recovery/]])
  await assert.rejects(verifyBaseWalletReadyForBundlerCheck(bindings,transport({values})),error);
 await assert.rejects(verifyBaseWalletReadyForBundlerCheck(bindings,transport({code:'0x6000'})),/signer type/);
});
