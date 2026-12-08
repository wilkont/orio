import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,sign} from 'node:crypto';
import {Interface,Transaction,Wallet,getCreateAddress,id,sha256} from 'ethers';
import {bytesToHex,createAddressFromString,hexToBytes} from '@ethereumjs/util';
import {createBlock} from '@ethereumjs/block';
import {createTxFromRLP} from '@ethereumjs/tx';
import {runTx} from '@ethereumjs/vm';
import {compileAutonomousContracts} from '../scripts/compile-autonomous.mjs';
import {prepareBaseRotationController} from '../scripts/prepare-base-rotation-controller.mjs';
import {createFixture} from './helpers/vm.mjs';
import {observeBaseRotationState} from '../sdk/base-rotation-state.mjs';
import {baseRotationDeploymentReadScope,observeInactiveBaseRotationDeployment} from '../sdk/base-rotation-deployment.mjs';
import {baseRotationDeploymentReader} from '../scripts/verify-base-rotation-deployment.mjs';
import {rotationPreflightReader,verifyBaseRotationPreflight} from '../scripts/verify-base-rotation-preflight.mjs';
import {prepareAuthorizedBaseRotation,rotationSpendPermitBytes,verifyRotationSpendPermit}
 from '../scripts/prepare-base-rotation-authorization.mjs';
import {verifyBaseRotationFees} from '../scripts/verify-base-rotation-fees.mjs';
import {verifyBaseRotationOpening} from '../scripts/verify-base-rotation-opening.mjs';
import {circleImplementationSlot,HttpsBaseDeploymentBalanceReader,HttpsBaseFeeReader,HttpsBaseReserveCustodyReader}
 from '../../services/control-foundation/src/chain-rpc.ts';
import {baseRotationWallet} from '../sdk/autonomous-wallet.mjs';
import {observeFinalizedBaseRotation} from '../sdk/base-rotation-receipt.mjs';
import {observePostRotationPayout} from '../sdk/base-rotation-payout.mjs';
import {observeBaseRotationTransfer} from '../sdk/base-rotation-transfer.mjs';
import {observeBaseReplacementExecution} from '../sdk/base-rotation-execution.mjs';
import {observeRetiredBaseCompanyDelivery} from '../sdk/base-rotation-retired-fees.mjs';
import {observeBaseRotationHistory} from '../sdk/base-rotation-history.mjs';
import {gasDigest} from '../../services/control-foundation/src/gas-policy.ts';
import {autonomousConfiguration} from '../../services/control-foundation/src/finalized-autonomous.ts';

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

test('rotation controller conserves price, supply and funded old claims through rule-triggered replacement',async t=>{
 const f=await createFixture(artifacts,8453);
 const holder=new Wallet(bytesToHex(f.key)),maker=new Wallet(bytesToHex(f.outsiderKey));
 const native='0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
 const tokenFile='test/AutonomousFixtures.sol',token='AutonomousTestAsset';
 await f.vm.stateManager.putCode(createAddressFromString(native),
  hexToBytes('0x'+artifacts[tokenFile][token].evm.deployedBytecode.object));
 const old=reference(native,tokenFile,token),next=await f.deploy(tokenFile,token,[]);
 const feed=()=>f.deploy(tokenFile,'AutonomousTestFeed',[]);
 const [a,b,c,d]=[await feed(),await feed(),await feed(),await feed()];
 const implementation=await f.deploy(tokenFile,token,[]);
 const feeOracle='0x420000000000000000000000000000000000000f';
 await f.vm.stateManager.putCode(createAddressFromString(feeOracle),
  hexToBytes('0x'+artifacts[tokenFile][token].evm.deployedBytecode.object));
 for(const item of [a,b,c,d])ok(await f.call(item,'set',[100_000_000n,f.time()]));
 const code=async addr=>bytesToHex(await f.vm.stateManager.getCode(createAddressFromString(addr)));
 const externalRoles={'original-master':native,'replacement-master':next.address,'launch-authority':f.authority.address,
  'original-source-first':a.address,'original-source-second':b.address,'replacement-source-first':c.address,'replacement-source-second':d.address,
  'master-implementation':implementation.address,'base-fee-oracle':feeOracle};
 const externalManifest=Buffer.from(JSON.stringify({schemaVersion:1,chainId:'8453',contracts:await Promise.all(
  Object.entries(externalRoles).map(async ([role,address])=>({role,address,runtimeSha256:sha256(await code(address)).slice(2)})))}));
 const nonce=String((await f.vm.stateManager.getAccount(createAddressFromString(f.sender))).nonce);
 const config={schemaVersion:1,chainId:'8453',releaseDigest:'a'.repeat(64),externalContractSetDigest:sha256(externalManifest).slice(2),
  deployer:f.sender,deployerNonce:nonce,companyRecipient:holder.address.toLowerCase(),launchAuthority:f.authority.address,
  initialSources:[a.address,b.address],admissionSeconds:'60',replacement:{asset:next.address,sources:[c.address,d.address],
   maker:maker.address.toLowerCase(),numerator:'1',denominator:'1',maximumInput:'1000000000',deadline:String(f.time()+300n),
   maximumLossBps:'25'}};
 const bytesOf=value=>Buffer.from(JSON.stringify(value));
 const pinOf=bytes=>sha256(bytes).slice(2);
 const prepared=bytes=>prepareBaseRotationController(bytes,pinOf(bytes),()=>artifacts);
 const bytes=bytesOf(config),handoff=prepared(bytes);
 assert.deepEqual(handoff,prepared(bytes));
 assert.throws(()=>prepareBaseRotationController(bytes,'c'.repeat(64),()=>assert.fail('untrusted config compiled')),/SHA-256/);
 assert.throws(()=>prepared(bytesOf({...config,chainId:'84532'})),/rotation configuration/);
 assert.throws(()=>prepared(bytesOf({...config,replacement:{...config.replacement,sources:[a.address,d.address]}})),/rotation configuration/);
 assert.throws(()=>prepared(bytesOf({...config,replacement:{...config.replacement,maximumInput:String(1n<<256n)}})),/rotation configuration/);
 assert.throws(()=>prepared(bytesOf({...config,replacement:{...config.replacement,maximumLossBps:'10001'}})),/rotation configuration/);
 assert.equal(handoff.signed,false);assert.equal(handoff.submitted,false);assert.equal(handoff.financialExecutionEnabled,false);
 let requests=Promise.resolve();
 const vmCall=(params)=>{
  const result=requests.then(async()=>{
   const common=f.vm.common,block=createBlock({header:{number:1n,timestamp:f.time(),gasLimit:30000000n,baseFeePerGas:7n}},{common});
   const value=await f.vm.evm.runCall({to:createAddressFromString(params[0].to),caller:createAddressFromString(f.sender),
    data:hexToBytes(params[0].data),isStatic:true,skipNonceIncrement:true,block});
   ok(value);return bytesToHex(value.execResult.returnValue);
  });
  requests=result.then(()=>{},()=>{});return result;
 };
 const handoffBytes=bytesOf(handoff),handoffSha256=pinOf(handoffBytes);
 const openingBlockHash=id('pre-rotation deployment block'),openingTime=f.time();
 const openingPin={blockHash:openingBlockHash,requireCanonical:true};
 const pricingBlockHash=id('rotation price observation'),pricingPin={blockHash:pricingBlockHash,requireCanonical:true};
 const asHex=n=>'0x'+BigInt(n).toString(16);
 const gasLimit='16000000';
 const word=address=>'0x'+address.slice(2).padStart(64,'0');
 const priceWord=(updated,answer=100_000_000n)=>a.api.encodeFunctionResult('latestRoundData',[1n,answer,updated,updated,1n]);
 const preReader=(sourceId,drift={},limit=gasLimit)=>{
  let pending=0;
  return rotationPreflightReader(handoffBytes,handoffSha256,limit,{sourceId,endpoint:'https://qualification.invalid'},async(_url,options)=>{
   const {method,params}=JSON.parse(options.body);
   const body=result=>Response.json({jsonrpc:'2.0',id:1,result});
   if(method==='eth_chainId')return body('0x2105');
   if(method==='eth_getBlockByNumber')return body({number:'0x1',hash:openingBlockHash,timestamp:asHex(openingTime)});
   if(method==='eth_getTransactionCount'&&params[1]==='pending'){
    assert.equal(params[0],f.sender);pending++;
    return body(asHex(drift.pendingDrift&&pending>1||drift.lateNonce&&pending>2?BigInt(nonce)+1n:nonce));
   }
   if(method==='eth_getCode'&&params[0]===feeOracle&&params[1]?.blockHash===pricingBlockHash){
    assert.deepEqual(params[1],pricingPin);return body(drift.oracleDrift?'0x01':await code(feeOracle));
   }
   assert.deepEqual(params.at(-1),openingPin);
   if(method==='eth_getCode')return body(await code(params[0]));
   if(method==='eth_getTransactionCount')return body(asHex(params[0]===drift.occupied?1n:
    (await f.vm.stateManager.getAccount(createAddressFromString(params[0])))?.nonce??0n));
   if(method==='eth_getStorageAt'){
    assert.deepEqual(params.slice(0,2),[native,circleImplementationSlot]);
    return body(word(drift.pointer??implementation.address));
   }
   assert.equal(method,'eth_call');
   if(!Object.hasOwn(params[0],'to')){
    assert.equal(params.length,2);
    assert.deepEqual(params[0],{from:f.sender,data:handoff.initCode,gas:asHex(limit),value:'0x0'});
    const result=requests.then(async()=>{
     await f.vm.stateManager.checkpoint();
     try{
      const receipt=await f.transact(params[0].data,undefined,f.key,0n,BigInt(params[0].gas));
      ok(receipt);assert.equal(receipt.createdAddress.toString(),handoff.controller);
      const runtime=await code(handoff.controller);
      if(drift.runtime)return '0x'+(runtime.slice(2,4)==='00'?'01':'00')+runtime.slice(4);
      if(drift.immutable){
       const prefix=2+2*handoff.controllerRuntime.slots.origin[0];
       return runtime.slice(0,prefix)+'00'.repeat(32)+runtime.slice(prefix+64);
      }
      return runtime;
     }finally{await f.vm.stateManager.revert();}
    });
    requests=result.then(()=>{},()=>{});return body(await result);
   }
   if(params[0].to===native&&params[0].data==='0x5c975abb')return body('0x'+(drift.paused?'1':'0').padStart(64,'0'));
   if(params[0].to===a.address&&params[0].data===a.api.encodeFunctionData('latestRoundData')){
    if(drift.stale)return body(priceWord(openingTime-301n));
    if(drift.depeg)return body(priceWord(openingTime,99_400_000n));
    if(drift.disagreement)return body(priceWord(openingTime,100_100_000n));
   }
   return body(await vmCall(params));
  });
 };
 const preflight=(drift,nowSeconds=Number(openingTime),limit=gasLimit)=>verifyBaseRotationPreflight({handoff:handoffBytes,handoffSha256,
  externalManifest,gasLimit:limit,first:preReader('first preflight fixture',{},limit),
  second:preReader('second preflight fixture',drift,limit),nowSeconds});
 const pre=await preflight();
 assert.equal(pre.status,'READ_ONLY_BASE_ROTATION_PREFLIGHT_MATCHED');
 assert.equal(pre.authorizationVerified,false);assert.equal(pre.financialExecutionEnabled,false);
 assert.equal(pre.predictedVacantAddresses.length,9);
 assert.equal(pre.observations.original.lowerUsd36,String(10n**36n));
 assert.equal(pre.observations.creation.gasLimit,gasLimit);
 assert.equal(await code(handoff.controller),'0x');
 await assert.rejects(preflight({occupied:handoff.newClaims.address}),/creation address is occupied/);
 await assert.rejects(preflight({pendingDrift:true}),/nonce changed during preflight/);
 await assert.rejects(preflight({pointer:next.address}),/USDC implementation/);
 await assert.rejects(preflight({paused:true}),/issuer pause/);
 await assert.rejects(preflight({stale:true}),/stale rotation price source/);
 await assert.rejects(preflight({depeg:true}),/outside the issuance band/);
 await assert.rejects(preflight({disagreement:true}),/preflight sources disagree/);
 await assert.rejects(preflight({runtime:true}),/runtime differs from compiler template/);
 await assert.rejects(preflight({immutable:true}),/Unexpected rotation controller immutable: origin/);
 await assert.rejects(preflight({},Number(openingTime),'100000'),/RPC/);
 await assert.rejects(preflight(undefined,Number(openingTime+300n)),/route expired/);
 assert.throws(()=>preReader('read-only preflight').request('eth_getTransactionCount',[next.address,openingPin]),/outside rotation preflight scope/);
 assert.throws(()=>preReader('read-only preflight').simulateCreation(openingBlockHash,'15000000'),/gas ceiling differs/);
 await assert.rejects(preReader('read-only preflight').request('eth_sendRawTransaction',['0x01']),/Unsupported read-only/);
 const {publicKey,privateKey}=generateKeyPairSync('ed25519');
 const trustBytes=bytesOf([{id:'sandbox-finance',roles:['financial'],revoked:false,
  publicKeyPem:publicKey.export({type:'spki',format:'pem'})}]),expectedTrustDigest=pinOf(trustBytes);
 const quotedNow=Number(openingTime+2n)*1000;
 const payload={schemaVersion:1,purpose:'BASE_INACTIVE_ROTATION_CREATION',chainId:'8453',handoffSha256,
  releaseDigest:handoff.releaseDigest,externalContractSetDigest:handoff.externalContractSetDigest,trustDigest:expectedTrustDigest,
  authorizationId:'e'.repeat(64),signerId:'sandbox-finance',issuedAtMs:quotedNow-1000,expiresAtMs:quotedNow+100_000,
  gasLimit,maxFeePerGasWei:'100',maxPriorityFeePerGasWei:'2',maximumL1FeeWei:'50',maximumOperatorFeeWei:'15',maximumTotalFeeWei:'1600000065'};
 const signPermit=x=>({payload:x,signature:sign(null,rotationSpendPermitBytes(x),privateKey).toString('base64')});
 const permit=signPermit(payload),permitArgs={handoff:handoffBytes,handoffSha256,permit,trustBytes,expectedTrustDigest};
 assert.throws(()=>verifyRotationSpendPermit({...permitArgs,permit:{...permit,payload:{...payload,maxFeePerGasWei:'99'}}},quotedNow),/signature/);
 assert.throws(()=>verifyRotationSpendPermit({...permitArgs,permit:signPermit({...payload,maximumTotalFeeWei:'1600000064'})},quotedNow),/aggregate/);
 assert.throws(()=>verifyRotationSpendPermit(permitArgs,payload.expiresAtMs),/spend authorization/);
 assert.throws(()=>verifyRotationSpendPermit({...permitArgs,trustBytes:Buffer.from('[]')},quotedNow),/Untrusted rotation finance signer/);
 const authorize=(drift={},clock=()=>quotedNow)=>{
  const provider=(sourceId,change)=>{
   const cfg={sourceId,endpoint:'https://qualification.invalid'};
   const wrap=handler=>async (_url,opt)=>Response.json({jsonrpc:'2.0',id:1,result:await handler(JSON.parse(opt.body))});
   return {state:preReader(sourceId,change),balance:new HttpsBaseDeploymentBalanceReader(cfg,f.sender,wrap(({method,params})=>{
    assert.equal(method,'eth_getBalance');assert.deepEqual(params,[f.sender,openingPin]);
    return asHex(change.balance??1_600_000_065n);
   })),fees:new HttpsBaseFeeReader(cfg,wrap(({method,params})=>{
    if(method==='eth_chainId')return '0x2105';
    if(method==='eth_getBlockByNumber'){
     assert.ok(['latest','0x2'].includes(params[0]));
     return {number:'0x2',hash:pricingBlockHash,timestamp:asHex(openingTime+1n),baseFeePerGas:'0x5'};
    }
    assert.equal(method,'eth_call');assert.deepEqual(params[1],pricingPin);assert.equal(params[0].to,feeOracle);
    if(params[0].data.startsWith('0xf1c7a58b')){
     assert.ok(BigInt('0x'+params[0].data.slice(10))>BigInt((handoff.initCode.length-2)/2));
     return word(asHex(drift.highPrice?51:10));
    }
    assert.equal(params[0].data,'0x275aedd2'+word(asHex(gasLimit)).slice(2));
    return word('0xf');
   }))};
  };
  return prepareAuthorizedBaseRotation({...permitArgs,externalManifest,first:provider('first spend fixture',{}),
   second:provider('second spend fixture',drift),clock});
 };
 const approved=await authorize();
 assert.equal(approved.status,'UNSIGNED_SPEND_APPROVED_INACTIVE_BASE_ROTATION_CREATION');
 assert.equal(approved.feeEnvelope.onchainAllInFeeCap,false);assert.equal(approved.feeEnvelope.finalizedBalanceCoversCeilings,true);
 assert.equal(approved.validUntilMs,Number(openingTime+61n)*1000);
 const approvedTx=Transaction.from(approved.unsignedType2);
 assert.equal(approvedTx.isSigned(),false);assert.equal(approvedTx.unsignedHash,approved.signingDigest);
 assert.equal(approvedTx.data,handoff.initCode);assert.equal(approvedTx.to,null);assert.equal(approvedTx.value,0n);
 assert.equal(approvedTx.gasLimit,BigInt(payload.gasLimit));assert.equal(approvedTx.maxFeePerGas,100n);
 await assert.rejects(authorize({balance:1_600_000_064n}),/deployer balance disagrees or is below/);
 await assert.rejects(authorize({highPrice:true}),/exceed the signed rotation deployment ceilings/);
 await assert.rejects(authorize({oracleDrift:true}),/oracle runtime drifted/);
 await assert.rejects(authorize({lateNonce:true}),/nonce changed after fee observation/);
 let clockReads=0;
 await assert.rejects(authorize({},()=>quotedNow+(++clockReads>2?60_000:0)),/evidence expired/);
 await requests;
 f.advance(2n);
 const signed=approvedTx.clone();
 signed.signature=holder.signingKey.sign(signed.unsignedHash);
 const vmTx=createTxFromRLP(hexToBytes(signed.serialized),{common:f.vm.common});
 const deployment=await runTx(f.vm,{tx:vmTx,block:createBlock({header:{number:3n,timestamp:f.time(),gasLimit:30_000_000n,
  baseFeePerGas:7n}},{common:f.vm.common})});ok(deployment);
 const ctl=reference(deployment.createdAddress.toString(),'src/ORIOBaseRotationController.sol','ORIOBaseRotationController');
 assert.equal(handoff.controller,ctl.address);
 const read=async(contract,method,args=[])=>(await f.read(contract,method,args))[0];
 const vault=reference(await read(ctl,'vault'),'src/ORIOReserveVault.sol','ORIOReserveVault');
 const currency=reference(await read(ctl,'currency'),'src/ORIOCurrency.sol','ORIOCurrency');
 const claims=address=>reference(address,'src/ORIOWithdrawalClaims.sol','ORIOWithdrawalClaims');
 const oldClaims=claims(await read(ctl,'payouts'));
 const route=await read(ctl,'replacementRoute');
 const archivedLogs=[];
 const replacementClaimsAddress=getCreateAddress({from:ctl.address,nonce:8}).toLowerCase();
 assert.deepEqual(handoff.originalClaims,{address:oldClaims.address.toLowerCase(),runtimeSha256:pinOf(await code(oldClaims.address))});
 assert.equal(handoff.newClaims.address,replacementClaimsAddress);
 const expectedBookHash=handoff.newClaims.runtimeSha256;
 for(const [role,method] of Object.entries({originalOracle:'oracle',currency:'currency',locks:'locks',reserveVault:'vault',
  originalClaims:'originalClaims',replacementOracle:'replacementOracle',replacementRoute:'replacementRoute'}))
  assert.equal(handoff.children[role],(await read(ctl,method)).toLowerCase());
 assert.equal(await code(replacementClaimsAddress),'0x');
 const creationTx=signed.hash,deploymentTime=f.time(),creationBlock=id('rotation creation block');
 const laterBlock=id('later inactive rotation block'),creationHashArg={blockHash:creationBlock,requireCanonical:true},
  laterHashArg={blockHash:laterBlock,requireCanonical:true};
 const deployingReader=(sourceId,mutate={})=>({sourceId,async request(method,params){
  if(method==='eth_chainId')return '0x2105';
  if(method==='eth_getBlockByNumber'){
   if(params[0]==='0x2')return {number:'0x2',hash:mutate.pricingHash??pricingBlockHash,timestamp:asHex(openingTime+1n),baseFeePerGas:'0x5'};
   if(params[0]==='0x3')return {number:'0x3',hash:creationBlock,timestamp:asHex(deploymentTime),baseFeePerGas:'0x7'};
   return {number:'0x4',hash:laterBlock,timestamp:asHex(deploymentTime+1n),baseFeePerGas:'0x7'};
  }
  const tx={hash:creationTx,to:null,from:f.sender,blockHash:creationBlock,blockNumber:'0x3',transactionIndex:'0x0',type:'0x2'};
  if(method==='eth_getTransactionByHash')return {...tx,nonce:asHex(nonce),value:'0x0',input:handoff.initCode,
   chainId:'0x2105',gas:asHex(signed.gasLimit),maxFeePerGas:asHex(signed.maxFeePerGas),maxPriorityFeePerGas:asHex(signed.maxPriorityFeePerGas),
   accessList:[],r:signed.signature.r,s:signed.signature.s,v:asHex(signed.signature.yParity),
   yParity:asHex(signed.signature.yParity),...mutate.tx};
  if(method==='eth_getTransactionReceipt')return {...tx,transactionHash:creationTx,status:'0x1',contractAddress:ctl.address,
   logs:deployment.execResult.logs??[],gasUsed:asHex(deployment.totalGasSpent),effectiveGasPrice:'0x9',l1Fee:'0xa',operatorFee:'0x8',...mutate.receipt};
  if(method==='eth_getCode'){
   assert.deepEqual(params[1],params[1].blockHash===creationBlock?creationHashArg:laterHashArg);
   return mutate.code?.(params[0],params[1])??code(params[0]);
  }
  assert.equal(method,'eth_call');
  if(params[0].to===feeOracle){
   assert.deepEqual(params[1],creationHashArg);
   assert.equal(params[0].data,'0x275aedd2'+word(asHex(deployment.totalGasSpent)).slice(2));
   return word(asHex(mutate.operator??8));
  }
  assert.deepEqual(params[1],laterHashArg);
  return vmCall(params);
 }});
 const deploymentScope=baseRotationDeploymentReadScope(handoffBytes,pinOf(handoffBytes),creationTx);
 const transportReader=(name,mutate)=>{
  const reader=deployingReader(name,mutate);
  return baseRotationDeploymentReader({sourceId:name,endpoint:'https://qualification.invalid'},deploymentScope,async(_url,options)=>{
   const {method,params}=JSON.parse(options.body);
   return Response.json({jsonrpc:'2.0',id:1,result:await reader.request(method,params)});
  });
 };
 assert.throws(()=>transportReader('read-only').request('eth_sendRawTransaction',['0x01']),/Unsupported read-only/);
 assert.throws(()=>transportReader('read-only').request('eth_getTransactionCount',[f.sender,'pending']),/Unsupported read-only/);
 await assert.rejects(transportReader('read-only').request('eth_getTransactionByHash',[id('off-scope transaction')]),/Unsupported read-only/);
 const draftBytes=bytesOf(approved),audit=(mutate,overrides={})=>verifyBaseRotationFees({...permitArgs,draftBytes,
  draftSha256:pinOf(draftBytes),transactionHash:creationTx,first:transportReader('first deployment fee fixture'),
  second:transportReader('second deployment fee fixture',mutate),...overrides});
 const audited=await audit();
 assert.equal(audited.status,'FINALIZED_BASE_ROTATION_FEES_WITHIN_PERMIT');
 assert.equal(audited.fees.totalWei,String(deployment.totalGasSpent*9n+18n));
 assert.equal(audited.ledgerPosted,false);assert.equal(audited.financialExecutionEnabled,false);
 assert.equal(audited.signingDigest,approved.signingDigest);
 const alternateV=asHex(1-signed.signature.yParity);
 await assert.rejects(audit({tx:{yParity:alternateV,v:alternateV}}),/hash or signature sender/);
 await assert.rejects(audit({tx:{maxFeePerGas:'0x65'}}),/signed fee parameters/);
 await assert.rejects(audit({receipt:{effectiveGasPrice:'0xa'}}),/execution price or L1 fees/);
 await assert.rejects(audit({receipt:{l1Fee:'0x33'}}),/execution price or L1 fees/);
 await assert.rejects(audit({receipt:{l1Fee:'0xb'}}),/disagrees across providers/);
 await assert.rejects(audit({operator:9}),/operator fee or total/);
 await assert.rejects(audit({pricingHash:id('detached pricing block')}),/pricing block is not canonical/);
 await assert.rejects(audit(undefined,{draftSha256:'b'.repeat(64)}),/independent pin/);
 const expiredDraft=bytesOf({...approved,validUntilMs:Number(deploymentTime)*1000});
 await assert.rejects(audit(undefined,{draftBytes:expiredDraft,draftSha256:pinOf(expiredDraft)}),/outside the approved draft window/);
 const observeDeployment=(mutate,overrides={})=>observeInactiveBaseRotationDeployment({
  handoff:handoffBytes,handoffSha256:pinOf(handoffBytes),externalManifest,transactionHash:creationTx,
  first:transportReader('first deployment fixture'),second:transportReader('second deployment fixture',mutate),
  nowSeconds:Number(deploymentTime+1n),...overrides});
 const inactive=await observeDeployment();
 assert.equal(inactive.status,'BASE_ROTATION_DEPLOYMENT_OBSERVED_INACTIVE');
 assert.equal(inactive.financialExecutionEnabled,false);assert.equal(inactive.deploymentBlockHash,creationBlock);
 assert.equal(inactive.observedBlockHash,laterBlock);assert.deepEqual(inactive.newClaims,handoff.newClaims);
 assert.equal(inactive.controllerRuntime.originIndependentRuntimeSha256,pre.observations.creation.originIndependentRuntimeSha256);
 assert.notEqual(inactive.controllerRuntime.runtimeSha256,pre.observations.creation.runtimeSha256);
 const manifest=bytesOf(inactive.manifest);
 assert.equal(inactive.contractSetDigest,pinOf(manifest));
 await assert.rejects(observeDeployment({tx:{input:'0x01'}}),/creation bytes/);
 await assert.rejects(observeDeployment({receipt:{contractAddress:oldClaims.address}}),/exact inactive rotation deployment/);
 await assert.rejects(observeDeployment({code:addr=>addr===handoff.newClaims.address?'0x01':undefined}),/already exists/);
 await assert.rejects(observeDeployment({code:addr=>addr===handoff.originalClaims.address?'0x01':undefined}),/compiler pin/);
 await assert.rejects(observeDeployment(undefined,{handoffSha256:'a'.repeat(64)}),/independent pin/);
 const inactiveBytes=bytesOf(inactive),feeBytes=bytesOf(audited),feeSha256=pinOf(feeBytes),inactiveSha256=pinOf(inactiveBytes);
 const opening=(drift={},overrides={})=>{
  const source=(sourceId,options)=>{
   const reader=deployingReader(sourceId,options);
   return new HttpsBaseReserveCustodyReader({sourceId,endpoint:'https://qualification.invalid'},async (_url,opt)=>{
    const {method,params}=JSON.parse(opt.body),result=async()=>{
     if(method==='eth_getStorageAt'){
      assert.deepEqual(params,[native,circleImplementationSlot,laterHashArg]);
      return word(options.proxy??implementation.address);
     }
     if(method==='eth_call'){
      const {to,data}=params[0];
      if(to===native&&(data==='0x5c975abb'||data.startsWith('0xfe575a87')))
       return word(data.startsWith('0xfe575a87')&&options.blocked?'0x1':'0x0');
      if(to===next.address&&data==='0x70a08231'+word(vault.address.toLowerCase()).slice(2)&&options.prefunded)return word('0x1');
      if(to===handoff.children.replacementOracle&&data==='0x57de26a4'&&options.depeg)return word(asHex(994n*10n**33n))+'0'.repeat(64);
     }
     return reader.request(method,params);
    };
    return Response.json({jsonrpc:'2.0',id:1,result:await result()});
   });
  };
  return verifyBaseRotationOpening({handoff:handoffBytes,handoffSha256,draftBytes,draftSha256:pinOf(draftBytes),inactiveBytes,inactiveSha256,
   feeBytes,feeSha256,first:source('first opening fixture',{}),second:source('second opening fixture',drift),
   nowSeconds:Number(deploymentTime+1n),...overrides});
 };
 const openingEvidence=await opening();
 assert.equal(openingEvidence.status,'BASE_ROTATION_OPENING_EVIDENCE_ONLY');
 assert.equal(openingEvidence.contractSetDigest,inactive.contractSetDigest);
 assert.equal(openingEvidence.deploymentTransactionHash,creationTx);
 assert.equal(openingEvidence.reserve.units.vaultBalance,'0');assert.equal(openingEvidence.reserve.units.fundedClaims,'0');
 assert.equal(openingEvidence.replacement.usd36,String(10n**36n));
 assert.equal(openingEvidence.launchApprovalsVerified,false);assert.equal(openingEvidence.financialExecutionEnabled,false);
 await assert.rejects(opening({}, {inactiveSha256:'a'.repeat(64)}),/independent inactive deployment pin/);
 const unrelatedFees=bytesOf({...audited,transactionHash:id('unrelated fee audit transaction')});
 await assert.rejects(opening({}, {feeBytes:unrelatedFees,feeSha256:pinOf(unrelatedFees)}),/same creation/);
 await assert.rejects(opening({proxy:next.address}),/implementation differs/);
 await assert.rejects(opening({blocked:true}),/reserve providers disagree/);
 await assert.rejects(opening({prefunded:true}),/opening state changed: balanceOf/);
 await assert.rejects(opening({depeg:true}),/replacement price or route expiry/);
 await requests;
 const observe=async(runtimeSha256,extra={},height='0x1')=>{
  const hash=id('rotation fixture '+height+' at '+f.time()),pin={blockHash:hash,requireCanonical:true};
  const reader=sourceId=>({sourceId,async request(method,params){
   if(method==='eth_chainId')return '0x2105';
   if(method==='eth_getBlockByNumber')return {number:height,hash,timestamp:'0x'+f.time().toString(16)};
   assert.deepEqual(params[1],pin);
   if(method==='eth_getCode')return code(params[0]);
   assert.equal(method,'eth_call');
   return vmCall(params);
  }});
  return observeBaseRotationState({manifest,contractSetDigest:sha256(manifest).slice(2),expectedActivationDigest:id('fixture launch'),
   newClaims:{address:replacementClaimsAddress,runtimeSha256},first:reader('fixture-one'),second:reader('fixture-two'),
   nowSeconds:Number(f.time()),...extra});
 };
 const recipient='0x'+'44'.repeat(20);
 const version=()=>read(ctl,'stateVersion');
 const rotate=async()=>f.call(ctl,'replaceImpairedMaster',[await version()],f.outsiderKey);
 ok(await f.govern(ctl,'activateIssuance',[id('fixture launch'),f.time()+120n]));
 await assert.rejects(observeDeployment(),/launchApprovalDigest/);
 await assert.rejects(opening(),/opening state changed: launchApprovalDigest/);
 ok(await f.call(old,'mintFixture',[holder.address,1000_000_000n]));
 ok(await f.call(old,'approve',[vault.address,1000_000_000n]));
 ok(await f.call(ctl,'purchase',[id('first rotation fixture purchase'),0,1000_000_000n,1]));
 const firstObserved=await observe(expectedBookHash);
 assert.equal(firstObserved.generation,'0');
 assert.equal(firstObserved.activeMaster,native);
 assert.equal(firstObserved.books[0].address,oldClaims.address.toLowerCase());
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
 const wallet=baseRotationWallet(await observe('1'.repeat(64)));
 const toTyped=(wallet,obs,r)=>wallet.withdrawal({...r,epochId:String(r.epochId),atoms:String(r.atoms),nonce:String(r.nonce),
  minimumPayout:String(r.minimumPayout),deadline:String(r.deadline)},{origin:obs.origin,period:obs.period,now:String(f.time())});
 const oldTyped=toTyped(wallet,firstObserved,oldConsent.r);
 assert.equal(oldTyped.digest,await read(ctl,'withdrawalHash',[oldConsent.r]));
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
 const oldValuation=String((await f.read(reference(await read(ctl,'oracle'),'src/ORIORuleReserveOracle.sol','ORIORuleReserveOracle'),'read'))[0]);
 const newValuation=String((await f.read(reference(await read(ctl,'replacementOracle'),'src/ORIORuleReserveOracle.sol','ORIORuleReserveOracle'),'read'))[0]);
 const capture=async(isReplaced)=>{
  const owner=holder.address.toLowerCase(),supply=await read(currency,'totalSupply'),held=await read(currency,'balanceOf',[owner]);
  assert.equal(supply,held);
  const activeMaster=(await read(ctl,'master')).toLowerCase();
  const leg=async(asset,value)=>{
   const address=asset.address.toLowerCase();
   return {asset:address,decimals:Number(await read(asset,'decimals')),
    reserveUnits:address===activeMaster?String(await read(vault,'reserveUnits')):'0',
    companyUnits:String(await read(vault,'companyFees',[address])),vaultUnits:String(await read(asset,'balanceOf',[vault.address])),
    lowerUsd36:value,valuationDigest:gasDigest([address,value])};
  };
  const book=async(book,asset)=>{
   const payable=await read(book,'totalOwed'),recipientBalance=await read(book,'claimable',[recipient]);
   assert.equal(payable,recipientBalance);
   return {payoutContract:book.address.toLowerCase(),asset:asset.address.toLowerCase(),payableUnits:String(payable),
    custodyUnits:String(await read(asset,'balanceOf',[book.address])),obligationsDigest:gasDigest([recipient,String(payable)])};
  };
  const books=[await book(oldClaims,old)];
  if(isReplaced)books.push(await book(claims(await read(ctl,'payouts')),next));
  return {chainId:'8453',controller:ctl.address.toLowerCase(),currency:currency.address.toLowerCase(),activeMaster,
   version:String(await version()),supplyAtoms:String(supply),priceUsd36:String(await read(ctl,'referencePriceUsd36')),
   roundingUsd54:String(await read(ctl,'roundingUsd54')),cycle:String(await read(ctl,'cycle')),phase:String(await read(ctl,'phase')),
   holderBalancesDigest:gasDigest([owner,String(held)]),activeEpoch:String((await f.read(ctl,'activeEpoch'))[0]),
   reserves:[await leg(old,oldValuation),await leg(next,newValuation)],claims:books};
 };
 const before=await capture(false);
 const result=await rotate();ok(result);
 const after=await capture(true);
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
 await assert.rejects(observe('1'.repeat(64)),/claim-book runtime differs/);
 assert.equal(expectedBookHash,pinOf(await code(replacementClaimsAddress)));
 const observed=await observe(expectedBookHash,{recipient});
 const newWallet=baseRotationWallet(observed);
 assert.equal(observed.generation,'1');
 assert.deepEqual(observed.recipientClaims.books.map(book=>[book.generation,book.asset,book.units]),
  [['0',native,'99000000'],['1',next.address,'0']]);
 const transactionHash=id('real VM rotation receipt with synthetic finality');
 const block=(hash=observed.runtime.blockHash)=>({number:'0x1',hash,timestamp:'0x'+f.time().toString(16)});
 const receiptLogs=result.execResult.logs.map(([address,topics,data],i)=>({address:bytesToHex(address),
  topics:topics.map(bytesToHex),data:bytesToHex(data),logIndex:'0x'+i.toString(16),removed:false,
  transactionHash,blockNumber:'0x1',blockHash:observed.runtime.blockHash}));
 archivedLogs.push(...receiptLogs);
 const routeAbi=new Interface(artifacts['src/ORIOFixedReserveExchangeRoute.sol'].ORIOFixedReserveExchangeRoute.abi);
 const makerReply=routeAbi.encodeFunctionResult('maker',[await read({address:route,api:routeAbi},'maker')]);
 const receiptReader=(sourceId,mutate=logs=>logs)=>({sourceId,async request(method,params){
  if(method==='eth_chainId')return '0x2105';
  if(method==='eth_getBlockByNumber')return block();
  if(method==='eth_getTransactionReceipt'){
   assert.deepEqual(params,[transactionHash]);
   return {transactionHash,to:ctl.address,blockNumber:'0x1',blockHash:observed.runtime.blockHash,status:'0x1',
    logs:mutate(structuredClone(receiptLogs))};
  }
  assert.deepEqual(params,[{to:route.toLowerCase(),data:routeAbi.encodeFunctionData('maker')},
   {blockHash:observed.runtime.blockHash,requireCanonical:true}]);
  return makerReply;
 }});
 const rotationLog=receiptLogs.find(row=>row.topics[0]===ctl.api.getEvent('MasterReplaced').topicHash);
 const receiptInput={state:observed,first:receiptReader('one'),second:receiptReader('two'),transactionHash,
  rotationLogIndex:String(BigInt(rotationLog.logIndex)),approvedMaker:maker.address.toLowerCase()};
 const observedReceipt=await observeFinalizedBaseRotation(receiptInput);
 assert.equal(observedReceipt.outgoing,String(unchanged.reserve));
 assert.equal(observedReceipt.received,String(unchanged.reserve));
 assert.equal(observedReceipt.referencePriceUsd36,String(unchanged.price));
 assert.equal(observedReceipt.supplyAtoms,String(unchanged.supply));
 assert.equal(observedReceipt.transferLogIndices.length,3);
 assert.equal(observedReceipt.ledgerPosted,false);
 const oldTransferAbi=new Interface(artifacts[tokenFile][token].abi);
 const topic=oldTransferAbi.getEvent('Transfer').topicHash;
 await assert.rejects(observeFinalizedBaseRotation({...receiptInput,second:receiptReader('two',logs=>{
  logs.find(row=>row.address===next.address&&row.topics[0]===topic).data='0x'+'0'.repeat(64);
  return logs;
 })}),/transfer evidence differs/);
 await assert.rejects(observeFinalizedBaseRotation({...receiptInput,second:receiptReader('two',logs=>{
  return [...logs,{...logs[0],address:currency.address,logIndex:'0xff'}];
 })}),/mixes issuance/);
 assert.throws(()=>newWallet.admission(oldTyped,oldConsent.sig),/current payout asset/);
 assert.throws(()=>newWallet.claim({generation:'0',asset:next.address,recipient}),/exact funded-claim generation/);
 const oldClaimCall=newWallet.claim({generation:'0',asset:native,recipient}).calls[0];
 assert.equal(oldClaimCall.target.toLowerCase(),oldClaims.address.toLowerCase());
 const originalPayment=await f.transact(oldClaimCall.data,oldClaimCall.target,f.outsiderKey);ok(originalPayment);
 const observePayout=(receipt,state,generation,asGeneration=generation)=>{
  const tx=id('payout proof fixture '+generation),blockHash=state.runtime.blockHash,blockNumber='0x'+BigInt(state.runtime.blockNumber).toString(16);
  const logs=receipt.execResult.logs.map(([address,topics,data],i)=>({address:bytesToHex(address),topics:topics.map(bytesToHex),
   data:bytesToHex(data),logIndex:'0x'+(20+i).toString(16),transactionHash:tx,blockHash,blockNumber,removed:false}));
  if(generation===asGeneration)archivedLogs.push(...logs);
  const logIndex=String(BigInt(logs.find(log=>log.topics[0]===oldClaims.api.getEvent('PayoutClaimed').topicHash).logIndex));
  const source=sourceId=>({sourceId,async request(method){
   if(method==='eth_chainId')return '0x2105';
   if(method==='eth_getBlockByNumber')return {number:blockNumber,hash:blockHash,timestamp:'0x'+f.time().toString(16)};
   if(method==='eth_getTransactionReceipt')return {status:'0x1',transactionHash:tx,blockHash,blockNumber,logs};
   throw Error(method);
  }});
  return observePostRotationPayout({state,rotation:observedReceipt,first:source('one'),second:source('two'),
   generation:asGeneration,transactionHash:tx,logIndex});
 };
 const oldPayout=await observePayout(originalPayment,observed,'0');
 assert.deepEqual([oldPayout.asset,oldPayout.units],[native,'99000000']);
 await assert.rejects(observePayout(originalPayment,observed,'0','1'),/Wrong payout book/);
 assert.equal(await read(old,'balanceOf',[recipient]),99_000_000n);
 const active=claims(await read(ctl,'payouts'));
 assert.equal(await read(active,'totalOwed'),0n);
 const target=await withdrawal(next.address,'new-generation authorization');
 const version2=toTyped(newWallet,observed,target.r);
 assert.equal(version2.digest,await read(ctl,'withdrawalHash',[target.r]));
 const admission=newWallet.admission(version2,target.sig).calls[0];
 ok(await f.transact(admission.data,admission.target,f.outsiderKey));
 f.setTime(target.close);
 const replacementSettlement=await f.call(ctl,'settleEpoch',[],f.outsiderKey);ok(replacementSettlement);
 const observeExecution=async(result,height,attack=false)=>{
  const state=await observe(expectedBookHash,{},height),hash=state.runtime.blockHash;
  const tx=id('replacement operation '+height),logs=result.execResult.logs.map(([address,topics,data],index)=>({
   address:bytesToHex(address),data:bytesToHex(data),topics:topics.map(bytesToHex),removed:false,
   logIndex:'0x'+index.toString(16),blockNumber:height,blockHash:hash,transactionHash:tx}));
  if(!attack)archivedLogs.push(...logs);
  const idx=String(BigInt(logs.find(row=>row.topics[0]===ctl.api.getEvent('AutonomousCheckpoint').topicHash).logIndex));
  const source=sourceId=>({sourceId,async request(method){
   if(method==='eth_chainId')return '0x2105';
   if(method==='eth_getBlockByNumber')return {number:height,hash,timestamp:'0x'+f.time().toString(16)};
   if(method==='eth_getTransactionReceipt')return {status:'0x1',transactionHash:tx,blockNumber:height,blockHash:hash,
    logs:attack&&sourceId==='two'?[...logs,{...logs[0],address:native,logIndex:'0xff'}]:logs};
   throw Error(method);
  }});
  return observeBaseReplacementExecution({state,rotation:observedReceipt,transactionHash:tx,logIndex:idx,
   companyRecipient:holder.address.toLowerCase(),first:source('one'),second:source('two')});
 };
 const redemptionReceipt=await observeExecution(replacementSettlement,'0x2');
 assert.equal(redemptionReceipt.activeAsset,next.address);
 assert.equal(redemptionReceipt.proof.kind,'1');
 assert.equal(redemptionReceipt.proof.pendingClaims,String(await read(active,'totalOwed')));
 assert.deepEqual(redemptionReceipt.historyEvidence.map(row=>row.kind),['Transfer','CHECKPOINT_1']);
 await assert.rejects(observeExecution(replacementSettlement,'0x2',true),/mixes legacy assets/);
 const owed=await read(active,'totalOwed');
 assert.ok(owed>0n);
 const newClaimCall=newWallet.claim({generation:'1',asset:next.address,recipient}).calls[0];
 assert.equal(newClaimCall.target.toLowerCase(),active.address.toLowerCase());
 const replacementPayment=await f.transact(newClaimCall.data,newClaimCall.target,f.outsiderKey);ok(replacementPayment);
 const newPayout=await observePayout(replacementPayment,await observe(expectedBookHash,{recipient},'0x2'),'1');
 assert.deepEqual([newPayout.asset,newPayout.units],[next.address,String(owed)]);
 assert.equal(await read(next,'balanceOf',[recipient]),owed);
 const feeDelivery=await f.call(ctl,'deliverRetiredCompanyFees',[unchanged.fees],f.outsiderKey);ok(feeDelivery);
 assert.equal(await read(old,'balanceOf',[holder.address]),unchanged.fees);
 const feeState=await observe(expectedBookHash,{},'0x3'),feeTx=id('exact retired fee fixture'),feeBlockHash=feeState.runtime.blockHash;
 const feeLogs=feeDelivery.execResult.logs.map(([address,topics,data],index)=>({address:bytesToHex(address),
  topics:topics.map(bytesToHex),data:bytesToHex(data),transactionHash:feeTx,logIndex:'0x'+index.toString(16),
  blockNumber:'0x3',blockHash:feeBlockHash,removed:false}));
 archivedLogs.push(...feeLogs);
 const finalFeeIndex=String(BigInt(feeLogs.at(-1).logIndex));
 const feeSource=(sourceId,extra=[])=>({sourceId,async request(method){
  if(method==='eth_chainId')return '0x2105';
  if(method==='eth_getBlockByNumber')return {number:'0x3',hash:feeBlockHash,timestamp:'0x'+f.time().toString(16)};
  if(method==='eth_getTransactionReceipt')return {to:ctl.address,transactionHash:feeTx,status:'0x1',blockNumber:'0x3',
   blockHash:feeBlockHash,logs:[...feeLogs,...extra]};
  throw Error(method);
 }});
 const feeEvidence={state:feeState,rotation:observedReceipt,transactionHash:feeTx,logIndex:finalFeeIndex,
  companyRecipient:holder.address.toLowerCase(),first:feeSource('one'),second:feeSource('two')};
 const feeProof=await observeRetiredBaseCompanyDelivery(feeEvidence);
 assert.deepEqual(feeProof.retiredFee,{asset:native,recipient:holder.address.toLowerCase(),units:String(unchanged.fees)});
 assert.equal(feeProof.proof.kind,'6');
 assert.equal(feeProof.proof.companyUnits,String(await read(vault,'companyFees',[next.address])));
 await assert.rejects(observeRetiredBaseCompanyDelivery({...feeEvidence,
  second:feeSource('two',[{...feeLogs[0],address:currency.address,logIndex:'0xff'}])}),/mixes monetary activity/);
 const move=await f.call(currency,'transfer',[recipient,17n]);ok(move);
 const readback=await observe(expectedBookHash,{recipient},'0x4');
 const transferTx=id('actual fixture ordinary ORIO transfer');
 const [transferAddress,transferTopics,transferData]=move.execResult.logs[0];
 const scope={transactionHash:transferTx,blockNumber:'0x4',blockHash:readback.runtime.blockHash};
 const log={...scope,logIndex:'0x1',address:bytesToHex(transferAddress),topics:transferTopics.map(bytesToHex),
  data:bytesToHex(transferData),removed:false};
 archivedLogs.push(log);
 const rpc=(sourceId,additional=[])=>({sourceId,async request(method){
  if(method==='eth_chainId')return '0x2105';
  if(method==='eth_getBlockByNumber')return {number:'0x4',hash:scope.blockHash};
  if(method==='eth_getTransactionReceipt')return {...scope,status:'0x1',logs:[log,...additional]};
  throw Error(method);
 }});
 const moved=await observeBaseRotationTransfer({state:readback,rotation:observedReceipt,transactionHash:transferTx,
  first:rpc('one'),second:rpc('two'),logIndex:'1'});
 assert.deepEqual([moved.sender,moved.recipient,moved.generation,moved.units],[holder.address.toLowerCase(),recipient,'1','17']);
 await assert.rejects(observeBaseRotationTransfer({state:readback,rotation:observedReceipt,transactionHash:transferTx,
  first:rpc('one'),second:rpc('two',[{...log,address:native,logIndex:'0x2'}]),logIndex:'1'}),/Mixed or ambiguous/);
 ok(await f.call(next,'mintFixture',[holder.address,10_000_000n]));
 ok(await f.call(next,'approve',[vault.address,10_000_000n]));
 const purchase=await f.call(ctl,'purchase',[id('replacement-funded issuance'),await version(),10_000_000n,1]);ok(purchase);
 const purchaseReceipt=await observeExecution(purchase,'0x5');
 assert.equal(purchaseReceipt.proof.kind,'0');
 assert.equal(purchaseReceipt.proof.allocations[0].gross,'10000000');
 assert.equal(purchaseReceipt.proof.allocations[0].fee,'100000');
 assert.deepEqual(purchaseReceipt.historyEvidence.map(row=>row.kind),['Transfer','CHECKPOINT_0']);
 assert.throws(()=>autonomousConfiguration({id:'test-rotation',chainId:'8453',deploymentBlock:'1',controller:ctl.address,
  currency:currency.address,vault:vault.address,master:next.address,claims:active.address,companyRecipient:holder.address,masterDecimals:6}),
 /requires native USDC/);
 if(process.env.ORIO_TEST_DATABASE_URL)await t.test('actual VM receipts replay through the isolated rotation ledger and cursor',async()=>{
  const {exerciseRotationLedger}=await import('./helpers/base-rotation-ledger-fixture.mjs');
  const state=await observe(expectedBookHash,{recipient},'0x5');
  const hashes=new Map();
  for(const log of archivedLogs){
   if(hashes.has(log.blockNumber))assert.equal(hashes.get(log.blockNumber),log.blockHash);
   hashes.set(log.blockNumber,log.blockHash);
  }
  const history=await observeBaseRotationHistory({state,rotation:observedReceipt,
   cursor:{blockNumber:'1',blockHash:hashes.get('0x1'),logIndex:'-1',generation:'0',version:before.version},
   endBlock:'5',first:{sourceId:'fixture-one',endpoint:'https://one.example/'},second:{sourceId:'fixture-two',endpoint:'https://two.example/'}},
  (_config,groups)=>({chain:async()=>'0x2105',
   block:async height=>{const number=height==='finalized'?'0x5':height;return {number,hash:hashes.get(number)};},
   logs:async(from,to)=>groups.map(group=>archivedLogs.filter(log=>log.address===group.address&&
    group.topics.includes(log.topics[0])&&BigInt(log.blockNumber)>=from&&BigInt(log.blockNumber)<=to))}));
  await exerciseRotationLedger({before,after,rotation:observedReceipt,history,holder:holder.address.toLowerCase(),
   reports:[oldPayout,redemptionReceipt,newPayout,feeProof,moved,purchaseReceipt],expected:{recipient,
    reserve:String(await read(vault,'reserveUnits')),company:String(await read(vault,'companyFees',[next.address])),
    retiredCompany:String(await read(vault,'companyFees',[native])),supply:String(await read(currency,'totalSupply')),
    holderUnits:String(await read(currency,'balanceOf',[holder.address])),recipientUnits:String(await read(currency,'balanceOf',[recipient]))}});
 });
});
