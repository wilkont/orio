import test from 'node:test';
import assert from 'node:assert/strict';
import {Interface,Wallet,id} from 'ethers';
import {bytesToHex,createAddressFromString,hexToBytes} from '@ethereumjs/util';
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

test('rotation controller conserves price, supply and funded old claims through rule-triggered replacement',async()=>{
 const f=await createFixture(artifacts,8453);
 const holder=new Wallet(bytesToHex(f.key)),maker=new Wallet(bytesToHex(f.outsiderKey));
 const native='0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
 const tokenFile='test/AutonomousFixtures.sol',token='AutonomousTestAsset';
 await f.vm.stateManager.putCode(createAddressFromString(native),
  hexToBytes('0x'+artifacts[tokenFile][token].evm.deployedBytecode.object));
 const old=reference(native,tokenFile,token),next=await f.deploy(tokenFile,token,[]);
 const feed=()=>f.deploy(tokenFile,'AutonomousTestFeed',[]);
 const [a,b,c,d]=[await feed(),await feed(),await feed(),await feed()];
 const ctl=await f.deploy('src/ORIOBaseRotationController.sol','ORIOBaseRotationController',
  [a.address,b.address,holder.address,60,f.authority.address,
   [next.address,c.address,d.address,maker.address,1n,1n,1000_000_000n,f.time()+300n,25]]);
 const read=async(contract,method,args=[])=>(await f.read(contract,method,args))[0];
 const vault=reference(await read(ctl,'vault'),'src/ORIOReserveVault.sol','ORIOReserveVault');
 const currency=reference(await read(ctl,'currency'),'src/ORIOCurrency.sol','ORIOCurrency');
 const claims=address=>reference(address,'src/ORIOWithdrawalClaims.sol','ORIOWithdrawalClaims');
 const oldClaims=claims(await read(ctl,'payouts'));
 const route=await read(ctl,'replacementRoute');
 const recipient='0x'+'44'.repeat(20);
 const version=()=>read(ctl,'stateVersion');
 const rotate=async()=>f.call(ctl,'replaceImpairedMaster',[await version()],f.outsiderKey);
 ok(await f.govern(ctl,'activateIssuance',[id('fixture launch'),f.time()+120n]));
 ok(await f.call(old,'mintFixture',[holder.address,1000_000_000n]));
 ok(await f.call(old,'approve',[vault.address,1000_000_000n]));
 ok(await f.call(ctl,'purchase',[id('first rotation fixture purchase'),0,1000_000_000n,1]));
 const sync=async(feeds,price)=>{for(const item of feeds)ok(await f.call(item,'set',[price,f.time()]));};
 const withdrawal=async(asset,suffix)=>{
  const epochId=await read(ctl,'currentEpochId'),close=await read(ctl,'origin')+epochId*60n;
  const r={requestId:id(suffix),epochId,owner:holder.address,recipient,atoms:100n*10n**18n,
   minimumPayout:1,nonce:epochId,deadline:close+120n,payoutAsset:asset};
  return {r,sig:holder.signingKey.sign(await read(ctl,'withdrawalHash',[r])).serialized,close};
 };
 const requested=await withdrawal(native,'funded old payout');
 ok(await f.call(ctl,'enqueue',[requested.r,requested.sig],f.outsiderKey));
 await sync([a,b],98_000_000n);
 rejected(await rotate()); // cannot replace during an admitted epoch
 await sync([a,b],100_000_000n);
 f.setTime(requested.close);
 ok(await f.call(ctl,'settleEpoch',[],f.outsiderKey));
 assert.equal(await read(oldClaims,'totalOwed'),99_000_000n);
 rejected(await rotate()); // healthy old asset
 const unchanged={price:await read(ctl,'referencePriceUsd36'),supply:await read(currency,'totalSupply'),
  holder:await read(currency,'balanceOf',[holder.address]),rounding:await read(ctl,'roundingUsd54'),
  fees:await read(vault,'companyFees',[native]),reserve:await read(vault,'reserveUnits')};
 const oldConsent=await withdrawal(native,'unused old-asset authorization');
 await sync([a,b],98_000_000n);
 await sync([c,d],98_000_000n);
 rejected(await rotate()); // replacement distressed
 await sync([c,d],100_000_000n);
 rejected(await rotate()); // maker has not funded and allowed the route
 ok(await f.call(next,'mintFixture',[maker.address,unchanged.reserve]));
 ok(await f.call(next,'approve',[route,unchanged.reserve],f.outsiderKey));
 await sync([c,d],99_600_000n); // in band but insufficient to support the unchanged liability
 rejected(await rotate());
 assert.equal(await read(vault,'reserveUnits'),unchanged.reserve);
 assert.equal(await read(oldClaims,'totalOwed'),99_000_000n);
 assert.equal(await read(next,'allowance',[maker.address,route]),unchanged.reserve);
 await sync([c,d],100_000_000n);
 const result=await rotate();ok(result);
 const event=f.logs(result,ctl).find(l=>l.name==='MasterReplaced').args;
 assert.equal(event.outgoing,unchanged.reserve);assert.equal(event.received,unchanged.reserve);
 assert.equal(event.oldClaims,oldClaims.address);
 assert.equal(await read(ctl,'masterGeneration'),1n);
 assert.equal(await read(ctl,'referencePriceUsd36'),unchanged.price);
 assert.equal(await read(currency,'totalSupply'),unchanged.supply);
 assert.equal(await read(currency,'balanceOf',[holder.address]),unchanged.holder);
 assert.equal(await read(ctl,'roundingUsd54'),unchanged.rounding);
 assert.equal(await read(vault,'companyFees',[native]),unchanged.fees);
 assert.equal(await read(vault,'companyFees',[next.address]),0n);
 rejected(await f.call(ctl,'enqueue',[oldConsent.r,oldConsent.sig],f.outsiderKey));
 rejected(await rotate());
 ok(await f.call(oldClaims,'claimFor',[recipient],f.outsiderKey));
 assert.equal(await read(old,'balanceOf',[recipient]),99_000_000n);
 const active=claims(await read(ctl,'payouts'));
 assert.equal(await read(active,'totalOwed'),0n);
 const target=await withdrawal(next.address,'new-generation authorization');
 ok(await f.call(ctl,'enqueue',[target.r,target.sig],f.outsiderKey));
 f.setTime(target.close);
 ok(await f.call(ctl,'settleEpoch',[],f.outsiderKey));
 const owed=await read(active,'totalOwed');
 assert.ok(owed>0n);
 ok(await f.call(active,'claimFor',[recipient],f.outsiderKey));
 assert.equal(await read(next,'balanceOf',[recipient]),owed);
 ok(await f.call(ctl,'deliverRetiredCompanyFees',[unchanged.fees],f.outsiderKey));
 assert.equal(await read(old,'balanceOf',[holder.address]),unchanged.fees);
});
