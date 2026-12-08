import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,generateKeyPairSync,sign as signApproval} from 'node:crypto';
import { AbiCoder, Interface, Transaction, Wallet, ZeroAddress, ZeroHash, concat, id, keccak256, toBeHex } from 'ethers';
import { bytesToHex, createAddressFromString,hexToBytes } from '@ethereumjs/util';
import {createTxFromRLP} from '@ethereumjs/tx';
import {createBlock} from '@ethereumjs/block';
import {runTx} from '@ethereumjs/vm';
import { compileContracts } from '../scripts/compile.mjs';
import { observeBaseWalletReceipt } from '../scripts/observe-base-wallet-receipt.mjs';
import { createFixture } from './helpers/vm.mjs';
import {observeBaseWalletRecovery} from '../sdk/base-wallet-recovery-status.mjs';
import {prepareBaseWalletEnrollment} from '../sdk/base-wallet-enrollment.mjs';
import {prepareBaseWalletEnrollmentRelay,quoteBaseWalletEnrollmentGas,verifyBaseWalletEnrollmentGasConsent} from '../sdk/base-wallet-enrollment-gas.mjs';
import {prepareBaseWalletEnrollmentSigningDraft} from '../sdk/base-wallet-enrollment-preparation.mjs';
import {rehearseProtectedWalletEnrollmentSigning} from '../sdk/base-wallet-enrollment-protected-signing.mjs';
import {walletEnrollmentSigningApprovalBytes} from '../../services/control-foundation/src/wallet-enrollment-signing-approval.ts';
import {fixtureKeyArn,kmsFixtureClient} from './helpers/kms-signing-fixture.mjs';
import {verifyFinalizedBaseWalletEnrollment,verifyFinalizedBaseWalletEnrollmentFailure,verifySignedBaseWalletEnrollmentSubmission} from '../sdk/base-wallet-enrollment-receipt.mjs';
import {quoteBaseRecoveryRelay,verifyBaseRecoveryRelayConsent} from '../sdk/base-wallet-recovery-relay.mjs';
import {verifyFinalizedBaseRecoveryFailure,verifyFinalizedBaseRecoveryRelay} from '../sdk/base-wallet-recovery-receipt.mjs';
import {prepareBaseRecoverySigningDraft} from '../sdk/base-wallet-recovery-preparation.mjs';
import {verifySignedBaseRecoverySubmission} from '../sdk/base-wallet-recovery-submission.mjs';
import {baseAccountAuthorizationHash,basePackedUserOperationHash} from '../sdk/base-wallet-signed-operation.mjs';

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
 assert.equal((await f.read(account,'ownerUsesERC1271'))[0],false);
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
  assert.equal(basePackedUserOperationHash(op,entry.address),opHash);
  assert.equal(baseAccountAuthorizationHash(predicted,String((await f.read(account,'ownerRevision'))[0]),digest),consent);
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
 assert.equal((await f.read(pm,'reservationSignerUsesERC1271'))[0],false);
 const outcome=await submit();ok(outcome);
 const event=f.logs(outcome,entry).find(l=>l.name==='UserOperationEvent');
 assert.equal(event.args.success,true);
 assert.ok(event.args.actualGasCost>0n);
 assert.equal((await f.read(entry,'balanceOf',[pm.address]))[0],10n**18n-event.args.actualGasCost);
 assert.equal((await f.read(pm,'usedReservations',[reservationId]))[0],true);
 assert.equal(await f.balance(predicted),0n);
 rejected(await submit());
});

test('Base wallet retains its enrolled signature mode and re-enrolls a contract owner on recovery',async()=>{
 const f=await createFixture(artifacts,8453),entryHash=await localEntry(f);
 const paymaster=await f.deploy(file,'ORIOBaseTreasuryPaymaster',[entryHash,f.authority.address]);
 const paymasterHash=keccak256(await f.vm.stateManager.getCode(createAddressFromString(paymaster.address)));
 const owner=new Wallet(bytesToHex(f.outsiderKey)),replacement=new Wallet('0x'+'55'.repeat(32));
 const guardians=['33','44'].map(k=>new Wallet('0x'+k.repeat(32))).sort((a,b)=>BigInt(a.address)<BigInt(b.address)?-1:1);
 const deployWallet=address=>f.deploy(file,'ORIOBaseRecoverableGasAccount',[
  entryHash,paymaster.address,paymasterHash,address,guardians.map(guardian=>guardian.address),2,172800,
 ]);
 const wallet=await deployWallet(owner.address),contractOwner=await deployWallet(replacement.address);
 const digest=id('wallet authority mode test');
 const magic='0x1626ba7e',invalid='0xffffffff';
 const ownerHash=(await f.read(wallet,'authorizationHash',[digest]))[0];
 const ownerSignature=owner.signingKey.sign(ownerHash).serialized;
 const signatureStatus=async signature=>(await f.read(wallet,'isValidSignature',[digest,signature]))[0];
 assert.equal((await f.read(wallet,'ownerUsesERC1271'))[0],false);
 assert.equal(await signatureStatus(ownerSignature),magic);
 // Code that appears after enrollment must not silently change the selected signature type.
 await f.vm.stateManager.putCode(createAddressFromString(owner.address),hexToBytes('0x60006000fd'));
 assert.equal(await signatureStatus(ownerSignature),magic);

 const expiry=f.time()+60n;
 const recoveryDigest=(await f.read(wallet,'recoveryHash',[contractOwner.address,expiry]))[0];
 const approvals=guardians.map(guardian=>[guardian.address,guardian.signingKey.sign(recoveryDigest).serialized]);
 ok(await f.call(wallet,'proposeRecovery',[contractOwner.address,expiry,approvals]));
 assert.equal(await signatureStatus(ownerSignature),invalid);
 f.advance(172800);
 ok(await f.call(wallet,'finalizeRecovery'));
 assert.equal((await f.read(wallet,'ownerUsesERC1271'))[0],true);
 assert.equal(await signatureStatus(ownerSignature),invalid);
 const newOwnerHash=(await f.read(wallet,'authorizationHash',[digest]))[0];
 const nestedHash=(await f.read(contractOwner,'authorizationHash',[newOwnerHash]))[0];
 assert.equal(await signatureStatus(replacement.signingKey.sign(nestedHash).serialized),magic);
 assert.equal(await signatureStatus(replacement.signingKey.sign(newOwnerHash).serialized),invalid);
});

test('Base-only gas candidate rejects Sepolia even at the pinned EntryPoint address',async()=>{
 const f=await createFixture(artifacts,84532),entryHash=await localEntry(f);
 await assert.rejects(f.deploy(file,'ORIOBaseTreasuryPaymaster',[entryHash,f.authority.address]),/deployment/);
});

test('two-source Base recovery status follows actual factory-enrolled account freeze, delay and replacement',async t=>{
 const f=await createFixture(artifacts,8453),entryHash=await localEntry(f);
 const ledgerFixture=process.env.ORIO_WALLET_ENROLLMENT_LEDGER==='1'
  ?await (await import('./helpers/wallet-enrollment-ledger.mjs')).createWalletEnrollmentLedger(t):undefined;
 if(ledgerFixture)f.setTime(Math.floor(await ledgerFixture.now()/1000));
 const runtime=target=>f.vm.stateManager.getCode(createAddressFromString(target));
 const pm=await f.deploy(file,'ORIOBaseTreasuryPaymaster',[entryHash,f.authority.address]);
 const pmHash=keccak256(await runtime(pm.address));
 const factory=await f.deploy(file,'ORIOBaseRecoverableGasAccountFactory',[entryHash,pm.address,pmHash]);
 const owner=new Wallet(bytesToHex(f.outsiderKey)),replacement=new Wallet('0x'+'55'.repeat(32));
 const guardians=['33','44'].map(k=>new Wallet('0x'+k.repeat(32))).sort((a,b)=>BigInt(a.address)<BigInt(b.address)?-1:1);
 const addresses=guardians.map(g=>g.address.toLowerCase()),salt=id('synthetic recovery salt');
 const args=[owner.address,addresses,2,172800,salt];
 const predicted=(await f.read(factory,'getAddress',args))[0].toLowerCase();
 const artifact=artifacts[file].ORIOBaseRecoverableGasAccount;
 const account={address:predicted,api:new Interface(artifact.abi)};
 const initCodeHash=keccak256('0x'+artifact.evm.bytecode.object+
  account.api.encodeDeploy([entryHash,pm.address,pmHash,owner.address,addresses,2,172800]).slice(2));
 const sha=b=>createHash('sha256').update(b).digest('hex');
 const roles=[['entry-point',entry],['paymaster',pm],['wallet-factory',factory]];
 const runtimeManifest=Buffer.from(JSON.stringify({schemaVersion:1,chainId:'8453',contracts:await Promise.all(roles.map(async ([role,c])=>
  ({role,address:c.address,runtimeSha256:sha(await runtime(c.address))})))}));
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
 const creationCode=Buffer.from(artifact.evm.bytecode.object,'hex');
 const enrollmentInput={owner:owner.address,guardians:addresses,threshold:'2',delaySeconds:'172800',salt,creationCode,
  expectedCreationSha256:sha(creationCode),contractSetDigest:sha(runtimeManifest),runtimeManifest,
  first:reader('enroll-one'),second:reader('enroll-two'),nowSeconds:Number(f.time())};
 const enrollmentDraft=await prepareBaseWalletEnrollment(enrollmentInput);
 assert.equal(enrollmentDraft.account,predicted);
 assert.equal(enrollmentDraft.initCodeHash,initCodeHash);
 assert.equal(enrollmentDraft.transaction.data,factory.api.encodeFunctionData('createAccount',args));
 assert.equal(enrollmentDraft.customerConsentVerified,false);
 assert.equal(enrollmentDraft.submitted,false);
 assert.equal(await runtime(predicted).then(bytes=>bytes.length),0);
 await assert.rejects(prepareBaseWalletEnrollment({...enrollmentInput,expectedCreationSha256:'0'.repeat(64)}),/creation bytecode/);
 await assert.rejects(prepareBaseWalletEnrollment({...enrollmentInput,guardians:addresses.toReversed()}),/owner or recovery/);
 const original=enrollmentInput.second;
 await assert.rejects(prepareBaseWalletEnrollment({...enrollmentInput,second:{...original,request(method,params){
  if(method==='eth_call'&&params[0].data.startsWith(factory.api.getFunction('getAddress').selector))
   return factory.api.encodeFunctionResult('getAddress',[ZeroAddress]);
  return original.request(method,params);
 }}}),/binding disagrees: getAddress/);
 const enrollmentNow=offset=>new Date((Number(f.time())+offset)*1000).toISOString();
 const guardedDraft=await prepareBaseWalletEnrollmentRelay({enrollment:enrollmentInput,relayer:f.sender,
  now:enrollmentNow(0),expiresAt:enrollmentNow(60)});
 const guardedArgs=[...args,guardedDraft.validUntil,f.sender];
 assert.equal(guardedDraft.transaction.data,factory.api.encodeFunctionData('createAccountFor',guardedArgs));
 const gasInput={enrollment:enrollmentInput,relayer:f.sender,now:enrollmentNow(0),
  fee:{relayer:f.sender,callDigest:guardedDraft.transaction.callDigest,estimatedAt:enrollmentNow(-1),expiresAt:enrollmentNow(60),
   executionGasLimit:'8000000',maxFeePerGasWei:'10',l1DataFeeCapWei:'20',otherNetworkFeeCapWei:'30'},
  rate:{unitsNumerator:'1',weiDenominator:'1',evidenceDigest:'f'.repeat(64)}};
 const gas=await quoteBaseWalletEnrollmentGas(gasInput);
 const enrollmentConsent=entity=>entity.signTypedData(gas.consent.domain,gas.consent.types,gas.consent.value);
 const signedEnrollment={...gasInput,quote:gas.quote,signature:await enrollmentConsent(owner)};
 assert.equal(gas.quote.maximumPaymentUnits,'80000050');
 assert.equal(gas.quote.paymentMethod,'PREPAID');
 const enrollmentAuthorization=await verifyBaseWalletEnrollmentGasConsent(signedEnrollment);
 assert.equal(enrollmentAuthorization.ledgerReserved,false);
 await assert.rejects(verifyBaseWalletEnrollmentGasConsent({...signedEnrollment,signature:await enrollmentConsent(replacement)}),/consent must come from the owner/);
 await assert.rejects(verifyBaseWalletEnrollmentGasConsent({...signedEnrollment,relayer:replacement.address}),/exact wallet deployment/);
 await assert.rejects(verifyBaseWalletEnrollmentGasConsent({...signedEnrollment,now:enrollmentNow(60)}),/expire/i);
 await assert.rejects(quoteBaseWalletEnrollmentGas({...gasInput,fee:{...gasInput.fee,callDigest:'e'.repeat(64)}}),/cover the exact wallet factory call/);
 rejected(await f.call(factory,'createAccountFor',guardedArgs,f.outsiderKey));
 rejected(await f.call(factory,'createAccountFor',[...args,f.time(),f.sender]));
 const enrollmentNonce=(await f.vm.stateManager.getAccount(createAddressFromString(f.sender))).nonce;
 const enrollmentSource=(state,drift)=>({state,
  balance:{sourceId:state.sourceId,async request(method,params){
   assert.equal(method,'eth_getBalance');assert.deepEqual(params,[f.sender,pin]);
   return drift==='balance'?'0x0':'0x1000000000';
  }},nonce:{sourceId:state.sourceId,async request(method,params){
   assert.equal(method,'eth_getTransactionCount');assert.ok(params[1]==='pending'||params[1].blockHash===pin.blockHash);
   return '0x'+(enrollmentNonce+(drift==='nonce'?1n:0n)).toString(16);
  }},fees:{sourceId:state.sourceId,async request(method,params){
   if(method==='eth_getBlockByNumber')return {...await state.request(method,params),baseFeePerGas:'0x7'};
   if(method==='eth_call')return '0x'+(drift==='fees'?'20':'2').padStart(64,'0');
   return state.request(method,params);
  }},simulation:{sourceId:state.sourceId,async simulate(call,hash){
   assert.deepEqual(call,{from:f.sender,to:factory.address,data:guardedDraft.transaction.data,gas:'0x'+(8000000n).toString(16),value:'0x0'});
   assert.equal(hash,blockHash);
   return '0x'+(drift==='simulation'?'0'.repeat(40):predicted.slice(2)).padStart(64,'0');
  }}});
 const enrollmentHold={quote:gas.quote,authorizationDigest:enrollmentAuthorization.authorization.authorizationDigest,
  reserveReceipt:{sequence:'1',requestHash:'c'.repeat(64),eventHash:'d'.repeat(64)}};
 const draftInput={...signedEnrollment,clock:()=>enrollmentNow(0),relayerNonce:String(enrollmentNonce),maxPriorityFeePerGasWei:'2',
  first:enrollmentSource(enrollmentInput.first),second:enrollmentSource(enrollmentInput.second),
  loadHeldReservation:async id=>{assert.equal(id,gas.quote.transactionId);return enrollmentHold;}};
 for(const [drift,error] of [['balance',/funding or nonce/],['nonce',/funding or nonce/],['simulation',/exact simulation/]])
  await assert.rejects(prepareBaseWalletEnrollmentSigningDraft({...draftInput,second:enrollmentSource(enrollmentInput.second,drift)}),error);
 await assert.rejects(prepareBaseWalletEnrollmentSigningDraft({...draftInput,first:enrollmentSource(enrollmentInput.first,'fees'),
  second:enrollmentSource(enrollmentInput.second,'fees')}),/exceed the accepted quote/);
 await assert.rejects(prepareBaseWalletEnrollmentSigningDraft({...draftInput,loadHeldReservation:async()=>undefined}),/committed wallet enrollment gas hold/);
 const nativeDraft=await prepareBaseWalletEnrollmentSigningDraft(draftInput);
 assert.equal(nativeDraft.nonceLocked,false);
 assert.equal(nativeDraft.signed,false);
 const signedCreation=await new Wallet(bytesToHex(f.key)).signTransaction({type:2,chainId:8453,to:factory.address,nonce:enrollmentNonce,
  gasLimit:8000000n,maxFeePerGas:10n,maxPriorityFeePerGas:2n,data:guardedDraft.transaction.data,value:0n,accessList:[]});
 assert.equal(Transaction.from(signedCreation).unsignedSerialized,nativeDraft.unsignedType2);
 assert.equal(Transaction.from(signedCreation).unsignedHash,nativeDraft.signingDigest);
 const creationArchive=Buffer.from(JSON.stringify({schemaVersion:1,intent:enrollmentAuthorization.intent,quote:gas.quote,
  signature:signedEnrollment.signature,signedTransaction:signedCreation,authorizationDigest:enrollmentAuthorization.authorization.authorizationDigest,
  consentVerifiedAt:enrollmentAuthorization.consentVerifiedAt}));
 const archivedCreation={archiveBytes:creationArchive,expectedArchiveDigest:sha(creationArchive)};
 const enrollmentDraftBytes=Buffer.from(JSON.stringify(nativeDraft)),enrollmentDraftSha256=sha(enrollmentDraftBytes);
 const enrollmentStage={status:'LOCAL_BASE_WALLET_ENROLLMENT_DRAFT_STAGED',transactionId:nativeDraft.intent.transactionId,
  relayer:f.sender,relayNonce:String(enrollmentNonce),draftSha256:enrollmentDraftSha256,preparationDigest:nativeDraft.preparationDigest,
  signingDigest:nativeDraft.signingDigest,signingAuthorized:false};
 const bindingInput={...archivedCreation,draftBytes:enrollmentDraftBytes,expectedDraftDigest:enrollmentDraftSha256,staged:enrollmentStage,now:enrollmentNow(0)};
 const binding=verifySignedBaseWalletEnrollmentSubmission(bindingInput);
 assert.equal(binding.relayNonce,String(enrollmentNonce));
 assert.equal(binding.transactionHash,keccak256(signedCreation));
 assert.equal(binding.broadcastAuthorized,false);
 assert.ok(!JSON.stringify(binding).includes(signedCreation));
 assert.throws(()=>verifySignedBaseWalletEnrollmentSubmission({...bindingInput,staged:{...enrollmentStage,relayNonce:String(enrollmentNonce+1n)}}),/staged draft/);
 assert.throws(()=>verifySignedBaseWalletEnrollmentSubmission({...bindingInput,now:enrollmentNow(60)}),/authorized time window/);

 const authority=generateKeyPairSync('ed25519'),publicKeyPem=Buffer.from(authority.publicKey.export({format:'pem',type:'spki'}));
 const clock=()=>Date.parse(enrollmentNow(0));
 const packageSha256=sha(Buffer.from('local enrollment fixture package'));
 const trust={publicKeyPem,expectedPublicKeySha256:sha(publicKeyPem),expectedPackageSha256:packageSha256,
  expectedKeyArn:fixtureKeyArn,expectedRelayer:f.sender};
 const fields={transactionId:nativeDraft.intent.transactionId,quoteDigest:gas.quote.digest,draftSha256:enrollmentDraftSha256,
  signingDigest:nativeDraft.signingDigest,relayer:f.sender,keyArn:fixtureKeyArn,packageSha256,issuedAt:clock(),expiresAt:clock()+5000};
 const approvalBytes=walletEnrollmentSigningApprovalBytes(fields),approvalSignature=signApproval(null,approvalBytes,authority.privateKey);
 const approval={...fields,signature:approvalSignature.toString('base64')};
 const consumed={status:'LOCAL_WALLET_ENROLLMENT_SIGNING_CLAIM_CONSUMED',transactionId:fields.transactionId,
  approvalDigest:sha(Buffer.concat([approvalBytes,approvalSignature])),signingDigest:fields.signingDigest,
  claimedAt:enrollmentNow(0),expiresAt:fields.expiresAt,signingAuthorized:false,broadcastAuthorized:false};
 const brokerInput={draftBytes:enrollmentDraftBytes,expectedDraftDigest:enrollmentDraftSha256,approval,trust,
  preparation:draftInput,staged:enrollmentStage};
 let signingRequests=0,claimed=false;
 const claim=async value=>{
  assert.deepEqual(value,approval);
  if(claimed)throw Error('Enrollment approval already consumed');
  claimed=true;
  return consumed;
 };
 const fixture=(failure=false)=>config=>{
  assert.equal(config.maxAttempts,1);
  return kmsFixtureClient(new Wallet(bytesToHex(f.key)),()=>{
   signingRequests++;
   if(failure)throw Error('fixture uncertain response');
  });
 };
 let retainedArchive;
 const retainSubmission=async (reportBytes,expectedReportDigest,completion)=>{
  assert.equal(sha(reportBytes),expectedReportDigest);
  assert.deepEqual(JSON.parse(String(reportBytes)),binding);
  assert.equal(completion.approvalDigest,consumed.approvalDigest);
  assert.equal(completion.completedAt,enrollmentNow(0));
  retainedArchive=Buffer.from(completion.archiveBytes);
  return {status:'LOCAL_BASE_WALLET_ENROLLMENT_SUBMISSION_BOUND',transactionId:binding.transactionId,
   approvalDigest:completion.approvalDigest,archiveSha256:sha(retainedArchive),bindingDigest:binding.bindingDigest,
   executionRef:'eip155:8453:tx:'+binding.transactionHash,broadcastAuthorized:false,submitted:false,financialExecutionEnabled:false};
 };
 const broker={clock,claim,retainSubmission,createFixtureKmsClient:fixture()};
 await assert.rejects(rehearseProtectedWalletEnrollmentSigning({...brokerInput,preparation:{...draftInput,
  second:enrollmentSource(enrollmentInput.second,'nonce')}},broker),/funding or nonce/);
 assert.equal(claimed,false);
 assert.equal(signingRequests,0);
 const rehearsal=await rehearseProtectedWalletEnrollmentSigning(brokerInput,broker);
 assert.equal(rehearsal.broadcastAuthorized,false);
 assert.deepEqual(rehearsal.binding,binding);
 assert.equal(rehearsal.archiveSha256,archivedCreation.expectedArchiveDigest);
 assert.deepEqual(retainedArchive,creationArchive);
 assert.equal(Object.hasOwn(rehearsal,'archiveBytes'),false);
 await assert.rejects(rehearseProtectedWalletEnrollmentSigning(brokerInput,broker),/already consumed/);
 assert.equal(signingRequests,1);
 claimed=false;
 await assert.rejects(rehearseProtectedWalletEnrollmentSigning(brokerInput,{...broker,createFixtureKmsClient:fixture(true)}),/reconcile the signature/);
 await assert.rejects(rehearseProtectedWalletEnrollmentSigning(brokerInput,broker),/already consumed/);
 assert.equal(signingRequests,2);
 claimed=false;
 await assert.rejects(rehearseProtectedWalletEnrollmentSigning(brokerInput,{...broker,retainSubmission:async (...args)=>{
  await retainSubmission(...args);
  throw Error('fixture response lost after archive commit');
 }}),/reconcile the signature/);
 assert.deepEqual(retainedArchive,creationArchive);
 await assert.rejects(rehearseProtectedWalletEnrollmentSigning(brokerInput,broker),/already consumed/);
 assert.equal(signingRequests,3);

 let durableArchive,creationTimestamp=f.time();
 if(ledgerFixture){
  const {controls,now,fundAndReserve}=ledgerFixture;
  await fundAndReserve(gas.quote,enrollmentAuthorization.authorization);
  let current=await now();
  const issued={...draftInput,loadHeldReservation:id=>controls.signingReservation(id),clock:()=>new Date(current).toISOString()};
  const draft=await prepareBaseWalletEnrollmentSigningDraft(issued);
  const draftBytes=Buffer.from(JSON.stringify(draft)),draftSha256=sha(draftBytes);
  const stage=await controls.stageBaseWalletEnrollmentRehearsal(draftBytes,draftSha256);
  current=await now();
  const permitted={...fields,draftSha256,signingDigest:draft.signingDigest,issuedAt:current,expiresAt:current+5000};
  const detached={...permitted,signature:signApproval(null,walletEnrollmentSigningApprovalBytes(permitted),authority.privateKey).toString('base64')};
  const prepared={draftBytes,expectedDraftDigest:draftSha256,approval:detached,trust,preparation:issued,staged:stage};
  let calls=0;
  const adapters={clock:()=>current,createFixtureKmsClient:()=>kmsFixtureClient(new Wallet(bytesToHex(f.key)),()=>{calls++;}),
   claim:async (approval,trust)=>{
    const result=await controls.claimWalletEnrollmentSigningRehearsal(approval,trust);
    current=Date.parse(result.claimedAt);
    return result;
   },retainSubmission:async (...proof)=>{
    await controls.bindBaseWalletEnrollmentRehearsal(...proof);
    throw Error('simulated response loss after the PostgreSQL commit');
   }};
  await assert.rejects(rehearseProtectedWalletEnrollmentSigning(prepared,adapters),/reconcile the signature/);
  await assert.rejects(rehearseProtectedWalletEnrollmentSigning(prepared,adapters),/already consumed/);
  assert.equal(calls,1);
  durableArchive=await controls.readWalletEnrollmentArchiveRehearsal(gas.quote.transactionId);
  const signed=JSON.parse(String(durableArchive.archiveBytes));
  assert.equal(signed.signedTransaction,signedCreation);
  creationTimestamp=BigInt(Math.floor(Date.parse(signed.consentVerifiedAt)/1000));
 }
 const vmTransaction=durableArchive?JSON.parse(String(durableArchive.archiveBytes)).signedTransaction:signedCreation;
 const creationBlock=createBlock({header:{number:1n,timestamp:creationTimestamp,gasLimit:30_000_000n,baseFeePerGas:7n}},{common:f.vm.common});
 const expiredFork=await f.vm.shallowCopy();
 const lateCreationBlock=createBlock({header:{number:1n,timestamp:f.time()+60n,gasLimit:30_000_000n,baseFeePerGas:7n}},{common:expiredFork.common});
 const failedCreation=await runTx(expiredFork,{tx:createTxFromRLP(hexToBytes(signedCreation),{common:expiredFork.common}),block:lateCreationBlock});
 rejected(failedCreation);
 const creation=await runTx(f.vm,{tx:createTxFromRLP(hexToBytes(vmTransaction),{common:f.vm.common}),block:creationBlock});
 ok(creation);
 const [enrolled]=f.logs(creation,factory);
 assert.equal(enrolled.name,'WalletEnrolled');
 assert.deepEqual([...enrolled.args].map(value=>value.toLowerCase()),[predicted,owner.address.toLowerCase(),f.sender.toLowerCase(),salt]);
 const creationHash=keccak256(signedCreation),rpcHex=value=>'0x'+value.toString(16);
 const reply=(sourceId,drift)=>({sourceId,async request(method,params){
  const reverted=drift==='late-revert';
  if(method==='eth_chainId')return '0x2105';
  if(method==='eth_getBlockByNumber')return {number:'0x1',hash:blockHash,timestamp:rpcHex(creationTimestamp+(drift==='late'||reverted?60n:0n))};
  if(method==='eth_getCode')return bytesToHex(await runtime(params[0]));
  if(method==='eth_call')return '0x'+(2n).toString(16).padStart(64,'0');
  assert.deepEqual(params,[creationHash]);
  const shared={blockHash,blockNumber:'0x1',transactionIndex:'0x0',type:'0x2',from:f.sender,to:factory.address};
  if(method==='eth_getTransactionByHash')return {...shared,hash:creationHash,chainId:'0x2105',value:'0x0',nonce:rpcHex(enrollmentNonce),
   gas:rpcHex(8000000n),input:guardedDraft.transaction.data,maxFeePerGas:'0xa',maxPriorityFeePerGas:'0x2',accessList:[]};
  assert.equal(method,'eth_getTransactionReceipt');
  const logs=drift==='missing-event'||reverted?[]:creation.execResult.logs.map(([address,topics,data],index)=>({address:bytesToHex(address),
   topics:topics.map(bytesToHex),data:bytesToHex(data),removed:false,logIndex:rpcHex(index),blockHash,blockNumber:'0x1',transactionHash:creationHash}));
  return {...shared,transactionHash:creationHash,status:reverted?'0x0':'0x1',
   gasUsed:rpcHex(reverted?failedCreation.totalGasSpent:creation.totalGasSpent),effectiveGasPrice:'0x9',
   l1Fee:drift==='fees'||reverted?'0x15':drift==='disagree'?'0x4':'0x3',operatorFee:'0x2',logs};
 }});
 const creationEvidence={...archivedCreation,first:reply('enroll-one'),second:reply('enroll-two')};
 const creationReceipt=await verifyFinalizedBaseWalletEnrollment(creationEvidence);
 const receiptConfigs=['first','second'].map(sourceId=>({sourceId,endpoint:`https://${sourceId}.wallet-fixture.invalid/rpc`}));
 const transport=(readers,requests)=>async(url,options)=>{
  const host=new URL(url).hostname;
  const reader=host==='first.wallet-fixture.invalid'?readers[0]:readers[1];
  const {id,method,params}=JSON.parse(options.body);
  requests.push({method,params});
  return Response.json({id,jsonrpc:'2.0',result:await reader.request(method,params)});
 };
 const requests=[];
 const observed=await observeBaseWalletReceipt('enrollment','success',archivedCreation,...receiptConfigs,
  transport([creationEvidence.first,creationEvidence.second],requests));
 assert.deepEqual(observed,creationReceipt);
 assert.deepEqual(new Set(requests.map(row=>row.method)),new Set([
  'eth_chainId','eth_getTransactionReceipt','eth_getBlockByNumber','eth_getTransactionByHash','eth_getCode','eth_call',
 ]));
 assert.ok(!JSON.stringify(requests).includes(signedCreation));
 await assert.rejects(observeBaseWalletReceipt('enrollment','success',archivedCreation,receiptConfigs[0],
  {...receiptConfigs[0],sourceId:'other-name'},()=>assert.fail('RPC reached before the provider identity check')),/distinct wallet receipt provider/);
 await assert.rejects(observeBaseWalletReceipt('enrollment','success',{...archivedCreation,expectedArchiveDigest:sha(Buffer.from('other'))},
  ...receiptConfigs,()=>assert.fail('RPC reached before the archive check')),/Untrusted wallet enrollment archive/);
 assert.equal(creationReceipt.receipt.walletRuntimeSha256,sha(await runtime(predicted)));
 assert.equal(creationReceipt.receipt.outerExecutionWei,String(creation.totalGasSpent*9n));
 assert.equal(creationReceipt.cost.outcome,'SUCCESS');
 assert.equal(creationReceipt.projection.chargeUnits,String(creation.totalGasSpent*9n+5n));
 assert.equal(creationReceipt.projection.refundUnits,String(80000050n-creation.totalGasSpent*9n-5n));
 assert.equal(creationReceipt.chargeAuthorized,false);
 if(durableArchive){
  const {controls,ledger,balance,funding}=ledgerFixture;
  const {gasAccounts}=await import('../../services/control-foundation/src/gas-controls.ts');
  const observed=await verifyFinalizedBaseWalletEnrollment({...creationEvidence,...durableArchive});
  assert.equal(observed.cost.executionRef,durableArchive.executionRef);
  const bytes=Buffer.from(JSON.stringify(observed)),args=[bytes,sha(bytes),durableArchive.expectedArchiveDigest,'d'.repeat(64)];
  const closed=await Promise.all(Array.from({length:2},()=>controls.rehearseBaseWalletEnrollmentReceipt(...args)));
  assert.deepEqual(closed[0],closed[1]);
  assert.equal(closed[0].closure.chargeUnits,observed.projection.chargeUnits);
  const accounts=gasAccounts(gas.quote),charge=BigInt(observed.projection.chargeUnits);
  assert.equal(await balance(accounts.held),'0');
  assert.equal(await balance(accounts.ethHeld),'0');
  assert.equal(await balance(accounts.prepaid),String(BigInt(funding)-charge));
  assert.equal(await balance(accounts.expense),String(charge));
  const settled=(await ledger.verify()).head;
  await controls.rehearseBaseWalletEnrollmentReceipt(...args);
  assert.deepEqual((await ledger.verify()).head,settled);
  t.diagnostic('Recovered the exact committed archive and reconciled the VM receipt once in PostgreSQL');
 }
 for(const [drift,error] of [['missing-event',/one finalized paid wallet/],['late',/deadline/],['fees',/gas limits/],['disagree',/providers disagree/]])
  await assert.rejects(verifyFinalizedBaseWalletEnrollment({...creationEvidence,second:reply('enroll-two',drift)}),error);
 const failedReceipt=await verifyFinalizedBaseWalletEnrollmentFailure({...creationEvidence,
  first:reply('enroll-one','late-revert'),second:reply('enroll-two','late-revert')});
 assert.equal(failedReceipt.cost.outcome,'REVERT');
 assert.equal(failedReceipt.receipt.outsideQuoteDeadline,true);
 assert.equal(failedReceipt.receipt.outsideQuotedFees,true);
 assert.deepEqual(failedReceipt.projection,{customerCharged:false,chargeUnits:'0',refundUnits:gas.quote.maximumPaymentUnits});
 await assert.rejects(verifyFinalizedBaseWalletEnrollmentFailure(creationEvidence),/failed or receipt mismatch/);
 rejected(await f.call(factory,'createAccountFor',guardedArgs));
 assert.deepEqual(f.logs(await f.call(factory,'createAccount',args),factory),[]);
 await assert.rejects(prepareBaseWalletEnrollment(enrollmentInput),/already has runtime/);
 await assert.rejects(verifyBaseWalletEnrollmentGasConsent(signedEnrollment),/already has runtime/);
 const enrollment={schemaVersion:1,chainId:'8453',account:enrollmentDraft.account,contractSetDigest:enrollmentDraft.contractSetDigest,
  walletRuntimeSha256:sha(await runtime(predicted)),initCodeHash:enrollmentDraft.initCodeHash,salt:enrollmentDraft.salt,
  guardians:enrollmentDraft.guardians,threshold:enrollmentDraft.threshold,delaySeconds:enrollmentDraft.delaySeconds};
 const pack=e=>{const enrollmentBytes=Buffer.from(JSON.stringify(e));return {enrollmentBytes,expectedEnrollmentDigest:sha(enrollmentBytes)};};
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
 const renewedVerified=await verifyBaseRecoveryRelayConsent(renewedInput);
 assert.equal(renewedVerified.intent.data,renewed.intent.data);
 const nonce=(await f.vm.stateManager.getAccount(createAddressFromString(f.sender))).nonce;
 const draftPeers=(sourceId,drift)=>{
  const original=reader(sourceId);
  return {state:{...original,async request(method,params){
   if(drift==='proposal'&&method==='eth_call'&&params[0].data===id('pendingRecovery()').slice(0,10))return '0x'+'0'.repeat(192);
   return original.request(method,params);
  }},
   fees:{sourceId,async request(method,params){
    if(method==='eth_getBlockByNumber')return {...await original.request(method,params),baseFeePerGas:'0x7'};
    if(method==='eth_call')return '0x'+(drift==='fees'?'ff':'2').padStart(64,'0');
    return original.request(method,params);
   }},
   balance:{sourceId,async request(method,params){
    assert.equal(method,'eth_getBalance');
    assert.deepEqual(params,[f.sender,pin]);
    return drift==='balance'?'0x1':'0x1000000';
   }},
   nonce:{sourceId,async request(method,params){
    assert.equal(method,'eth_getTransactionCount');
    assert.deepEqual(params,[f.sender,'pending']);
    return '0x'+(drift==='nonce'?nonce+1n:nonce).toString(16);
   }}};
 };
 const reserveReceipt={sequence:'1',requestHash:'a'.repeat(64),eventHash:'b'.repeat(64)};
 const held={quote:renewed.quote,reserveReceipt,authorizationDigest:renewedVerified.authorization.authorizationDigest};
 const preparation={...renewedInput,clock:nowString,relayerNonce:String(nonce),maxPriorityFeePerGasWei:'2',
  first:draftPeers('relay-one'),second:draftPeers('relay-two'),loadHeldReservation:async id=>{
   assert.equal(id,renewed.quote.transactionId);
   return held;
  }};
 for(const [drift,error] of [['nonce',/balance or pending nonce/],['balance',/balance or pending nonce/],['proposal',/Pending recovery changed/]])
  await assert.rejects(prepareBaseRecoverySigningDraft({...preparation,second:draftPeers('relay-two',drift)}),error);
 await assert.rejects(prepareBaseRecoverySigningDraft({...preparation,first:draftPeers('relay-one','fees'),
  second:draftPeers('relay-two','fees')}),/prices exceed/);
 await assert.rejects(prepareBaseRecoverySigningDraft({...preparation,loadHeldReservation:async()=>({...held,authorizationDigest:'c'.repeat(64)})}),
  /committed recovery gas reservation/);
 const prepared=await prepareBaseRecoverySigningDraft(preparation);
 assert.equal(prepared.persistedForSigning,false);
 assert.equal(prepared.signed,false);
 assert.equal(prepared.nonceLocked,false);
 assert.deepEqual(prepared.reserveReceipt,reserveReceipt);
 const operator=new Wallet(bytesToHex(f.key));
 const raw=await operator.signTransaction({type:2,chainId:8453,to:account.address,nonce,gasLimit:100000n,
  maxFeePerGas:10n,maxPriorityFeePerGas:2n,data:renewed.intent.data,value:0n,accessList:[]});
 assert.equal(Transaction.from(raw).unsignedSerialized,prepared.unsignedType2);
 assert.equal(Transaction.from(raw).unsignedHash,prepared.signingDigest);
 const seal={schemaVersion:1,intent:renewedVerified.intent,quote:renewedVerified.quote,signature:renewedInput.signature,
  signedTransaction:raw,authorizationDigest:renewedVerified.authorization.authorizationDigest,consentVerifiedAt:renewedVerified.consentVerifiedAt};
 const archive=entry=>{const archiveBytes=Buffer.from(JSON.stringify(entry));return {archiveBytes,expectedArchiveDigest:sha(archiveBytes)};};
 const draftBytes=Buffer.from(JSON.stringify(prepared)),expectedDraftDigest=sha(draftBytes);
 const staged={status:'LOCAL_BASE_RECOVERY_PREPARATION_RECORDED',transactionId:prepared.intent.transactionId,relayer:f.sender,
  relayerNonce:String(nonce),preparationDigest:prepared.preparationDigest,draftSha256:expectedDraftDigest,
  signingDigest:prepared.signingDigest,signingAuthorized:false};
 const submissionInput={draftBytes,expectedDraftDigest,staged,...archive(seal),now:nowString()};
 assert.throws(()=>verifySignedBaseRecoverySubmission({...submissionInput,staged:{...staged,relayerNonce:String(nonce+1n)}}),/immutable staged draft/);
 assert.throws(()=>verifySignedBaseRecoverySubmission({...submissionInput,now:nowString(60)}),/has expired/);
 const wrong=await operator.signTransaction({type:2,chainId:8453,to:account.address,nonce:nonce+1n,gasLimit:100000n,
  maxFeePerGas:10n,maxPriorityFeePerGas:2n,data:renewed.intent.data,value:0n,accessList:[]});
 assert.throws(()=>verifySignedBaseRecoverySubmission({...submissionInput,...archive({...seal,signedTransaction:wrong})}),/not the staged/);
 const submission=verifySignedBaseRecoverySubmission(submissionInput);
 assert.equal(submission.transactionHash,keccak256(raw));
 assert.equal(submission.broadcastAuthorized,false);
 assert.equal(submission.recorded,false);
 assert.equal(JSON.stringify(submission).includes(raw),false);
 const typed=createTxFromRLP(hexToBytes(raw),{common:f.vm.common});
 const fork=await f.vm.shallowCopy();
 const lateTx=createTxFromRLP(hexToBytes(raw),{common:fork.common});
 const lateBlock=createBlock({header:{number:1n,timestamp:f.time()+60n,gasLimit:30_000_000n,baseFeePerGas:7n}},{common:fork.common});
 const reverted=await runTx(fork,{tx:lateTx,block:lateBlock});
 rejected(reverted);
 assert.equal(reverted.execResult.logs?.length??0,0);
 const block=createBlock({header:{number:1n,timestamp:f.time(),gasLimit:30_000_000n,baseFeePerGas:7n}},{common:f.vm.common});
 const finalized=await runTx(f.vm,{tx:typed,block});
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
 const hash=keccak256(raw),hex=n=>'0x'+BigInt(n).toString(16),word=n=>'0x'+BigInt(n).toString(16).padStart(64,'0');
 const chain=(sourceId,drift)=>({sourceId,async request(method,params){
  if(method==='eth_chainId')return '0x2105';
  if(method==='eth_getBlockByNumber')return {number:'0x1',hash:blockHash,timestamp:hex(f.time()+(drift==='late-failure'?60n:0n))};
  if(method==='eth_getTransactionReceipt'||method==='eth_getTransactionByHash'){
   assert.deepEqual(params,[hash]);
   const fields={blockHash,blockNumber:'0x1',transactionIndex:'0x0',type:'0x2',from:f.sender,to:account.address};
   if(method==='eth_getTransactionByHash')return {...fields,hash,chainId:'0x2105',value:'0x0',nonce:hex(nonce),gas:hex(100000n),
    input:drift==='calldata'?'0x':renewed.intent.data,maxFeePerGas:'0xa',maxPriorityFeePerGas:'0x2',accessList:[]};
   const logs=(drift==='late-failure'?[]:finalized.execResult.logs).map(([address,topics,data],i)=>({address:bytesToHex(address),topics:topics.map(bytesToHex),
    data:drift==='owner'?'0x'+'0'.repeat(64):bytesToHex(data),removed:false,logIndex:hex(i),blockHash,blockNumber:'0x1',transactionHash:hash}));
   return {...fields,status:['reverted','late-failure'].includes(drift)?'0x0':'0x1',transactionHash:hash,
    gasUsed:hex(drift==='late-failure'?reverted.totalGasSpent:finalized.totalGasSpent),effectiveGasPrice:'0x9',
    l1Fee:hex(['fees','late-failure'].includes(drift)?21n:drift==='disagree'?4n:3n),operatorFee:'0x2',logs};
  }
  if(method==='eth_getCode')return bytesToHex(await runtime(account.address));
  assert.equal(method,'eth_call');
  assert.equal(params[0].data,'0x275aedd2'+word(drift==='late-failure'?reverted.totalGasSpent:finalized.totalGasSpent).slice(2));
  return word(2n);
 }});
 const receiptInput={...pack(enrollment),...archive(seal),first:chain('one'),second:chain('two')};
 for(const [drift,error] of [['owner',/wrong owner or revision/],['fees',/exceeds quoted ceilings/],['reverted',/failed or receipt mismatch/],
  ['calldata',/does not match the privately retained/],['disagree',/providers disagree/]])
  await assert.rejects(verifyFinalizedBaseRecoveryRelay({...receiptInput,second:chain('two',drift)}),error);
 await assert.rejects(verifyFinalizedBaseRecoveryRelay({...receiptInput,...archive({...seal,signature:await sign(owner)})}),/replacement owner/);
 const fees=await verifyFinalizedBaseRecoveryRelay(receiptInput);
 assert.equal(fees.currentOwner,replacement.address.toLowerCase());
 assert.equal(fees.newRevision,'1');
 assert.equal(fees.networkWei,String(finalized.totalGasSpent*9n+5n));
 assert.equal(fees.cost.outcome,'SUCCESS');
 assert.equal(fees.cost.executionRef,'eip155:8453:tx:'+submission.transactionHash);
 assert.equal(fees.ledgerPosted,false);
 const recoveredRequests=[];
 assert.deepEqual(await observeBaseWalletReceipt('recovery','success',receiptInput,...receiptConfigs,
  transport([receiptInput.first,receiptInput.second],recoveredRequests)),fees);
 assert.ok(!JSON.stringify(recoveredRequests).includes(raw));
 const sameSecondConsent=new Date(Number(f.time())*1000+600).toISOString();
 const sameSecondArchive=archive({...seal,consentVerifiedAt:sameSecondConsent});
 const sameSecondReceipt=await observeBaseWalletReceipt('recovery','success',{...receiptInput,...sameSecondArchive},...receiptConfigs,
  transport([receiptInput.first,receiptInput.second],[]));
 assert.equal(sameSecondReceipt.cost.executionRef,fees.cost.executionRef);
 const failed=await verifyFinalizedBaseRecoveryFailure({...receiptInput,first:chain('one','late-failure'),second:chain('two','late-failure')});
 assert.equal(failed.cost.outcome,'REVERT');
 assert.equal(failed.cost.executionRef,fees.cost.executionRef);
 assert.equal(failed.outsideQuoteDeadline,true);
 assert.equal(failed.outsideQuotedFees,true);
 assert.equal(failed.customerChargeAllowed,false);
 assert.equal(failed.networkWei,String(reverted.totalGasSpent*9n+23n));
 assert.deepEqual(await observeBaseWalletReceipt('recovery','revert',receiptInput,...receiptConfigs,
  transport([chain('one','late-failure'),chain('two','late-failure')],[])),failed);
 await assert.rejects(verifyFinalizedBaseRecoveryFailure(receiptInput),/failed or receipt mismatch/);
});
