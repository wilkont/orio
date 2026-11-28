import test from 'node:test';
import assert from 'node:assert/strict';
import { Interface, TypedDataEncoder, Wallet, ZeroHash, id } from 'ethers';
import { bytesToHex, createAddressFromString, hexToBytes } from '@ethereumjs/util';
import { compileAutonomousContracts } from '../scripts/compile-autonomous.mjs';
import { createFixture } from './helpers/vm.mjs';

const factoryFile='src/ORIOBaseLaunchController.sol',factoryName='ORIOBaseLaunchController';
const masterAddress='0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const artifacts=compileAutonomousContracts(true);
const ok=result=>assert.equal(result.execResult.exceptionError,undefined,bytesToHex(result.execResult.returnValue));
const rejected=result=>assert.notEqual(result.execResult.exceptionError,undefined);
const child=(address,path,name)=>({address,api:new Interface(artifacts[path][name].abi)});
const launchArgs=(a,b,company,authority)=>[a.address,b.address,company,60,authority];
const fakeFeed=vm=>vm.deploy('test/AutonomousFixtures.sol','AutonomousTestFeed',[]);

test('Base-only candidate starts closed, permits one accountable launch, then settles withdrawals without launch authority',async()=>{
 const f=await createFixture(artifacts,8453),owner=new Wallet(bytesToHex(f.key)),outsider=new Wallet(bytesToHex(f.outsiderKey));
 const [a,b]=[await fakeFeed(f),await fakeFeed(f)];
 const args=launchArgs(a,b,owner.address,f.authority.address);
 await assert.rejects(f.deploy(factoryFile,factoryName,args),/deployment/); // no native asset in disconnected state
 const tokenFile='test/AutonomousFixtures.sol',tokenName='AutonomousTestAsset';
 // Fixture code at Circle's address is a disconnected test only; no RPC or customer asset.
 const code=artifacts[tokenFile][tokenName].evm.deployedBytecode.object;
 await f.vm.stateManager.putCode(createAddressFromString(masterAddress),hexToBytes('0x'+code));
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
 rejected(await f.call(controller,'activateIssuance',[record],f.outsiderKey));
 rejected(await f.call(controller,'activateIssuance',[record],f.key));
 rejected(await f.govern(controller,'activateIssuance',[ZeroHash]));
 ok(await f.call(a,'set',[99_000_000,f.time()]));
 ok(await f.call(b,'set',[99_000_000,f.time()]));
 rejected(await f.govern(controller,'activateIssuance',[record]));
 assert.equal((await f.read(controller,'launchApprovalDigest'))[0],ZeroHash);
 ok(await f.call(a,'set',[100_000_000,f.time()]));
 ok(await f.call(b,'set',[100_000_000,f.time()]));
 const activated=await f.govern(controller,'activateIssuance',[record]);ok(activated);
 assert.equal(f.logs(activated,controller).find(log=>log.name==='IssuanceActivated').args[0],record);
 rejected(await f.govern(controller,'activateIssuance',[id('replacement approval')]));
 assert.equal((await f.read(controller,'launchApprovalDigest'))[0],record);
 ok(await f.call(controller,'purchase',purchase));
 const atoms=(await f.read(currency,'balanceOf',[owner.address]))[0];
 assert.equal(atoms,990_000_000_000_000_000n);
 const origin=(await f.read(controller,'origin'))[0],epochId=(await f.read(controller,'currentEpochId'))[0],close=origin+epochId*60n;
 const request={requestId:id('public full payout'),epochId,owner:owner.address,recipient:outsider.address,atoms,minimumPayout:980_100n,nonce:1n,deadline:close+120n};
 const types={Withdrawal:[['requestId','bytes32'],['epochId','uint256'],['owner','address'],['recipient','address'],
  ['atoms','uint256'],['minimumPayout','uint256'],['nonce','uint256'],['deadline','uint48']].map(([name,type])=>({name,type}))};
 const digest=TypedDataEncoder.hash({name:'ORIO Autonomous Withdrawal',version:'1',chainId:8453,verifyingContract:controller.address},types,request);
 ok(await f.call(controller,'enqueue',[request,owner.signingKey.sign(digest).serialized],f.outsiderKey));
 f.setTime(close);
 ok(await f.call(controller,'settleEpoch',[],f.outsiderKey));
 ok(await f.call(payouts,'claimFor',[outsider.address],f.outsiderKey));
 assert.equal((await f.read(master,'balanceOf',[outsider.address]))[0],980_100n);
 assert.equal((await f.read(currency,'totalSupply'))[0],0n);
 for(const name of ['pause','unpause','setLaunchAuthority','sweep','upgradeToAndCall']) assert.equal(controller.api.hasFunction(name),false);
});

test('Base launch controller refuses a qualification chain',async()=>{
 const f=await createFixture(artifacts,84532),[a,b]=[await fakeFeed(f),await fakeFeed(f)];
 await assert.rejects(f.deploy(factoryFile,factoryName,launchArgs(a,b,f.sender,f.authority.address)),/deployment/);
});
