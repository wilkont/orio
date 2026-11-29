import test from 'node:test';
import assert from 'node:assert/strict';
import {Interface,Wallet} from 'ethers';
import {bytesToHex} from '@ethereumjs/util';
import {compileAutonomousContracts} from '../scripts/compile-autonomous.mjs';
import {createFixture} from './helpers/vm.mjs';

const artifacts=compileAutonomousContracts(true,true);
const ok=result=>assert.equal(result.execResult.exceptionError,undefined,bytesToHex(result.execResult.returnValue));
const rejected=result=>assert.notEqual(result.execResult.exceptionError,undefined);
const reference=(address,file,name)=>({address,api:new Interface(artifacts[file][name].abi)});

test('fixed rotation route preserves old funded claims and rolls back an underfunded or insufficient replacement',async()=>{
 const f=await createFixture(artifacts,8453,false);
 const asset=()=>f.deploy('test/AutonomousFixtures.sol','AutonomousTestAsset',[]);
 const old=await asset(),next=await asset();
 const rotation=await f.deploy('test/ReserveRotationFixture.sol','ReserveRotationFixture',[old.address]);
 const read=async(contract,method,args=[])=>(await f.read(contract,method,args))[0];
 const vault=reference(await read(rotation,'vault'),'src/ORIOReserveVault.sol','ORIOReserveVault');
 const claims=(address)=>reference(address,'src/ORIOWithdrawalClaims.sol','ORIOWithdrawalClaims');
 const oldClaims=claims(await read(rotation,'oldClaims'));
 const operatorKey=f.outsiderKey;
 const liquidityMaker=new Wallet(bytesToHex(operatorKey)).address;
 const recipient='0x'+'44'.repeat(20);
 const route=await f.deploy('src/ORIOFixedReserveExchangeRoute.sol','ORIOFixedReserveExchangeRoute',
  [vault.address,liquidityMaker,old.address,next.address,98n,100n,900n,f.time()+30n]);
 const balance=(token,account)=>read(token,'balanceOf',[account]);
 ok(await f.call(old,'mintFixture',[f.sender,1200n]));
 ok(await f.call(old,'approve',[vault.address,1200n]));
 ok(await f.call(rotation,'collect',[f.sender,1200n,100n]));
 ok(await f.call(rotation,'fund',[recipient,200n,0n]));
 assert.equal(await read(vault,'reserveUnits'),900n);
 assert.equal(await read(oldClaims,'totalOwed'),200n);
 rejected(await f.call(route,'swap',[old.address,next.address,900n,'0x'],operatorKey));
 const unchanged=async()=>{
  assert.equal((await read(vault,'masterAsset')).toLowerCase(),old.address);
  assert.equal(await read(vault,'reserveUnits'),900n);
  assert.equal(await balance(old,vault.address),1000n);
  assert.equal(await balance(old,oldClaims.address),200n);
  assert.equal(await balance(old,route.address),0n);
  assert.equal(await read(route,'used'),false);
 };
 const replace=(destination=next.address,data='0x',minimum=882n)=>f.call(rotation,'replace',[destination,route.address,data,minimum],operatorKey);
 const expired=await f.deploy('src/ORIOFixedReserveExchangeRoute.sol','ORIOFixedReserveExchangeRoute',
  [vault.address,liquidityMaker,old.address,next.address,98n,100n,900n,f.time()+1n]);
 f.advance(1);
 rejected(await f.call(rotation,'replace',[next.address,expired.address,'0x',882n],operatorKey));await unchanged();
 rejected(await replace());await unchanged(); // maker cannot fund
 ok(await f.call(next,'mintFixture',[liquidityMaker,1000n]));
 rejected(await replace());await unchanged(); // no maker allowance
 ok(await f.call(next,'approve',[route.address,882n],operatorKey));
 rejected(await replace(next.address,'0x01'));await unchanged(); // no caller data
 rejected(await replace(next.address,'0x',883n));await unchanged(); // quote minimum fails atomically
 assert.equal(await balance(next,liquidityMaker),1000n);
 assert.equal(await read(next,'allowance',[liquidityMaker,route.address]),882n);
 const done=await replace();ok(done);
 const trade=f.logs(done,route).find(log=>log.name==='ExactReserveExchanged');
 assert.deepEqual([...trade.args],[900n,882n]);
 assert.equal(await balance(old,vault.address),100n);
 assert.equal(await read(vault,'companyFees',[old.address]),100n);
 assert.equal(await balance(old,liquidityMaker),900n);
 assert.equal(await balance(next,vault.address),882n);
 assert.equal(await read(vault,'reserveUnits'),882n);
 assert.equal((await read(vault,'masterAsset')).toLowerCase(),next.address);
 const active=claims(await read(rotation,'currentClaims'));
 assert.notEqual(active.address,oldClaims.address);
 assert.equal((await read(active,'asset')).toLowerCase(),next.address);
 assert.equal(await read(active,'totalOwed'),0n);
 ok(await f.call(oldClaims,'claimFor',[recipient],operatorKey));
 assert.equal(await balance(old,recipient),200n);
 assert.equal(await read(oldClaims,'totalOwed'),0n);
 ok(await f.call(rotation,'fund',[recipient,20n,0n]));
 ok(await f.call(active,'claimFor',[recipient],operatorKey));
 assert.equal(await balance(next,recipient),20n);
 assert.equal(await read(route,'used'),true);
});
