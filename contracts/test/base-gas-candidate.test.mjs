import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import { AbiCoder, Interface, Wallet, ZeroAddress, ZeroHash, concat, id, keccak256, toBeHex } from 'ethers';
import { bytesToHex, createAddressFromString } from '@ethereumjs/util';
import { compileContracts } from '../scripts/compile.mjs';
import { createFixture } from './helpers/vm.mjs';
import {observeBaseWalletRecovery} from '../sdk/base-wallet-recovery-status.mjs';
import {quoteBaseRecoveryRelay,verifyBaseRecoveryRelayConsent} from '../sdk/base-wallet-recovery-relay.mjs';

const artifacts=compileContracts(true,undefined,true), file='src/ORIOBaseGasContracts.sol';
const entrySource='@account-abstraction/contracts/core/EntryPoint.sol';
const entryAddress='0x4337084d9e255ff0702461cf8895ce9e3b5ff108';
const entry={address:entryAddress,api:new Interface(artifacts[entrySource].EntryPoint.abi)};
const permitType='tuple(bytes32 reservationId,bytes32 quoteDigest,bytes32 paymentAsset,uint256 maximumPaymentUnits,uint256 maximumNetworkWei,uint48 validAfter,uint48 validUntil,uint64 revision)';
const coder=AbiCoder.defaultAbiCoder();
const ok=r=>assert.equal(r.execResult.exceptionError,undefined,bytesToHex(r.execResult.returnValue));
const rejected=r=>assert.notEqual(r.execResult.exceptionError,undefined);

async function localEntry(f){
 const original=await f.deploy(entrySource,'EntryPoint',[]);
 const code=await f.vm.stateManager.getCode(createAddressFromString(original.address));
 // Disconnected fixture only. The operation below uses a pre-created sender;
 // the local EntryPoint's embedded SenderCreator belongs to the original fixture address.
 await f.vm.stateManager.putCode(createAddressFromString(entryAddress),code);
 return keccak256(code);
}

test('Base candidates pin EntryPoint and paymaster, start paused, and process user-consented gas with zero wallet ETH',async()=>{
 const f=await createFixture(artifacts,8453);
 await assert.rejects(f.deploy(file,'ORIOBaseTreasuryPaymaster',[id('absent code'),f.authority.address]),/deployment/);
 const entryHash=await localEntry(f);
 await assert.rejects(f.deploy(file,'ORIOBaseTreasuryPaymaster',[id('wrong code'),f.authority.address]),/deployment/);
 await assert.rejects(f.deploy('src/ORIOTreasuryPaymaster.sol','ORIOTreasuryPaymaster',[entryAddress,f.authority.address]),/deployment/);
 const pm=await f.deploy(file,'ORIOBaseTreasuryPaymaster',[entryHash,f.authority.address]);
 const pmHash=keccak256(await f.vm.stateManager.getCode(createAddressFromString(pm.address)));
 await assert.rejects(f.deploy(file,'ORIOBaseRecoverableGasAccountFactory',[entryHash,pm.address,id('wrong paymaster code')]),/deployment/);
 const factory=await f.deploy(file,'ORIOBaseRecoverableGasAccountFactory',[entryHash,pm.address,pmHash]);
 assert.equal((await f.read(pm,'executionEnabled'))[0],false);
 assert.equal((await f.read(pm,'reservationSigner'))[0],ZeroAddress);
 assert.equal((await f.read(entry,'balanceOf',[pm.address]))[0],0n);
 assert.equal((await f.read(factory,'entryPointCodeHash'))[0],entryHash);
 assert.equal((await f.read(factory,'paymasterCodeHash'))[0],pmHash);
 const user=new Wallet(bytesToHex(f.outsiderKey)),operator=new Wallet(bytesToHex(f.key));
 const guardians=['0x'+'11'.repeat(20),'0x'+'22'.repeat(20)];
 const args=[user.address,guardians,2,172800,ZeroHash];
 const predicted=(await f.read(factory,'getAddress',args))[0];
 const account={address:predicted,api:new Interface(artifacts[file].ORIOBaseRecoverableGasAccount.abi)};
 ok(await f.call(factory,'createAccount',args));ok(await f.call(factory,'createAccount',args));
 assert.equal((await f.read(account,'owner'))[0],user.address);
 assert.equal((await f.read(account,'paymaster'))[0].toLowerCase(),pm.address.toLowerCase());
 const target=await f.deploy('test/GasExecutionTarget.sol','GasExecutionTarget',[]);
 const reservationId=id('base-shaped reserved prepaid gas');
 const makeOperation=async()=>{
  const header=concat([pm.address,toBeHex(800000,16),toBeHex(100000,16)]);
  const op={sender:predicted,nonce:(await f.read(entry,'getNonce',[predicted,0]))[0],initCode:'0x',
   callData:account.api.encodeFunctionData('execute',[target.address,0,target.api.encodeFunctionData('record',[42])]),
   accountGasLimits:concat([toBeHex(800000,16),toBeHex(300000,16)]),preVerificationGas:100000n,
   gasFees:concat([toBeHex(1000000000,16),toBeHex(1000000000,16)]),paymasterAndData:header,signature:'0x'};
  const permit={reservationId,quoteDigest:id('synthetic Base gas quote'),paymentAsset:id('synthetic prepaid USDC'),
   maximumPaymentUnits:1000000n,maximumNetworkWei:10n**16n,validAfter:f.time()-1n,validUntil:f.time()+60n,
   revision:(await f.read(pm,'revision'))[0]};
  const digest=(await f.read(pm,'permitHash',[op,permit]))[0];
  const consent=(await f.read(account,'authorizationHash',[digest]))[0];
  op.paymasterAndData=concat([header,coder.encode([permitType,'bytes','bytes'],[permit,user.signingKey.sign(consent).serialized,operator.signingKey.sign(digest).serialized])]);
  const opHash=(await f.read(entry,'getUserOpHash',[op]))[0];
  op.signature=user.signingKey.sign((await f.read(account,'authorizationHash',[opHash]))[0]).serialized;
  return op;
 };
 const submit=async()=>f.call(entry,'handleOps',[[await makeOperation()],f.sender]);
 const funded=await f.call(pm,'deposit',[],f.key,10n**18n);ok(funded);
 const deposited=f.logs(funded,entry).filter(l=>l.name==='Deposited');
 assert.equal(deposited.length,1);
 assert.equal(deposited[0].args.account.toLowerCase(),pm.address.toLowerCase());
 assert.equal(deposited[0].args.totalDeposit,10n**18n);
 rejected(await submit());
 assert.equal((await f.read(pm,'usedReservations',[reservationId]))[0],false);
 ok(await f.govern(pm,'configure',[operator.address,true,0]));
 const outcome=await submit();ok(outcome);
 const event=f.logs(outcome,entry).find(l=>l.name==='UserOperationEvent');
 assert.equal(event.args.success,true);
 assert.ok(event.args.actualGasCost>0n);
 assert.equal((await f.read(entry,'balanceOf',[pm.address]))[0],10n**18n-event.args.actualGasCost);
 assert.equal((await f.read(pm,'usedReservations',[reservationId]))[0],true);
 assert.equal(await f.balance(predicted),0n);
 rejected(await submit());
});

test('Base-only gas candidate rejects Sepolia even at the pinned EntryPoint address',async()=>{
 const f=await createFixture(artifacts,84532),entryHash=await localEntry(f);
 await assert.rejects(f.deploy(file,'ORIOBaseTreasuryPaymaster',[entryHash,f.authority.address]),/deployment/);
});

test('two-source Base recovery status follows actual factory-enrolled account freeze, delay and replacement',async()=>{
 const f=await createFixture(artifacts,8453),entryHash=await localEntry(f);
 const runtime=target=>f.vm.stateManager.getCode(createAddressFromString(target));
 const pm=await f.deploy(file,'ORIOBaseTreasuryPaymaster',[entryHash,f.authority.address]);
 const pmHash=keccak256(await runtime(pm.address));
 const factory=await f.deploy(file,'ORIOBaseRecoverableGasAccountFactory',[entryHash,pm.address,pmHash]);
 const owner=new Wallet(bytesToHex(f.outsiderKey)),replacement=new Wallet('0x'+'55'.repeat(32));
 const guardians=['33','44'].map(k=>new Wallet('0x'+k.repeat(32))).sort((a,b)=>BigInt(a.address)<BigInt(b.address)?-1:1);
 const addresses=guardians.map(g=>g.address.toLowerCase()),salt=id('synthetic recovery salt');
 const args=[owner.address,addresses,2,172800,salt];
 const predicted=(await f.read(factory,'getAddress',args))[0].toLowerCase();
 ok(await f.call(factory,'createAccount',args));
 const artifact=artifacts[file].ORIOBaseRecoverableGasAccount;
 const account={address:predicted,api:new Interface(artifact.abi)};
 const initCodeHash=keccak256('0x'+artifact.evm.bytecode.object+
  account.api.encodeDeploy([entryHash,pm.address,pmHash,owner.address,addresses,2,172800]).slice(2));
 const sha=b=>createHash('sha256').update(b).digest('hex');
 const roles=[['entry-point',entry],['paymaster',pm],['wallet-factory',factory]];
 const runtimeManifest=Buffer.from(JSON.stringify({schemaVersion:1,chainId:'8453',contracts:await Promise.all(roles.map(async ([role,c])=>
  ({role,address:c.address,runtimeSha256:sha(await runtime(c.address))})))}));
 const enrollment={schemaVersion:1,chainId:'8453',account:predicted,contractSetDigest:sha(runtimeManifest),
  walletRuntimeSha256:sha(await runtime(predicted)),initCodeHash,salt,guardians:addresses,threshold:'2',delaySeconds:'172800'};
 const pack=e=>{const enrollmentBytes=Buffer.from(JSON.stringify(e));return {enrollmentBytes,expectedEnrollmentDigest:sha(enrollmentBytes)};};
 const blockHash=id('disconnected recovery checkpoint'),pin={blockHash,requireCanonical:true};
 let queue=Promise.resolve();
 const reader=(sourceId,alternateOwner=false)=>({sourceId,async request(method,params){
  if(method==='eth_chainId')return '0x2105';
  if(method==='eth_getBlockByNumber')return {number:'0x1',hash:blockHash,timestamp:'0x'+f.time().toString(16)};
  assert.deepEqual(params[1],pin);
  if(method==='eth_getCode')return bytesToHex(await runtime(params[0]));
  assert.equal(method,'eth_call');
  const {to,data}=params[0],contract=[factory,pm,account].find(x=>x.address===to);
  assert.ok(contract);
  const fn=contract.api.getFunction(data.slice(0,10)),args=contract.api.decodeFunctionData(fn,data);
  const job=queue.then(async()=>{
   if(alternateOwner&&fn.name==='owner')return contract.api.encodeFunctionResult(fn,[replacement.address]);
   return contract.api.encodeFunctionResult(fn,await f.read(contract,fn.name,[...args]));
  });
  queue=job.then(()=>{},()=>{});
  return job;
 }});
 const get=extra=>observeBaseWalletRecovery({...pack(enrollment),runtimeManifest,first:reader('one'),second:reader('two'),
  nowSeconds:Number(f.time()),...extra});
 const recovery={...pack(enrollment),runtimeManifest,first:reader('relay-one'),second:reader('relay-two')};
 const nowString=(difference=0)=>new Date((Number(f.time())+difference)*1000).toISOString();
 const relayInput=()=>({recovery,relayer:f.sender,now:nowString(),
  fee:{estimatedAt:nowString(-1),expiresAt:nowString(60),executionGasLimit:'100000',maxFeePerGasWei:'10',
   l1DataFeeCapWei:'20',otherNetworkFeeCapWei:'30'},
  rate:{unitsNumerator:'1',weiDenominator:'1',evidenceDigest:'f'.repeat(64)}});
 assert.equal((await get()).state,'NO_PENDING_RECOVERY');
 await assert.rejects(quoteBaseRecoveryRelay(relayInput()),/ready pending proposal/);
 await assert.rejects(get({second:reader('two',true)}),/providers disagree/);
 await assert.rejects(get(pack({...enrollment,salt:id('different factory salt')})),/not bound/);
 await assert.rejects(get(pack({...enrollment,walletRuntimeSha256:'a'.repeat(64)})),/runtime code changed/);
 const expiry=f.time()+60n,digest=(await f.read(account,'recoveryHash',[replacement.address,expiry]))[0];
 const approvals=guardians.map(g=>[g.address,g.signingKey.sign(digest).serialized]);
 ok(await f.call(account,'proposeRecovery',[replacement.address,expiry,approvals]));
 const pending=await get();
 assert.equal(pending.state,'WAITING_DELAY');
 assert.equal(pending.oldOwnerExecutionFrozen,true);
 assert.equal(pending.pending.readyAt,String(f.time()+172800n));
 assert.equal(pending.pending.authorization,digest);
 assert.equal(pending.gasRelayerQualified,false);
 await assert.rejects(quoteBaseRecoveryRelay(relayInput()),/ready pending proposal/);
 f.advance(172800);
 assert.equal((await get()).state,'READY_AT_CHECKPOINT');
 const draft=await quoteBaseRecoveryRelay(relayInput());
 assert.equal(draft.quote.ownerRef,replacement.address.toLowerCase());
 assert.equal(draft.quote.action,'OTHER');
 assert.equal(draft.quote.maximumPaymentUnits,'1000050');
 assert.equal(draft.intent.value,'0');
 const argsForRelay=[digest,0n,1n,f.time()+60n,f.sender];
 assert.equal(draft.intent.data,account.api.encodeFunctionData('finalizeRecoveryFor',argsForRelay));
 const {domain,types,value}=draft.consent;
 const sign=w=>w.signTypedData(domain,types,value);
 const signed={...relayInput(),quote:draft.quote,signature:await sign(replacement)};
 await assert.rejects(verifyBaseRecoveryRelayConsent({...signed,signature:await sign(owner)}),/replacement owner/);
 await assert.rejects(verifyBaseRecoveryRelayConsent({...signed,now:nowString(60)}),/expire/);
 await assert.rejects(verifyBaseRecoveryRelayConsent({...signed,relayer:'0x'+'8'.repeat(40)}),/exact pending proposal/);
 await assert.rejects(verifyBaseRecoveryRelayConsent({...signed,quote:{...draft.quote,maximumNetworkWei:'1'}}),/quote has changed/);
 const authorization=await verifyBaseRecoveryRelayConsent(signed);
 assert.equal(authorization.authorization.ownerRef,replacement.address.toLowerCase());
 assert.equal(authorization.authorization.quoteDigest,draft.quote.digest);
 assert.equal(authorization.ledgerReserved,false);
 assert.equal(authorization.submitted,false);
 assert.deepEqual(await verifyBaseRecoveryRelayConsent(signed),authorization);
 rejected(await f.call(account,'finalizeRecoveryFor',argsForRelay,f.outsiderKey));
 for(const [index,value] of [[0,id('replaced proposal')],[1,1n],[2,2n]]){
  const changed=[...argsForRelay];changed[index]=value;
  rejected(await f.call(account,'finalizeRecoveryFor',changed));
 }
 assert.equal((await get()).state,'READY_AT_CHECKPOINT');
 f.advance(60);
 rejected(await f.call(account,'finalizeRecoveryFor',argsForRelay));
 assert.equal((await get()).state,'READY_AT_CHECKPOINT');
 const renewed=await quoteBaseRecoveryRelay(relayInput());
 const renewedInput={...relayInput(),quote:renewed.quote,
  signature:await replacement.signTypedData(renewed.consent.domain,renewed.consent.types,renewed.consent.value)};
 assert.equal((await verifyBaseRecoveryRelayConsent(renewedInput)).intent.data,renewed.intent.data);
 const finalized=await f.transact(renewed.intent.data,account.address);
 ok(finalized);
 assert.equal(f.logs(finalized,account).filter(log=>log.name==='OwnerRecovered').length,1);
 rejected(await f.transact(renewed.intent.data,account.address));
 const recovered=await get();
 assert.equal(recovered.owner,replacement.address.toLowerCase());
 assert.equal(recovered.ownerRevision,'1');
 assert.equal(recovered.recoveryNonce,'1');
 assert.equal(recovered.oldOwnerExecutionFrozen,false);
 assert.equal(recovered.submitted,false);
 await assert.rejects(verifyBaseRecoveryRelayConsent(renewedInput),/ready pending proposal/);
});
