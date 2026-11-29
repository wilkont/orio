import test from 'node:test';
import assert from 'node:assert/strict';
import { AbiCoder, Interface, Wallet, ZeroAddress, ZeroHash, concat, id, keccak256, toBeHex } from 'ethers';
import { bytesToHex, createAddressFromString } from '@ethereumjs/util';
import { compileContracts } from '../scripts/compile.mjs';
import { createFixture } from './helpers/vm.mjs';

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
