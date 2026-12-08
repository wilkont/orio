import assert from 'node:assert/strict';
import {createHash,generateKeyPairSync,randomUUID,sign} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {Readable} from 'node:stream';
import test from 'node:test';
import {Interface,Transaction,Wallet,id,keccak256,ZeroAddress,ZeroHash} from 'ethers';
import {createBlock} from '@ethereumjs/block';
import {createTxFromRLP} from '@ethereumjs/tx';
import {bytesToHex,createAccount,createAddressFromString,hexToBytes} from '@ethereumjs/util';
import {runTx} from '@ethereumjs/vm';
import {ControlLedger} from '../../services/control-foundation/src/ledger.ts';
import {GasControls,gasAccounts} from '../../services/control-foundation/src/gas-controls.ts';
import {companyBundleSigningApprovalBytes} from '../../services/control-foundation/src/company-bundle-signing-approval.ts';
import {companyBundleBroadcastApprovalBytes} from '../../services/control-foundation/src/company-bundle-broadcast-approval.ts';
import {observeCompanyBundleBroadcastRecovery} from '../../services/control-foundation/src/company-bundle-broadcast-recovery.ts';
import {HttpsBaseTreasuryReader} from '../../services/control-foundation/src/chain-rpc.ts';
import {userOperationEventTopic} from '../../services/control-foundation/src/finalized-user-operation.ts';
import {prepareSyntheticCompanyBundle} from '../scripts/base-company-archive-qualification-fixture.mjs';
import {observeCompanyBaseBundleLiquidity} from '../sdk/base-company-bundle-liquidity.mjs';
import {rehearseProtectedCompanyBundleSigning} from '../sdk/base-company-bundle-protected-signing.mjs';
import {verifyCompanyBaseBundleBroadcastReadiness} from '../sdk/base-company-bundle-broadcast-readiness.mjs';
import {rehearseCompanyBaseBundleBroadcast} from '../sdk/base-company-bundle-broadcast.mjs';
import {companyBundleArchiveAuthorizationBytes,companyBundleArchiveWriteAuthorizationBytes,storeVersionedCompanyBaseBundleArchive,
 verifyVersionedCompanyBaseBundleSubmission} from '../sdk/base-company-bundle-archive-store.mjs';
import {fixtureKeyArn,kmsFixtureClient} from '../test/helpers/kms-signing-fixture.mjs';
import {createFixture} from '../test/helpers/vm.mjs';
import {compileContracts} from '../scripts/compile.mjs';
import {quoteBaseWalletAction} from '../sdk/base-wallet-quote.mjs';

const {Pool}=createRequire(new URL('../../services/control-foundation/package.json',import.meta.url))('pg');
const rootUrl=new URL(process.env.ORIO_TEST_DATABASE_URL??'about:blank');
if(!['127.0.0.1','localhost'].includes(rootUrl.hostname)||rootUrl.pathname!=='/orio_test')
 throw Error('Use the isolated local PostgreSQL test harness');
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const json=data=>Buffer.from(JSON.stringify(data));
const evidence='a'.repeat(64);
const entryPoint='0x4337084d9e255ff0702461cf8895ce9e3b5ff108';
const openingEth=2_000_000_000_000n;

async function createCompanyVm(keys){
 const artifacts=compileContracts(true,undefined,true),f=await createFixture(artifacts,8453);
 const source='@account-abstraction/contracts/core/EntryPoint.sol',gasSource='src/ORIOBaseGasContracts.sol';
 const deployed=await f.deploy(source,'EntryPoint',[]),entry={...deployed,address:entryPoint};
 const runtime=address=>f.vm.stateManager.getCode(createAddressFromString(address));
 // A pre-created account exercises handleOps. The cloned fixture code does not qualify counterfactual deployment.
 const code=await runtime(deployed.address);
 await f.vm.stateManager.putCode(createAddressFromString(entryPoint),code);
 const entryHash=keccak256(code);
 const paymaster=await f.deploy(gasSource,'ORIOBaseTreasuryPaymaster',[entryHash,f.authority.address]);
 const factory=await f.deploy(gasSource,'ORIOBaseRecoverableGasAccountFactory',
  [entryHash,paymaster.address,keccak256(await runtime(paymaster.address))]);
 const accountArgs=[keys.owner.address,[f.sender,keys.reservation.address],2,172800,ZeroHash];
 const [sender]=await f.read(factory,'getAddress',accountArgs);
 const ok=result=>assert.equal(result.execResult.exceptionError,undefined,bytesToHex(result.execResult.returnValue));
 ok(await f.call(factory,'createAccount',accountArgs));
 const account={address:sender,api:new Interface(artifacts[gasSource].ORIOBaseRecoverableGasAccount.abi)};
 ok(await f.govern(paymaster,'configure',[keys.reservation.address,true,0]));
 ok(await f.call(paymaster,'deposit',[],f.key,openingEth));
 const currency=await f.deploy('test/MonetaryFixtures.sol','MockMasterToken',[18]);
 ok(await f.call(currency,'mintFixture',[sender,10n]));
 const localVm={sender:sender.toLowerCase(),currency:currency.address,paymaster:paymaster.address,factory:factory.address,
  ownerRevision:String((await f.read(account,'ownerRevision'))[0]),paymasterRevision:String((await f.read(paymaster,'revision'))[0])};
 return {...f,entry,paymaster,currency,localVm,ok};
}

test('company bundle joins real reserved UserOperation, one KMS-protocol claim, and verified archive in PostgreSQL',async()=>{
 const root=new Pool({connectionString:rootUrl.href}),runId=randomUUID().replaceAll('-','');
 const name='orio_test_gas_'+runId,runtime=name+'_rt',url=new URL(rootUrl);url.pathname='/'+name;
 let pool;
 try{
  await root.query('CREATE DATABASE '+name);
  pool=new Pool({connectionString:url.href});
  for(const migration of ['001_ledger','008_gas_controls','009_gas_execution_bindings','018_protected_gas_signing',
   '028_base_recovery_relay_local_receipts','029_base_recovery_relay_local_prepare','032_base_company_bundle_local_close',
   '033_base_company_bundle_local_submission','034_base_company_bundle_local_liquidity','035_base_company_bundle_local_signing_claim',
   '036_base_company_bundle_local_signing_completion','037_base_company_bundle_local_broadcast_claim']){
   const directory=Number(migration.slice(0,3))<20?'migrations':'pending-migrations';
   const path=new URL('../../services/control-foundation/'+directory+'/'+migration+'.sql',import.meta.url);
   await pool.query((await readFile(path,'utf8')).replaceAll('orio_ledger_runtime',runtime));
  }
  const ledger=new ControlLedger(pool),controls=new GasControls(pool);
  const keys={owner:Wallet.createRandom(),reservation:Wallet.createRandom(),relayer:Wallet.createRandom()};
  const relayerAccount='gas_base_relayer_eth_'+keys.relayer.address.toLowerCase();
  const vmFixture=await createCompanyVm(keys);
  // The fixture's approvals, simulated blocks and broker share PostgreSQL time. The host and container clocks can differ.
  let fixtureTime;
  const clock=()=>fixtureTime;
  const synchronize=async()=>{
   const [{now}]=(await pool.query('SELECT clock_timestamp() AS now')).rows;
   fixtureTime=now.getTime();
   return fixtureTime;
  };
  await synchronize();
  const {input,permit,quote}=await prepareSyntheticCompanyBundle({qualificationId:runId,keys,localVm:vmFixture.localVm,loadReservation:async quote=>{
   const accounts=gasAccounts(quote);
   const cash='gas_cash_fixture',capital='gas_company_capital_fixture',eth='native:8453:ETH';
   for(const [id,asset,normalSide] of [[accounts.prepaid,quote.paymentAsset,'credit'],[cash,quote.paymentAsset,'debit'],
    [accounts.ethAvailable,eth,'debit'],[relayerAccount,eth,'debit'],[capital,eth,'credit']])await ledger.createAccount({id,asset,normalSide,allowNegative:false});
   await ledger.post({idempotencyKey:'fund',externalRef:'company-archive-fixture-funding',description:'Synthetic gas funding',postings:[
    {accountId:accounts.prepaid,side:'credit',units:'10000'},{accountId:cash,side:'debit',units:'10000'},
    {accountId:accounts.ethAvailable,side:'debit',units:String(openingEth)},
    {accountId:relayerAccount,side:'debit',units:String(openingEth)},{accountId:capital,side:'credit',units:String(2n*openingEth)},
   ]});
   await controls.reserve(quote,{ownerRef:quote.ownerRef,quoteDigest:quote.digest,actionDigest:quote.actionDigest,
    maximumPaymentUnits:quote.maximumPaymentUnits,authorizationDigest:evidence});
   return controls.signingReservation(quote.transactionId);
  }},clock);
  const timestamp=Math.floor(await synchronize()/1000),blockHash=id('company integration '+runId),hex=n=>'0x'+BigInt(n).toString(16);
  const header={number:'0xa',hash:blockHash,timestamp:hex(timestamp),baseFeePerGas:hex(100000)};
  const makeReaders=({sourceId})=>{
   const state={sourceId,async request(method){
    if(method==='eth_getCode')return '0x';
    if(method==='eth_getTransactionCount')return hex(input.relayerNonce);
    return header;
   }};
   return {state,balance:{sourceId,request:async()=>hex(2000000000000n)},fees:{sourceId,async request(method,args){
    if(method==='eth_chainId')return '0x2105';
    if(method==='eth_getBlockByNumber')return header;
    const amount=args[0].data.startsWith('0xf1c7a58b')?20000000000n:0n;
    return '0x'+amount.toString(16).padStart(64,'0');
   }}};
  };
  const {draft,liquidity}=await observeCompanyBaseBundleLiquidity(input,{sourceId:'one'},{sourceId:'two'},{makeReaders,clock});
  const preparedRef='eip155:8453:reservation:'+permit.permit.reservationId.slice(2);
  await controls.prepare(quote.transactionId,draft.operationId,preparedRef,quote.operations[0].callDigest);
  await controls.prepareProtectedSignature(quote.transactionId,draft.operationId,preparedRef,permit.digest);
  await controls.bindExecution(quote.transactionId,draft.operationId,preparedRef,
   'eip155:8453:userop:'+draft.userOperationHash.slice(2),draft.signedEnvelopeDigest);
  const draftBytes=json(draft),draftSha256=sha(draftBytes),liquidityBytes=json(liquidity);
  await controls.stageCompanyBundleRehearsal(draftBytes,draftSha256,liquidityBytes,sha(liquidityBytes));

  const authority=generateKeyPairSync('ed25519'),publicKeyPem=Buffer.from(authority.publicKey.export({format:'pem',type:'spki'}));
  const trust={publicKeyPem,expectedPublicKeySha256:sha(publicKeyPem)};
  const approved=(body,encode)=>({...body,signature:sign(null,encode(body),authority.privateKey).toString('base64')});
  const shared={transactionId:draft.transactionId,quoteDigest:draft.quoteDigest};
  const approval=approved({...shared,draftSha256,liquidityEvidenceDigest:liquidity.evidenceDigest,
   signingDigest:draft.signingDigest,relayer:draft.relayer,keyArn:fixtureKeyArn,packageSha256:evidence,
   issuedAt:await synchronize(),expiresAt:liquidity.expiresAt},companyBundleSigningApprovalBytes);
  const signingTrust={...trust,expectedKeyArn:fixtureKeyArn,expectedPackageSha256:evidence,expectedRelayer:draft.relayer};
  let signRequests=0;
  const dependencies={clock,claim:async(approval,trust)=>{
   const claim=await controls.claimCompanyBundleSigningRehearsal(approval,trust);
   await synchronize();
   return claim;
  },
   createFixtureKmsClient:()=>kmsFixtureClient(keys.relayer,async()=>{
    signRequests+=1;
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM orio_gas.local_company_bundle_signing_claims')).rows[0].n,1);
    await synchronize();
   })};
  const signingInput={draftBytes,expectedDraftSha256:draftSha256,approval,trust:signingTrust};
  const signed=await rehearseProtectedCompanyBundleSigning(signingInput,dependencies);
  await assert.rejects(rehearseProtectedCompanyBundleSigning(signingInput,dependencies),/already consumed/);
  assert.equal(signRequests,1);

  const scope={bucket:'orio-base-archive-q-'+runId.slice(0,12),encryptionKeyArn:fixtureKeyArn};
  const storedObjects=new Map();
  const fixtureClient=commandName=>({async send(command){
   assert.equal(command.constructor.name,commandName);
   const {input}=command;
   if(commandName==='PutObjectCommand'){
    assert.equal(input.IfNoneMatch,'*');
    assert.equal(storedObjects.has(input.Key),false);
    storedObjects.set(input.Key,{body:Buffer.from(input.Body),version:'local-v'+storedObjects.size,checksum:input.ChecksumSHA256});
   }
   const row=storedObjects.get(input.Key);
   if(commandName==='GetObjectCommand')assert.equal(input.VersionId,row.version);
   return {$metadata:{httpStatusCode:200},VersionId:row.version,ContentLength:row.body.length,
    ContentType:'application/json',ServerSideEncryption:'aws:kms',SSEKMSKeyId:scope.encryptionKeyArn,
    ChecksumType:'FULL_OBJECT',ChecksumSHA256:row.checksum,Body:Readable.from([row.body])};
  }});
  const reference=bytes=>({sha256:sha(bytes),bytes:bytes.length});
  const archiveScope={...scope,...shared,preparationDigest:draft.preparationDigest};
  const stored=await storeVersionedCompanyBaseBundleArchive({scope,trust,draftBytes,archiveBytes:signed.archiveBytes,approval:
   approved({...archiveScope,draft:reference(draftBytes),submission:reference(signed.archiveBytes),
   issuedAt:await synchronize(),expiresAt:Number(draft.validUntil)*1000},companyBundleArchiveWriteAuthorizationBytes)},
   {client:fixtureClient('PutObjectCommand'),clock});
  assert.equal(stored.status,'VERSIONED_COMPANY_BUNDLE_ARCHIVE_STORED');
  const historical=Number(draft.validUntil)*1000+120_000;
  const readback=await verifyVersionedCompanyBaseBundleSubmission({scope,trust,approval:
   approved({...archiveScope,...stored.versions,submissionVerifiedAt:stored.submissionVerifiedAt,
    issuedAt:historical,expiresAt:historical+1000},companyBundleArchiveAuthorizationBytes)},
   {clock:()=>historical,client:fixtureClient('GetObjectCommand')});
  const proof=json(readback.verifiedSubmission),completion=json(signed.completion);
  const recorded=await controls.recordCompanyBundleSubmissionRehearsal(proof,sha(proof),signed.archiveSha256,completion,sha(completion));
  assert.equal(recorded.transactionHash,signed.transactionHash);
  assert.equal(recorded.completionDigest,signed.completion.completionDigest);
  assert.equal(recorded.broadcastAuthorized,false);
  assert.equal(storedObjects.size,2);

  const views=new Interface(['function owner() view returns(address)','function ownerRevision() view returns(uint256)',
   'function ownerUsesERC1271() view returns(bool)','function pendingRecovery() view returns(address,uint48,bytes32)',
   'function entryPoint() view returns(address)','function paymaster() view returns(address)','function revision() view returns(uint64)',
   'function reservationSigner() view returns(address)','function reservationSignerUsesERC1271() view returns(bool)',
   'function executionEnabled() view returns(bool)','function usedReservations(bytes32) view returns(bool)',
   'function getNonce(address,uint192) view returns(uint256)','function balanceOf(address) view returns(uint256)']);
  const proofOptions=(reservationUsed=false)=>({clock,makeLiquidityReaders:makeReaders,walletReaders:{
   makeSimulationReader:()=>({chain:async()=>'0x2105',block:async()=>header,walletCode:async()=>'0x6000',simulate:async()=>'0x'}),
   makeStateReader:({sourceId})=>({sourceId,async request(method,params){
    if(method==='eth_chainId')return '0x2105';
    if(method==='eth_getBlockByNumber')return header;
    if(method==='eth_getCode')return [input.authorization.owner,input.authorization.treasurySigner].includes(params[0])?'0x':'0x6000';
    assert.equal(method,'eth_call');
    const decoded=views.parseTransaction({data:params[0].data});
    const readback={owner:[input.authorization.owner],ownerRevision:[BigInt(input.authorization.ownerRevision)],
     ownerUsesERC1271:[false],pendingRecovery:[ZeroAddress,0n,ZeroHash],entryPoint:[draft.entryPoint],
     paymaster:[input.operation.paymasterAndData.slice(0,42)],revision:[BigInt(input.authorization.paymasterRevision)],
     reservationSigner:[input.authorization.treasurySigner],reservationSignerUsesERC1271:[false],
     executionEnabled:[true],usedReservations:[reservationUsed],getNonce:[BigInt(input.operation.nonce)],balanceOf:[2000000000000n]};
    return views.encodeFunctionResult(decoded.name,readback[decoded.name]);
   }}),
  }});
  const handoffInput={draftBytes,expectedDraftSha256:draftSha256,archiveBytes:signed.archiveBytes,
   expectedArchiveSha256:signed.archiveSha256,verifiedSubmissionBytes:proof,completionBytes:completion,
   expectedCompletionSha256:sha(completion),recorded,walletInput:{...input,expectedWalletRuntimeHash:keccak256('0x6000'),
    first:{sourceId:'one',endpoint:'https://one.example'},second:{sourceId:'two',endpoint:'https://two.example'}}};
  await synchronize();
  const readiness=await verifyCompanyBaseBundleBroadcastReadiness(handoffInput,proofOptions());
  assert.equal(readiness.transactionHash,recorded.transactionHash);
  assert.equal(readiness.completionDigest,recorded.completionDigest);
  assert.equal(readiness.broadcastAuthorized,false);
  assert.equal(readiness.submitted,false);
  assert.doesNotMatch(JSON.stringify(readiness),/signedTransaction|unsignedType2|privateKey/);
  await assert.rejects(verifyCompanyBaseBundleBroadcastReadiness({...handoffInput,
   recorded:{...recorded,transactionHash:'0x'+'2'.repeat(64)}},{}),/committed archive/);
  await assert.rejects(verifyCompanyBaseBundleBroadcastReadiness(handoffInput,proofOptions(true)),/reservation has changed/);
  await assert.rejects(verifyCompanyBaseBundleBroadcastReadiness(handoffInput,{clock:()=>historical}),/outside its submission window/);
  const broadcastTerms={transactionId:recorded.transactionId,transactionHash:recorded.transactionHash,
   archiveSha256:recorded.archiveSha256,completionDigest:recorded.completionDigest,readinessDigest:readiness.evidenceDigest,
   packageSha256:evidence,issuedAt:readiness.observedAt,expiresAt:readiness.expiresAt};
  const broadcastApproval=approved(broadcastTerms,companyBundleBroadcastApprovalBytes);
  const broadcastTrust={...trust,expectedPackageSha256:evidence};
  await assert.rejects(controls.claimCompanyBundleBroadcastRehearsal(readiness,
   {...broadcastApproval,expiresAt:broadcastApproval.expiresAt-1},broadcastTrust),/Invalid company broadcast approval signature/);
  await assert.rejects(controls.claimCompanyBundleBroadcastRehearsal(readiness,
   approved({...broadcastTerms,expiresAt:broadcastTerms.issuedAt},companyBundleBroadcastApprovalBytes),broadcastTrust),/expired/);
  await assert.rejects(controls.claimCompanyBundleBroadcastRehearsal({...readiness,submitted:true},broadcastApproval,broadcastTrust),/Invalid company broadcast readiness/);
  await assert.rejects(controls.companyBundleBroadcastRecoveryTargetRehearsal(recorded.transactionId),/No committed company broadcast attempt/);
  const transportInput={draftBytes,expectedDraftSha256:draftSha256,archiveBytes:signed.archiveBytes,readiness,
   approval:broadcastApproval,trust:broadcastTrust};
  let exchanges=0,claimed,exchangeFailure,execution;
  const claim=async(...args)=>{
   claimed=await controls.claimCompanyBundleBroadcastRehearsal(...args);
   await synchronize();
   return claimed;
  };
  const exchange=async request=>{
   exchanges+=1;
   assert.equal(request.method,'eth_sendRawTransaction');
   assert.equal(request.id,1);
   assert.equal(request.jsonrpc,'2.0');
   assert.equal(request.params.length,1);
   const submitted=Transaction.from(request.params[0]);
   assert.equal(submitted.hash,recorded.transactionHash);
   assert.equal(submitted.serialized,JSON.parse(signed.archiveBytes).signedTransaction);
   const committed=await controls.companyBundleBroadcastRecoveryTargetRehearsal(recorded.transactionId);
   assert.equal(committed.transactionHash,submitted.hash);
   const f=vmFixture,relayer=createAddressFromString(submitted.from);
   await f.vm.stateManager.putAccount(relayer,createAccount({nonce:BigInt(submitted.nonce),balance:openingEth}));
   const execute=(vm,timestamp)=>runTx(vm,{tx:createTxFromRLP(hexToBytes(request.params[0]),{common:vm.common}),
    block:createBlock({header:{number:10n,timestamp,gasLimit:30000000n,baseFeePerGas:100000n}},{common:vm.common})});
   const expired=await execute(await f.vm.shallowCopy(),BigInt(draft.validUntil)+1n);
   assert.notEqual(expired.execResult.exceptionError,undefined);
   const includedAt=BigInt(Math.floor(await synchronize()/1000));
   const completed=await execute(f.vm,includedAt);
   f.ok(completed);
   const events=f.logs(completed,f.entry).filter(event=>event.name==='UserOperationEvent');
   assert.equal(events.length,1);
   const event=events[0];
   assert.equal(event.args.userOpHash,draft.userOperationHash);
   assert.equal(event.args.success,true);
   assert.equal(event.args.paymaster.toLowerCase(),f.paymaster.address);
   assert.equal((await f.read(f.currency,'balanceOf',[input.operation.sender]))[0],9n);
   assert.equal((await f.read(f.currency,'balanceOf',[input.quoteInput.input.recipient]))[0],1n);
   assert.equal((await f.read(f.paymaster,'usedReservations',[permit.permit.reservationId]))[0],true);
   assert.equal((await f.read(f.entry,'balanceOf',[f.paymaster.address]))[0],openingEth-event.args.actualGasCost);
   assert.equal(await f.balance(input.operation.sender),0n);
   execution={includedAt,completed,entryPointDebit:event.args.actualGasCost};
   await synchronize();
   return {jsonrpc:'2.0',id:1,result:submitted.hash};
  };
  await assert.rejects(rehearseCompanyBaseBundleBroadcast({...transportInput,archiveBytes:Buffer.from('{}')},{claim,exchange,clock}),/independently pinned archive/);
  assert.equal(exchanges,0);
  const runAttempt=()=>rehearseCompanyBaseBundleBroadcast(transportInput,{claim,clock,exchange:request=>exchange(request).catch(error=>{
   exchangeFailure=error;
   throw error;
  })});
  const attempts=await Promise.allSettled([runAttempt(),runAttempt()]);
  if(exchangeFailure)throw exchangeFailure;
  assert.equal(exchanges,1,attempts.filter(result=>result.status==='rejected').map(result=>String(result.reason)).join('\n'));
  assert.equal(attempts.filter(result=>result.status==='fulfilled').length,1);
  assert.match(String(attempts.find(result=>result.status==='rejected').reason),/reconcile the exact transaction hash/);
  const acknowledgment=attempts.find(result=>result.status==='fulfilled').value;
  assert.equal(acknowledgment.transactionHash,recorded.transactionHash);
  assert.equal(acknowledgment.submitted,false);
  assert.equal(acknowledgment.broadcastAuthorized,false);
  for(const response of [async()=>{throw Error('Disconnected');},async()=>({jsonrpc:'2.0',id:1,result:ZeroHash})]){
   let called=0;
   await assert.rejects(rehearseCompanyBaseBundleBroadcast(transportInput,{clock,claim:async()=>claimed,
    exchange:async request=>{called+=1;return response(request);}}),/outcome is uncertain/);
   assert.equal(called,1);
  }
  let skipped=true;
  await assert.rejects(rehearseCompanyBaseBundleBroadcast(transportInput,{clock,claim:async()=>({...claimed,transactionHash:ZeroHash}),
   exchange:async()=>{skipped=false;}}),/claim is unverified or expired/);
  const delayedClock=[broadcastApproval.issuedAt,broadcastApproval.expiresAt];
  await assert.rejects(rehearseCompanyBaseBundleBroadcast(transportInput,{claim:async()=>claimed,clock:()=>delayedClock.shift(),
   exchange:async()=>{skipped=false;}}),/claim is unverified or expired/);
  await assert.rejects(rehearseCompanyBaseBundleBroadcast(transportInput,{clock,claim:async()=>({...claimed,
   claimedAt:new Date(clock()+1).toISOString()}),exchange:async()=>{skipped=false;}}),/claim is unverified or expired/);
  assert.equal(skipped,true);
  await assert.rejects(controls.claimCompanyBundleBroadcastRehearsal(readiness,broadcastApproval,broadcastTrust),/already consumed/);
  await assert.rejects(pool.query('DELETE FROM orio_gas.local_company_bundle_broadcast_claims'),/append-only/);
  const target=await controls.companyBundleBroadcastRecoveryTargetRehearsal(recorded.transactionId);
  assert.equal(target.approvalDigest,claimed.approvalDigest);
  assert.equal(target.transactionHash,recorded.transactionHash);
  const tx={hash:target.transactionHash,from:target.relayer,to:target.entryPoint,type:'0x2',chainId:'0x2105',
   nonce:hex(target.relayerNonce),value:'0x0',input:Transaction.from(draft.unsignedType2).data,
   blockNumber:header.number,blockHash:header.hash};
  const provider=(sourceId,{transaction=tx,receiptStatus='0x1',finalized=true}={})=>new HttpsBaseTreasuryReader(
   {sourceId,endpoint:'https://'+sourceId+'.example'},{sender:target.relayer,transactionHash:target.transactionHash},async(_url,request)=>{
    const {method,params}=JSON.parse(request.body);
    let result;
    if(method==='eth_chainId')result='0x2105';
    if(method==='eth_getTransactionByHash'||method==='eth_getTransactionReceipt')assert.deepEqual(params,[target.transactionHash]);
    if(method==='eth_getTransactionByHash')result=transaction;
    if(method==='eth_getTransactionReceipt')result=receiptStatus===null?null:
     {status:receiptStatus,transactionHash:target.transactionHash,blockNumber:transaction.blockNumber,blockHash:transaction.blockHash};
    if(method==='eth_getBlockByNumber')result=!finalized&&params[0]==='finalized'?{...header,number:'0x9'}:header;
    assert.notEqual(result,undefined);
    return Response.json({jsonrpc:'2.0',id:1,result});
   });
  const observe=(one,two)=>observeCompanyBundleBroadcastRecovery(provider('first',one),provider('second',two),target);
  const missing={transaction:null,receiptStatus:null};
  const pending={transaction:{...tx,blockHash:null,blockNumber:null},receiptStatus:null};
  const cases=[[missing,missing,'NOT_OBSERVED'],[pending,pending,'PENDING'],[pending,missing,'INCONCLUSIVE'],
   [{},{finalized:false},'INCONCLUSIVE'],[{finalized:false},{finalized:false},'INCLUSION_UNCONFIRMED'],
   [{},{},'FINALIZED_OUTER_SUCCESS'],[{receiptStatus:'0x0'},{receiptStatus:'0x0'},'FINALIZED_OUTER_REVERT']];
  for(const [one,two,state] of cases){
   const recovered=await observe(one,two);
   assert.equal(recovered.observation.state,state);
   assert.equal(recovered.rebroadcastAuthorized,false);
   assert.equal(recovered.userOperationOutcomeVerified,false);
  }
  await assert.rejects(observe({},{receiptStatus:'0x0'}),/disagree on the finalized outcome/);
  await assert.rejects(observe({},{transaction:{...tx,nonce:'0x0'}}),/differs from the committed target/);
  await assert.rejects(observe({},{transaction:{...tx,input:tx.input.slice(0,-2)+'ff'}}),/calldata differs/);

  // Receipt logs and L2 execution come from the exact VM transaction. Base-only fees and anchors are fixtures.
  const l1Fee=17_000_000_000n;
  const logs=execution.completed.execResult.logs.map(([emitter,topics,data],index)=>({address:bytesToHex(emitter),
   topics:topics.map(bytesToHex),data:bytesToHex(data),logIndex:hex(index),blockHash:header.hash,blockNumber:header.number,
   transactionHash:target.transactionHash,removed:false}));
  const finalLog=logs.find(log=>log.address===entryPoint&&log.topics[0]===userOperationEventTopic);
  assert.ok(finalLog);
  const {totalGasSpent,amountSpent}=execution.completed;
  assert.equal(amountSpent,totalGasSpent*200_000n);
  const settlementReader=(sourceId,l1=l1Fee)=>new HttpsBaseTreasuryReader(
   {sourceId,endpoint:'https://'+sourceId+'.example'},{sender:target.relayer,transactionHash:target.transactionHash},async(_url,request)=>{
    const {method,params}=JSON.parse(request.body);
    const registered={eth_chainId:'0x2105',eth_getTransactionByHash:tx,
     eth_getBlockByNumber:{...header,timestamp:hex(execution.includedAt)},
     eth_getTransactionReceipt:{status:'0x1',transactionHash:target.transactionHash,blockHash:header.hash,blockNumber:header.number,
      type:'0x2',to:entryPoint,from:target.relayer,logs,gasUsed:hex(totalGasSpent),effectiveGasPrice:hex(amountSpent/totalGasSpent),
      l1Fee:hex(l1),operatorFee:'0x0'},eth_call:'0x'+'0'.repeat(64)};
    if(method==='eth_call')assert.deepEqual(params,[{to:'0x420000000000000000000000000000000000000f',
     data:'0x275aedd2'+totalGasSpent.toString(16).padStart(64,'0')},{blockHash:header.hash,requireCanonical:true}]);
    assert.ok(Object.hasOwn(registered,method));
    return Response.json({jsonrpc:'2.0',id:1,result:registered[method]});
   });
  const {walletActionDigest,feeBasisDigest}=quoteBaseWalletAction(input.quoteInput);
  const settlementInput={quote,operationId:draft.operationId,relayerAddress:target.relayer,
   walletActionDigest,feeBasisDigest,bundleCalldataSha256:target.calldataSha256,
   operation:{chainId:'8453',entryPointAddress:entryPoint,accountAddress:input.operation.sender,
    paymasterAddress:vmFixture.paymaster.address,userOperationHash:draft.userOperationHash,nonce:input.operation.nonce,
    transactionHash:target.transactionHash,logIndex:BigInt(finalLog.logIndex).toString()}};
  const settle=(secondL1=l1Fee,payload=draft.signedEnvelopeDigest)=>controls.rehearseCompanyBaseGasReceipt(
   settlementReader('settlement-a'),settlementReader('settlement-b',secondL1),settlementInput,evidence,payload);
  const held=(await ledger.verify()).head;
  await assert.rejects(settle(l1Fee+1n),/providers disagree on finalized outer fees/);
  await assert.rejects(settle(l1Fee,'f'.repeat(64)),/exact staged relayer transaction/);
  assert.deepEqual((await ledger.verify()).head,held);
  const [closed,replayed]=await Promise.all([settle(),settle()]);
  assert.equal(closed.status,'DISPOSABLE_COMPANY_BASE_GAS_SETTLED');
  assert.deepEqual(closed,replayed);
  assert.equal(closed.treasury.entryPointDecreaseWei,String(execution.entryPointDebit));
  assert.equal(closed.treasury.relayerNetworkExpenseWei,String(amountSpent+l1Fee));
  const settledCharge=(amountSpent+l1Fee)*3n/1_000_000_000n;
  assert.equal(closed.closure.chargeUnits,String(settledCharge));
  assert.equal(closed.closure.refundUnits,String(BigInt(quote.maximumPaymentUnits)-settledCharge));
  const accounts=gasAccounts(quote),balances=await ledger.balances();
  const balance=accountId=>BigInt(balances.find(row=>row.id===accountId).units);
  assert.equal(balance(accounts.ethHeld),0n);
  assert.equal(balance(accounts.ethAvailable),await vmFixture.read(vmFixture.entry,'balanceOf',[vmFixture.paymaster.address]).then(([units])=>units));
  assert.equal(balance(relayerAccount),(await vmFixture.balance(target.relayer))-l1Fee);
  assert.equal(balance(accounts.prepaid),10000n-settledCharge);
  for(const table of ['costs','closures','local_company_bundle_receipts'])
   assert.equal((await pool.query('SELECT count(*)::int AS n FROM orio_gas.'+table)).rows[0].n,1);
  assert.equal((await ledger.verify()).ok,true);
 }finally{
  if(pool){await pool.end();await root.query('DROP DATABASE '+name);await root.query('DROP ROLE IF EXISTS '+runtime);}
  await root.end();
 }
});
