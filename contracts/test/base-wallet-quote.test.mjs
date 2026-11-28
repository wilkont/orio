import test from 'node:test';
import assert from 'node:assert/strict';
import { Interface, id, sha256 } from 'ethers';
import { baseAutonomousWallet } from '../sdk/autonomous-wallet.mjs';
import { prepareBaseWalletAction,quoteBaseWalletAction,prepareReservedBaseWalletPermit } from '../sdk/base-wallet-quote.mjs';

const address=n=>'0x'+n.toString(16).padStart(40,'0');
const native='0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const entryPoint='0x4337084d9e255ff0702461cf8895ce9e3b5ff108';
const roles={controller:address(1),currency:address(2),'reserve-vault':address(3),
 master:native,'withdrawal-claims':address(5),'entry-point':entryPoint,paymaster:address(7),'wallet-factory':address(8)};
const verified={configuration:{chainId:'8453',controller:roles.controller,currency:roles.currency,vault:roles['reserve-vault'],
 master:roles.master,claims:roles['withdrawal-claims']},runtime:{status:'VERIFIED_LISTED_RUNTIME_ONLY',chainId:'8453',
 contractSetDigest:'a'.repeat(64),blockTimestamp:String(Date.parse('2026-11-28T21:40:00Z')/1000),
 contracts:Object.entries(roles).map(([role,address])=>({role,address}))},approvalSetDigest:id('synthetic activation')};
const batchAbi=new Interface(['function executeBatch((address target,uint256 value,bytes data)[] calls)']);
const tokenAbi=new Interface(['function approve(address,uint256)','function transfer(address,uint256)']);
const controllerAbi=new Interface(['function purchase(bytes32,uint256,uint256,uint256)']);
const owner=address(10),input={requestId:id('purchase-1'),version:'0',grossMasterUnits:'1000000',minimumAtoms:'989000000000000000'};
const now='2026-11-28T22:00:05.000Z';
function fixture(phase='PURCHASE',params=input){
 const action=prepareBaseWalletAction(verified,owner,phase,params);
 const estimate={...action,operationId:'bundled-operation:1',estimatedAt:'2026-11-28T22:00:00.000Z',
  expiresAt:'2026-11-28T22:01:00.000Z',feeObservation:{status:'UNFINALIZED_PRICE_ESTIMATE_ONLY',chainId:'8453',
   oracle:'0x420000000000000000000000000000000000000f',blockNumber:'1',blockHash:id('pricing'),
   blockTimestamp:String(Date.parse('2026-11-28T22:00:00Z')/1000),baseFeeWei:'100000',l1FeeWei:'20000000000',
   operatorFeeWei:'0',unsignedBundleBytes:'2048',outerGasLimit:'1500000',sources:['one','two']},
  feePolicy:{bundleOperationCount:1,executionGasLimit:'1200000',preVerificationGas:'50000',maxFeePerGasWei:'1000000',
   maxPriorityFeePerGasWei:'100000',bufferBps:10000,policyDigest:'1'.repeat(64),coverageDigest:'2'.repeat(64),attribution:{mode:'SEPARATE'}}};
 return {verified,account:owner,phase,input:params,estimate,charge:{transactionId:'wallet-flow:1',paymentAsset:`erc20:8453:${native}`,
  paymentKind:'STABLECOIN',paymentMethod:'PREPAID',rate:{unitsNumerator:'3',weiDenominator:'1000000000',evidenceDigest:'b'.repeat(64)}},now};
}

test('Base purchase plans one bounded quote for the exact approval and purchase calls',()=>{
 const f=fixture(),result=quoteBaseWalletAction(f);
 assert.equal(result.status,'UNSIGNED_BASE_WALLET_QUOTE');
 assert.equal(result.submitted,false);
 assert.equal(result.ledgerReserved,false);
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
