import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { createHash,generateKeyPairSync,randomUUID,sign } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { Pool } from 'pg';
import { ControlLedger } from '../src/ledger.ts';
import { GasControls, gasAccounts } from '../src/gas-controls.ts';
import { quoteGas, reconcileGas } from '../src/gas-policy.ts';
import type { GasCost, GasQuote } from '../src/gas-policy.ts';
import { fixture as baseFeeInput,packCompanyRevertBundle,source as baseFeeSource } from './fixtures/base-final-fee.ts';
import { previewFinalizedBaseGas } from '../src/base-gas-reconciliation.ts';
import { bindCompanyBaseBundleQuote } from '../src/base-company-bundle-fees.ts';
import { companyBundleSigningApprovalBytes } from '../src/company-bundle-signing-approval.ts';
import { walletEnrollmentSigningApprovalBytes } from '../src/wallet-enrollment-signing-approval.ts';
import type { WalletEnrollmentSigningApproval } from '../src/wallet-enrollment-signing-approval.ts';
import { companyBundleCompletionDigest } from '../src/company-bundle-archive.ts';
import { chainObject } from '../src/chain-evidence.ts';
import { gasDigest } from '../src/gas-policy.ts';
import { createBaseGasCloseHandler } from '../src/base-gas-close-runtime.ts';
import { baseGasQualificationApprovalBytes,stageLocalBaseGasQualificationCommand } from '../src/base-gas-close-preparation.ts';

const rootUrl = new URL(process.env.ORIO_TEST_DATABASE_URL ?? 'about:blank');
if (!['127.0.0.1', 'localhost'].includes(rootUrl.hostname) || rootUrl.pathname !== '/orio_test')
  throw new Error('Use the isolated local PostgreSQL test harness');
const evidence = 'a'.repeat(64);
function quote(transactionId = 'purchase', kind: 'STABLECOIN' | 'ORIO' = 'STABLECOIN'): GasQuote {
  const time = Date.now();
  return quoteGas({ transactionId, ownerRef: 'owner', chainId: '84532', action: 'PURCHASE', actionDigest: evidence,
    paymentAsset: kind === 'ORIO' ? 'ORIO_TEST' : 'USDC_TEST', paymentKind: kind, paymentMethod: 'PREPAID',
    rate: { unitsNumerator: '3', weiDenominator: '7', evidenceDigest: evidence },
    estimatedAt: new Date(time - 1000).toISOString(), expiresAt: new Date(time + 60_000).toISOString(),
    operations: [{ operationId: 'call', callDigest: evidence, executionGasLimit: '100', maxFeePerGasWei: '2',
      l1DataFeeCapWei: '30', otherNetworkFeeCapWei: '10' }] }, new Date(time).toISOString());
}
function authorization(q: GasQuote) {
  return { ownerRef: q.ownerRef, quoteDigest: q.digest, actionDigest: q.actionDigest,
    maximumPaymentUnits: q.maximumPaymentUnits, authorizationDigest: evidence };
}
function cost(executionRef = 'eip155:84532:userop:one'): GasCost {
  return { operationId: 'call', executionRef, evidenceDigest: evidence, outcome: 'SUCCESS',
    executionWei: '100', l1DataWei: '20', otherNetworkWei: '5' };
}
async function fixture(run: (pool: Pool, ledger: ControlLedger, controls: GasControls) => Promise<void>, installBindings = true, boundBase = false) {
  const root = new Pool({ connectionString: rootUrl.href });
  const fixtureName = 'orio_test_gas_' + randomUUID().replaceAll('-', ''), runtime = fixtureName + '_rt';
  const name = boundBase ? 'orio_base_gas_qualification' : fixtureName;
  const url = new URL(rootUrl); url.pathname = '/' + name;
  let pool: Pool | undefined, created = false;
  try {
    await root.query('CREATE DATABASE ' + name); created = true;
    pool = new Pool({ connectionString: url.href });
    for (const migration of ['001_ledger.sql', '008_gas_controls.sql', ...(installBindings ? ['009_gas_execution_bindings.sql','018_protected_gas_signing.sql'] : [])])
      await pool.query((await readFile(new URL('../migrations/' + migration, import.meta.url), 'utf8')).replaceAll('orio_ledger_runtime', runtime));
    await run(pool, new ControlLedger(pool), new GasControls(pool));
  } finally {
    if (pool) await pool.end();
    if (created) {
      await root.query('DROP DATABASE ' + name);
      if(boundBase)await root.query('DROP ROLE IF EXISTS orio_base_gas_closer');
      await root.query('DROP ROLE IF EXISTS ' + runtime);
    }
    await root.end();
  }
}
async function fund(ledger: ControlLedger, q: GasQuote, userUnits = '1000', treasuryWei = '1000') {
  const accounts = gasAccounts(q);
  for (const account of [
    { id: accounts.prepaid, asset: q.paymentAsset, normalSide: 'credit' as const, allowNegative: false },
    { id: 'gas_cash_test', asset: q.paymentAsset, normalSide: 'debit' as const, allowNegative: false },
    { id: accounts.ethAvailable, asset: 'native:'+q.chainId+':ETH', normalSide: 'debit' as const, allowNegative: false },
    { id: 'gas_company_capital_test', asset: 'native:'+q.chainId+':ETH', normalSide: 'credit' as const, allowNegative: false },
  ]) await ledger.createAccount(account);
  await ledger.post({ idempotencyKey: 'fund', externalRef: 'synthetic-gas-funding', description: 'Synthetic separate gas funding only', postings: [
    { accountId: accounts.prepaid, side: 'credit', units: userUnits }, { accountId: 'gas_cash_test', side: 'debit', units: userUnits },
    { accountId: accounts.ethAvailable, side: 'debit', units: treasuryWei }, { accountId: 'gas_company_capital_test', side: 'credit', units: treasuryWei },
  ] });
}
async function balance(ledger: ControlLedger, id: string) { return (await ledger.balances()).find(item => item.id === id)?.units ?? '0'; }
async function prepareAndRecord(controls: GasControls, q: GasQuote, receipt = cost()) {
  await controls.prepare(q.transactionId, 'call', receipt.executionRef, evidence);
  return controls.recordCost(q.transactionId, receipt);
}

test('gas reservation, actual ETH expense and refund commit once without monetary reserve or conversion postings', async () => fixture(async (_pool, ledger, controls) => {
  const q = quote(), accounts = gasAccounts(q); await fund(ledger, q);
  const reserved = await Promise.all([controls.reserve(q, authorization(q)), controls.reserve(q, authorization(q))]);
  assert.equal(reserved[0], reserved[1]);
  assert.equal(await balance(ledger, accounts.prepaid), '897'); assert.equal(await balance(ledger, accounts.ethAvailable), '760');
  await prepareAndRecord(controls, q);
  const [first, second] = await Promise.all([controls.settle(q.transactionId, evidence), controls.settle(q.transactionId, evidence)]);
  assert.deepEqual(first, second); assert.equal(first.chargeUnits, '53'); assert.equal(first.refundUnits, '50');
  assert.equal(await balance(ledger, accounts.prepaid), '947'); assert.equal(await balance(ledger, accounts.held), '0');
  assert.equal(await balance(ledger, accounts.ethAvailable), '875'); assert.equal(await balance(ledger, accounts.ethHeld), '0');
  assert.equal(await balance(ledger, accounts.expense), '125'); assert.equal(await balance(ledger, accounts.reimbursement), '53');
  assert.equal((await ledger.balances()).some(item => /^(reserve|customer|company_fee|holder)/.test(item.id)), false);
  assert.deepEqual((await ledger.verify()).issues, []);
}));

test('Base wallet handoff binds one verified envelope to the committed hold and exact signing preparation',async()=>fixture(async(pool,ledger,controls)=>{
 await pool.query(await readFile(new URL('../pending-migrations/030_base_wallet_admission_local.sql',import.meta.url),'utf8'));
 const input=baseFeeInput('SEPARATE','300',Date.now()-1000),q=input.quote;
 const reservationId='0x'+'9'.repeat(64),permitDigest='0x'+'d'.repeat(64);
 const prepared='eip155:8453:reservation:'+reservationId.slice(2);
 const facts={chainId:'8453',transactionId:q.transactionId,operationId:input.operationId,
  sender:q.ownerRef,quoteDigest:q.digest,authorizationDigest:evidence,callDigest:q.operations[0]!.callDigest,
  permitDigest,reservationId,simulationDigest:'1'.repeat(64),signedEnvelopeDigest:'b'.repeat(64),
  userOperationHash:input.operation.userOperationHash,blockHash:'0x'+'c'.repeat(64),blockNumber:'1',
  blockTimestamp:String(Math.floor(Date.now()/1000)),requiredPrefundWei:'300',depositWei:'300'};
 const bytes=(value=facts)=>Buffer.from(JSON.stringify({...value,digest:gasDigest(value),
  status:'BASE_SIGNED_WALLET_STATE_PREREQUISITES_MET',entryPointValidationVerified:false,
  bundlerAdmissionVerified:false,submitted:false}));
 const bind=(value=facts)=>{const data=bytes(value);return controls.bindBaseWalletExecutionRehearsal(data,createHash('sha256').update(data).digest('hex'));};
 await fund(ledger,q,'10000','10000');
 await controls.reserve(q,authorization(q));
 await controls.prepare(q.transactionId,input.operationId,prepared,q.operations[0]!.callDigest);
 await assert.rejects(bind(),/persisted signing preparation/);
 await controls.prepareProtectedSignature(q.transactionId,input.operationId,prepared,permitDigest);
 await assert.rejects(bind({...facts,authorizationDigest:'e'.repeat(64)}),/committed gas reservation/);
 await assert.rejects(bind({...facts,permitDigest:'0x'+'f'.repeat(64)}),/persisted signing preparation/);
 await assert.rejects(bind({...facts,blockTimestamp:'1'}),/stale/);
 const captured=(await ledger.verify()).head;
 const result=await Promise.all([bind(),bind(),bind()]);
 assert.deepEqual(result[0],result[1]);assert.deepEqual(result[0],result[2]);
 assert.equal(result[0]!.executionRef,'eip155:8453:userop:'+facts.userOperationHash.slice(2));
 assert.equal(result[0]!.broadcastAuthorized,false);
 await assert.rejects(bind({...facts,signedEnvelopeDigest:'e'.repeat(64)}),/Conflicting/);
 await assert.rejects(bind({...facts,blockHash:'0x'+'1'.repeat(64)}),/Conflicting/);
 await assert.rejects(controls.bindBaseWalletExecutionRehearsal(bytes(),'0'.repeat(64)),/Untrusted/);
 await assert.rejects(pool.query('TRUNCATE orio_gas.local_base_wallet_admissions'),/append-only/i);
 for(const rel of ['local_base_wallet_admissions','execution_bindings'])
  assert.equal((await pool.query('SELECT count(*)::text AS n FROM orio_gas.'+rel)).rows[0].n,'1');
 assert.deepEqual((await ledger.verify()).head,captured);
}));

test('dedicated finalized Base evidence books expense and credits the refund atomically and only once',async()=>fixture(async(pool,ledger,controls)=>{
 const input=baseFeeInput('SEPARATE','300',Date.now()-1000),q=input.quote,a=gasAccounts(q);
 const timestamp=Math.floor(Date.parse(q.estimatedAt)/1000)+10;
 const first=baseFeeSource('first',{time:timestamp}),second=baseFeeSource('second',{time:timestamp});
 const prepared='eip155:8453:reservation:'+'9'.repeat(64);
 const execution='eip155:8453:userop:'+input.operation.userOperationHash.slice(2);
 const signed='b'.repeat(64),policy='c'.repeat(64);
 await fund(ledger,q,'10000','10000');
 await controls.reserve(q,authorization(q));
 await controls.prepare(q.transactionId,input.operationId,prepared,q.operations[0]!.callDigest);
 await controls.bindExecution(q.transactionId,input.operationId,prepared,execution,signed);
 await assert.rejects(controls.rehearseBaseGasReceipt(first,second,input,policy,signed),/persisted signing/);
 await controls.prepareProtectedSignature(q.transactionId,input.operationId,prepared,'0x'+'d'.repeat(64));
 await assert.rejects(controls.rehearseBaseGasReceipt(first,second,input,policy,'e'.repeat(64)),/persisted signing/);
 await assert.rejects(controls.recordCost(q.transactionId,{...cost(execution),operationId:input.operationId}),/dedicated/);
 await assert.rejects(controls.settle(q.transactionId,policy),/dedicated/);
 const held=await ledger.verify();
 await pool.query(`CREATE FUNCTION public.reject_rehearsal_close() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN RAISE EXCEPTION 'tested closure failure'; END $$;
  CREATE TRIGGER reject_rehearsal_close BEFORE INSERT ON orio_gas.closures FOR EACH ROW EXECUTE FUNCTION public.reject_rehearsal_close()`);
 await assert.rejects(controls.rehearseBaseGasReceipt(first,second,input,policy,signed),/tested closure failure/);
 for(const relation of ['costs','closures'])assert.equal((await pool.query('SELECT count(*)::text AS n FROM orio_gas.'+relation)).rows[0].n,'0');
 assert.deepEqual((await ledger.verify()).head,held.head);
 await pool.query('DROP TRIGGER reject_rehearsal_close ON orio_gas.closures');
 const calls=await Promise.all([controls.rehearseBaseGasReceipt(first,second,input,policy,signed),
  controls.rehearseBaseGasReceipt(first,second,input,policy,signed)]);
 assert.deepEqual(calls[0],calls[1]);
 assert.equal(calls[0]!.financialExecutionEnabled,false);
 assert.equal(calls[0]!.closure.chargeUnits,'820');
 assert.equal(calls[0]!.closure.refundUnits,'1520');
 for(const relation of ['costs','closures'])assert.equal((await pool.query('SELECT count(*)::text AS n FROM orio_gas.'+relation)).rows[0].n,'1');
 assert.equal(await balance(ledger,a.prepaid),'9180');
 assert.equal(await balance(ledger,a.reimbursement),'820');
 assert.equal(await balance(ledger,a.ethHeld),'0');
 assert.equal(await balance(ledger,a.ethAvailable),'9180');
 const final=await ledger.verify();assert.equal(final.ok,true);assert.equal(final.head.sequence,'4');
 await assert.rejects(controls.rehearseBaseGasReceipt(first,second,input,'f'.repeat(64),signed),/closure conflict/);
 assert.deepEqual((await ledger.verify()).head,final.head);
}));

test('wallet enrollment binds one exact prepaid reservation and rejects reused native relayer nonces',async()=>fixture(async(pool,ledger,controls)=>{
 for(const migration of ['028_base_recovery_relay_local_receipts.sql','029_base_recovery_relay_local_prepare.sql',
  '032_base_company_bundle_local_close.sql','033_base_company_bundle_local_submission.sql','038_base_wallet_enrollment_local_submission.sql'])
  await pool.query(await readFile(new URL('../pending-migrations/'+migration,import.meta.url),'utf8'));
 const ownerRef='0x'+'1'.repeat(40),relayer='0x'+'2'.repeat(40),account='0x'+'3'.repeat(40);
 const enrollmentQuote=(target:string,expiresAt?:string)=>{
  const base=quote();
  return quoteGas({...base,transactionId:'base-wallet-enrollment:'+target,ownerRef,chainId:'8453',action:'OTHER',
   paymentAsset:'erc20:8453:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
   expiresAt:expiresAt??base.expiresAt,
   operations:[{...base.operations[0]!,operationId:'create-base-wallet'}]},base.estimatedAt);
 };
 const draft=async(q:GasQuote,target:string,nonce='42',time=Math.floor(Date.now()/1000))=>{
  const held=await controls.signingReservation(q.transactionId);
  const body={intent:{chainId:'8453',transactionId:q.transactionId,owner:ownerRef,account:target,relayer,actionDigest:q.actionDigest,
   validUntil:String(Math.floor(Date.parse(q.expiresAt)/1000)),transaction:{value:'0',callDigest:q.operations[0]!.callDigest}},
   quoteDigest:q.digest,authorizationDigest:evidence,reserveReceipt:held.reserveReceipt,
   checkpoint:{blockNumber:'42000000',blockHash:'0x'+'8'.repeat(64),timestamp:String(time)},
   relayerNonce:nonce,unsignedType2:'0x0201',signingDigest:'0x'+createHash('sha256').update(nonce).digest('hex'),
   maximumNetworkWei:q.maximumNetworkWei};
  const preparationDigest=gasDigest(['ORIO-BASE-WALLET-ENROLLMENT-DRAFT/v1',body]);
  const bytes=Buffer.from(JSON.stringify({status:'UNSIGNED_BASE_WALLET_ENROLLMENT_RELAY_DRAFT',...body,preparationDigest,
   nonceLocked:false,persistedForSigning:false,signed:false,submitted:false,financialExecutionEnabled:false}));
  const draftSha256=createHash('sha256').update(bytes).digest('hex');
  return {args:[bytes,draftSha256] as const,draftSha256,preparationDigest,signingDigest:body.signingDigest};
 };
 const authority=generateKeyPairSync('ed25519'),publicKeyPem=Buffer.from(authority.publicKey.export({format:'pem',type:'spki'}));
 const keyArn='arn:aws:kms:us-east-1:720232346199:key/00000000-0000-4000-8000-000000000001';
 const packageSha256='c'.repeat(64);
 const trust={publicKeyPem,expectedPublicKeySha256:createHash('sha256').update(publicKeyPem).digest('hex'),
  expectedPackageSha256:packageSha256,expectedKeyArn:keyArn,expectedRelayer:relayer};
 const approve=(q:GasQuote,d:Awaited<ReturnType<typeof draft>>,overrides:Partial<Omit<WalletEnrollmentSigningApproval,'signature'>>={})=>{
  const issuedAt=Date.now()-2;
  const body={transactionId:q.transactionId,quoteDigest:q.digest,draftSha256:d.draftSha256,signingDigest:d.signingDigest,
   relayer,keyArn,packageSha256,issuedAt,expiresAt:issuedAt+12_000,...overrides};
  return {...body,signature:sign(null,walletEnrollmentSigningApprovalBytes(body),authority.privateKey).toString('base64')};
 };
 const fixtureArchive=(q:GasQuote)=>Buffer.from('synthetic archive '+q.transactionId);
 const archiveDigest=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
 const report=(q:GasQuote,target:string,staged:Pick<Awaited<ReturnType<typeof draft>>,'draftSha256'|'preparationDigest'|'signingDigest'>,
  overrides:Record<string,string>={},completionOptions:Partial<{archiveBytes:Buffer;approvalDigest:string;completedAt:string}>={})=>{
  const completion={archiveBytes:fixtureArchive(q),approvalDigest:evidence,completedAt:new Date().toISOString(),...completionOptions};
  const proof={chainId:'8453',transactionId:q.transactionId,ownerRef,account:target,relayer,relayNonce:'42',
   transactionHash:'0x'+'4'.repeat(64),callDigest:q.operations[0]!.callDigest,quoteDigest:q.digest,authorizationDigest:evidence,
   submissionArchiveSha256:archiveDigest(completion.archiveBytes),validUntil:String(Math.floor(Date.parse(q.expiresAt)/1000)),
   draftSha256:staged.draftSha256,preparationDigest:staged.preparationDigest,signingDigest:staged.signingDigest,...overrides};
  const bytes=Buffer.from(JSON.stringify({status:'VERIFIED_BASE_NATIVE_WALLET_ENROLLMENT_SUBMISSION',...proof,
   bindingDigest:gasDigest(['ORIO-BASE-WALLET-ENROLLMENT-SUBMISSION/v1',proof]),recorded:false,broadcastAuthorized:false,
   submitted:false,financialExecutionEnabled:false}));
  return [bytes,createHash('sha256').update(bytes).digest('hex'),completion] as const;
 };
 const q=enrollmentQuote(account);
 const archive=archiveDigest(fixtureArchive(q)),transactionHash='0x'+'4'.repeat(64),policy='d'.repeat(64);
 const finalReport=(l1='20')=>{
  const receipt={outerExecutionWei:'100',outerGasUsed:'50',outerEffectiveGasPriceWei:'2',outerL1Wei:l1,outerOperatorWei:'5',
   blockTimestamp:String(Math.ceil(Date.parse(q.estimatedAt)/1000)),blockHash:'0x'+'e'.repeat(64),blockNumber:'12',logIndex:'0',
   walletRuntimeSha256:'f'.repeat(64)};
  const observedCost:GasCost={operationId:'create-base-wallet',executionRef:'eip155:8453:tx:'+transactionHash,outcome:'SUCCESS',
   executionWei:receipt.outerExecutionWei,l1DataWei:l1,otherNetworkWei:receipt.outerOperatorWei,
   evidenceDigest:gasDigest(['ORIO-BASE-WALLET-ENROLLMENT-RECEIPT/v1',archive,evidence,transactionHash,receipt])};
  const bytes=Buffer.from(JSON.stringify({status:'FINALIZED_BASE_WALLET_ENROLLMENT_OBSERVED',chainId:'8453',transactionId:q.transactionId,
   ownerRef,account,transactionHash,quoteDigest:q.digest,authorizationDigest:evidence,submissionArchiveSha256:archive,receipt,
   cost:observedCost,projection:reconcileGas(q,[observedCost]),chargeAuthorized:false,ledgerPosted:false,financialExecutionEnabled:false}));
  return [bytes,createHash('sha256').update(bytes).digest('hex'),archive,policy] as const;
 };
 await fund(ledger,q);
 await controls.reserve(q,authorization(q));
 await assert.rejects(controls.rehearseBaseWalletEnrollmentReceipt(...finalReport()),/exact bound native submission/);
 await assert.rejects(controls.prepare(q.transactionId,'create-base-wallet','eip155:8453:tx:unverified',evidence),/dedicated native submission/);
 const unsigned=await draft(q,account);
 await assert.rejects(controls.bindBaseWalletEnrollmentRehearsal(...report(q,account,unsigned)),/exact staged signing draft/);
 await assert.rejects(controls.bindBaseWalletEnrollmentRehearsal(...report(q,account,unsigned,{authorizationDigest:'c'.repeat(64)})),/exact committed gas hold/);
 const stale=await draft(q,account,'42',Math.floor(Date.now()/1000)-61);
 await assert.rejects(controls.stageBaseWalletEnrollmentRehearsal(...stale.args),/stale or expired/);
 const stages=await Promise.all(Array.from({length:2},()=>controls.stageBaseWalletEnrollmentRehearsal(...unsigned.args)));
 assert.deepEqual(stages[0],stages[1]);
 assert.equal(stages[0]!.signingAuthorized,false);
 const conflictingDraft=await draft(q,account,'44');
 await assert.rejects(controls.stageBaseWalletEnrollmentRehearsal(...conflictingDraft.args),/Conflicting immutable/);
 await assert.rejects(controls.cancelUnsubmitted(q.transactionId),/Prepared wallet enrollment requires reconciliation/);
 await assert.rejects(controls.bindBaseWalletEnrollmentRehearsal(...report(q,account,unsigned,{signingDigest:'0x'+'b'.repeat(64)})),/exact staged signing draft/);
 await assert.rejects(controls.bindBaseWalletEnrollmentRehearsal(...report(q,account,unsigned)),/consumed signing claim/);
 await assert.rejects(controls.claimWalletEnrollmentSigningRehearsal(approve(q,unsigned,{draftSha256:'d'.repeat(64)}),trust),/exact open draft/);
 const approved=approve(q,unsigned);
 const wrongDomain=sign(null,Buffer.from('another domain'),authority.privateKey).toString('base64');
 await assert.rejects(controls.claimWalletEnrollmentSigningRehearsal({...approved,signature:wrongDomain},trust),/approval signature/);
 const attempts=await Promise.allSettled(Array.from({length:2},()=>controls.claimWalletEnrollmentSigningRehearsal(approved,trust)));
 assert.equal(attempts.filter(result=>result.status==='fulfilled').length,1);
 assert.match(String(attempts.find(result=>result.status==='rejected')?.reason),/already consumed or expired/);
 const successful=attempts.find(result=>result.status==='fulfilled')!.value;
 const completion={approvalDigest:successful.approvalDigest,completedAt:successful.claimedAt};
 await assert.rejects(controls.readWalletEnrollmentArchiveRehearsal(q.transactionId),/archive was not retained/);
 await assert.rejects(controls.bindBaseWalletEnrollmentRehearsal(...report(q,account,unsigned)),/exact consumed signing claim/);
 const held=await ledger.verify();
 const submission=report(q,account,unsigned,{},completion);
 const [first,second]=await Promise.all(Array.from({length:2},()=>controls.bindBaseWalletEnrollmentRehearsal(...submission)));
 assert.ok(first);
 assert.deepEqual(first,second);
 assert.equal(first.broadcastAuthorized,false);
 const recovered=await controls.readWalletEnrollmentArchiveRehearsal(q.transactionId);
 assert.deepEqual(recovered.archiveBytes,fixtureArchive(q));
 assert.equal(recovered.expectedArchiveDigest,archive);
 assert.equal(recovered.executionRef,first.executionRef);
 assert.equal(recovered.broadcastAuthorized,false);
 await assert.rejects(controls.bindBaseWalletEnrollmentRehearsal(...report(q,account,unsigned,{},
  {...completion,archiveBytes:Buffer.from('another archive')})),/Conflicting immutable/);
 await assert.rejects(controls.cancelUnsubmitted(q.transactionId),/requires reconciliation/);
 assert.deepEqual((await ledger.verify()).head,held.head);
 await assert.rejects(controls.rehearseBaseWalletEnrollmentReceipt(...finalReport('31')),/not collectible/);
 await pool.query(`CREATE FUNCTION public.reject_enrollment_close() RETURNS trigger LANGUAGE plpgsql AS $$
   BEGIN RAISE EXCEPTION 'tested enrollment closure failure'; END $$;
   CREATE TRIGGER reject_enrollment_close BEFORE INSERT ON orio_gas.closures
     FOR EACH ROW EXECUTE FUNCTION public.reject_enrollment_close()`);
 await assert.rejects(controls.rehearseBaseWalletEnrollmentReceipt(...finalReport()),/tested enrollment closure failure/);
 assert.deepEqual((await ledger.verify()).head,held.head);
 assert.equal((await pool.query('SELECT count(*)::text AS n FROM orio_gas.local_wallet_enrollment_receipts')).rows[0].n,'0');
 await pool.query('DROP TRIGGER reject_enrollment_close ON orio_gas.closures');
 const closed=await Promise.all(Array.from({length:2},()=>controls.rehearseBaseWalletEnrollmentReceipt(...finalReport())));
 assert.deepEqual(closed[0],closed[1]);
 assert.equal(closed[0]!.closure.chargeUnits,'53');
 assert.equal(closed[0]!.closure.refundUnits,'50');
 assert.equal(await balance(ledger,gasAccounts(q).prepaid),'947');
 assert.equal(await balance(ledger,gasAccounts(q).ethAvailable),'875');
 assert.equal(await balance(ledger,gasAccounts(q).expense),'125');
 assert.equal((await pool.query('SELECT count(*)::text AS n FROM orio_gas.local_wallet_enrollment_receipts')).rows[0].n,'1');
 await assert.rejects(controls.rehearseBaseWalletEnrollmentReceipt(...finalReport('21')),/Conflicting retained/);
 const other='0x'+'5'.repeat(40),q2=enrollmentQuote(other);
 await controls.reserve(q2,authorization(q2));
 const duplicateNonce=await draft(q2,other);
 await assert.rejects(controls.stageBaseWalletEnrollmentRehearsal(...duplicateNonce.args),/local_base_relayer_nonce_claims_pkey/);
 const stored=(await pool.query('SELECT execution_ref FROM orio_gas.submissions')).rows;
 assert.deepEqual(stored,[{execution_ref:first.executionRef}]);
 assert.equal((await pool.query('SELECT purpose FROM orio_gas.local_base_relayer_nonce_claims')).rows[0].purpose,'WALLET_ENROLLMENT');
 const failedHash='0x'+'5'.repeat(64),failedArchive=archiveDigest(fixtureArchive(q2));
 const failedDraft=await draft(q2,other,'43');
 await controls.stageBaseWalletEnrollmentRehearsal(...failedDraft.args);
 const failedClaim=await controls.claimWalletEnrollmentSigningRehearsal(approve(q2,failedDraft),trust);
 const failedSubmission=await controls.bindBaseWalletEnrollmentRehearsal(...report(q2,other,failedDraft,{transactionHash:failedHash,
  relayNonce:'43'},{approvalDigest:failedClaim.approvalDigest,completedAt:failedClaim.claimedAt}));
 const failedReport=(derive=(report:Record<string,unknown>)=>report)=>{
  const receipt={outerExecutionWei:'100',outerGasUsed:'50',outerEffectiveGasPriceWei:'2',outerL1Wei:'250',outerOperatorWei:'5',
   blockTimestamp:String(Math.ceil(Date.parse(q2.expiresAt)/1000)),blockHash:'0x'+'e'.repeat(64),blockNumber:'12',
   outsideQuoteDeadline:true,outsideQuotedFees:true};
  const failedCost:GasCost={operationId:'create-base-wallet',executionRef:failedSubmission.executionRef,outcome:'REVERT',
   executionWei:'100',l1DataWei:'250',otherNetworkWei:'5',
   evidenceDigest:gasDigest(['ORIO-BASE-WALLET-ENROLLMENT-FAILURE/v1',failedArchive,evidence,failedHash,receipt])};
  const bytes=Buffer.from(JSON.stringify(derive({status:'FINALIZED_BASE_WALLET_ENROLLMENT_FAILURE_OBSERVED',chainId:'8453',transactionId:q2.transactionId,
   ownerRef,account:other,transactionHash:failedHash,quoteDigest:q2.digest,authorizationDigest:evidence,submissionArchiveSha256:failedArchive,
   receipt,cost:failedCost,projection:{customerCharged:false,chargeUnits:'0',refundUnits:q2.maximumPaymentUnits},
   chargeAuthorized:false,ledgerPosted:false,financialExecutionEnabled:false})));
  return [bytes,createHash('sha256').update(bytes).digest('hex'),failedArchive,policy] as const;
 };
 await assert.rejects(controls.rehearseBaseWalletEnrollmentReceipt(...failedReport(report=>({...report,
  projection:{customerCharged:true,chargeUnits:'1',refundUnits:'102'}}))),/not collectible/);
 const failedClosures=await Promise.all(Array.from({length:2},()=>controls.rehearseBaseWalletEnrollmentReceipt(...failedReport())));
 assert.deepEqual(failedClosures[0],failedClosures[1]);
 assert.deepEqual(failedClosures[0]!.closure,{status:'COMPANY_PAID_WALLET_ENROLLMENT_REVERT',actualNetworkWei:'355',chargeUnits:'0',
  refundUnits:q2.maximumPaymentUnits,customerCharged:false});
 assert.equal(await balance(ledger,gasAccounts(q2).prepaid),'947');
 assert.equal(await balance(ledger,gasAccounts(q2).ethAvailable),'520');
 assert.equal(await balance(ledger,gasAccounts(q2).expense),'480');
 assert.equal((await pool.query('SELECT count(*)::text AS n FROM orio_gas.local_wallet_enrollment_receipts')).rows[0].n,'2');

 const deadline=(Math.floor(Date.now()/1000)+4)*1000;
 const unsignedTarget='0x'+'6'.repeat(40),claimedTarget='0x'+'7'.repeat(40);
 const unsignedQuote=enrollmentQuote(unsignedTarget,new Date(deadline).toISOString());
 const claimedQuote=enrollmentQuote(claimedTarget,new Date(deadline).toISOString());
 await controls.reserve(unsignedQuote,authorization(unsignedQuote));
 await controls.reserve(claimedQuote,authorization(claimedQuote));
 const abandoned=await draft(unsignedQuote,unsignedTarget,'44'),uncertain=await draft(claimedQuote,claimedTarget,'45');
 await controls.stageBaseWalletEnrollmentRehearsal(...abandoned.args);
 await controls.stageBaseWalletEnrollmentRehearsal(...uncertain.args);
 const uncertainClaim=await controls.claimWalletEnrollmentSigningRehearsal(approve(claimedQuote,uncertain,{expiresAt:deadline-100}),trust);
 await assert.rejects(controls.expireUnsignedWalletEnrollmentRehearsal(unsignedQuote.transactionId),/has not expired/);
 await assert.rejects(pool.query('DELETE FROM orio_gas.local_base_relayer_nonce_claims WHERE transaction_id=$1',
  [unsignedQuote.transactionId]),/immutable without an expired unsigned enrollment refund/);
 await setTimeout(Math.max(0,deadline-Date.now()+25));
 await assert.rejects(controls.expireUnsignedWalletEnrollmentRehearsal(claimedQuote.transactionId),/may have been signed/);
 await assert.rejects(controls.readWalletEnrollmentArchiveRehearsal(claimedQuote.transactionId),/archive was not retained/);
 const lateBinding=await controls.bindBaseWalletEnrollmentRehearsal(...report(claimedQuote,claimedTarget,uncertain,
  {relayNonce:'45',transactionHash:'0x'+'7'.repeat(64)},
  {approvalDigest:uncertainClaim.approvalDigest,completedAt:uncertainClaim.claimedAt}));
 assert.equal((await controls.readWalletEnrollmentArchiveRehearsal(claimedQuote.transactionId)).executionRef,lateBinding.executionRef);
 assert.equal(lateBinding.broadcastAuthorized,false);
 const beforeExpiry=(await ledger.verify()).head;
 await pool.query(`CREATE FUNCTION public.reject_enrollment_nonce_release() RETURNS trigger LANGUAGE plpgsql AS $$
   BEGIN RAISE EXCEPTION 'tested nonce release failure'; END $$;
   CREATE TRIGGER reject_test_nonce_release BEFORE DELETE ON orio_gas.local_base_relayer_nonce_claims
     FOR EACH ROW EXECUTE FUNCTION public.reject_enrollment_nonce_release()`);
 await assert.rejects(controls.expireUnsignedWalletEnrollmentRehearsal(unsignedQuote.transactionId),/tested nonce release failure/);
 assert.deepEqual((await ledger.verify()).head,beforeExpiry);
 assert.equal(await balance(ledger,gasAccounts(unsignedQuote).held),unsignedQuote.maximumPaymentUnits);
 assert.equal(await balance(ledger,gasAccounts(unsignedQuote).ethHeld),unsignedQuote.maximumNetworkWei);
 await pool.query('DROP TRIGGER reject_test_nonce_release ON orio_gas.local_base_relayer_nonce_claims');
 const releases=await Promise.all(Array.from({length:2},()=>controls.expireUnsignedWalletEnrollmentRehearsal(unsignedQuote.transactionId)));
 assert.deepEqual(releases[0],releases[1]);
 assert.equal(releases[0]!.status,'EXPIRED_UNSIGNED_WALLET_ENROLLMENT');
 assert.equal(await balance(ledger,gasAccounts(unsignedQuote).held),'0');
 assert.equal(await balance(ledger,gasAccounts(unsignedQuote).ethHeld),'0');
 assert.equal(await balance(ledger,gasAccounts(claimedQuote).held),claimedQuote.maximumPaymentUnits);
 assert.equal(await balance(ledger,gasAccounts(claimedQuote).ethHeld),claimedQuote.maximumNetworkWei);
 assert.equal((await pool.query('SELECT draft_sha256 FROM orio_gas.local_wallet_enrollment_drafts WHERE transaction_id=$1',
  [unsignedQuote.transactionId])).rows[0].draft_sha256,abandoned.draftSha256);
 const retryTarget='0x'+'8'.repeat(40),retry=enrollmentQuote(retryTarget);
 await controls.reserve(retry,authorization(retry));
 const retryDraft=await draft(retry,retryTarget,'44');
 await controls.stageBaseWalletEnrollmentRehearsal(...retryDraft.args);
 const nonce=(await pool.query('SELECT transaction_id FROM orio_gas.local_base_relayer_nonce_claims WHERE relayer=$1 AND nonce=44',[relayer])).rows[0];
 assert.equal(nonce.transaction_id,retry.transactionId);
 assert.deepEqual(await controls.expireUnsignedWalletEnrollmentRehearsal(unsignedQuote.transactionId),releases[0]);
}));

for(const scenario of ['success','user-revert','outer-revert'] as const){
const isOuter=scenario==='outer-revert',companyPaysRevert=scenario!=='success';
test({
 success:'company bundle settles one verified network expense, refunds change and separates relayer ETH under concurrent replay',
 'user-revert':'finalized company-paid revert releases the full prepayment and posts over-cap expense once',
 'outer-revert':'late reverted company transaction refunds once using the pinned post-expiry nonce and charges relayer ETH only',
}[scenario],async()=>fixture(async(pool,ledger,controls)=>{
 for(const migration of ['028_base_recovery_relay_local_receipts.sql','029_base_recovery_relay_local_prepare.sql',
  '032_base_company_bundle_local_close.sql','033_base_company_bundle_local_submission.sql','034_base_company_bundle_local_liquidity.sql',
  '035_base_company_bundle_local_signing_claim.sql','036_base_company_bundle_local_signing_completion.sql'])
  await pool.query(await readFile(new URL('../pending-migrations/'+migration,import.meta.url),'utf8'));
 const input=baseFeeInput('SEPARATE','300',Date.now()-1000);
 const q=quoteGas({...input.quote,actionDigest:bindCompanyBaseBundleQuote(
  input.walletActionDigest,input.feeBasisDigest,input.relayerAddress)},input.quote.estimatedAt);
 const account=gasAccounts(q),operation=input.operation,relayer='gas_base_relayer_eth_'+input.relayerAddress;
 const word=(n:bigint)=>n.toString(16).padStart(64,'0');
 const calldata=packCompanyRevertBundle({...input,quote:q});
 const bundleCalldataSha256=createHash('sha256').update(Buffer.from(calldata.slice(2),'hex')).digest('hex');
 const context={...input,quote:q,bundleCalldataSha256};
 const prepared='eip155:8453:reservation:'+'9'.repeat(64),execution='eip155:8453:userop:'+operation.userOperationHash.slice(2);
 const signed='b'.repeat(64),policy='c'.repeat(64),timestamp=Math.floor(Date.parse(q.estimatedAt)/1000)+10;
 const expiry=Math.floor(Date.parse(q.expiresAt)/1000),checkpointHash='0x'+'e'.repeat(64);
 const outerPolicy={mode:'COMPANY_PAYS_OUTER_REVERT' as const,nonceCheckpoint:{blockNumber:'11',blockHash:checkpointHash},
  expectedPaymasterRuntimeSha256:createHash('sha256').update(Buffer.from('6000','hex')).digest('hex')};
 type FeeOptions=NonNullable<Parameters<typeof baseFeeSource>[1]>&{outer?:boolean;nonce?:bigint;advanceHead?:boolean};
 const reader=(name:string,options:FeeOptions={})=>{
  const peer=baseFeeSource(name,{time:timestamp,debit:1201,...options});
  return {sourceId:peer.sourceId,async request(method:string,params:unknown[]){
   if(options.outer){
    if(method==='eth_getTransactionReceipt')return {...chainObject(await peer.request(method,params)),status:'0x0',logs:[]};
    if(method==='eth_getBlockByNumber'&&params[0]==='0xb')return {number:'0xb',hash:checkpointHash,timestamp:'0x'+(expiry+10).toString(16)};
    if(method==='eth_getBlockByNumber'&&params[0]==='finalized')return options.advanceHead?
     {number:'0xc',hash:'0x'+'f'.repeat(64),timestamp:'0x'+(expiry+12).toString(16)}:
     {number:'0xb',hash:checkpointHash,timestamp:'0x'+(expiry+10).toString(16)};
    if(method==='eth_getCode')return '0x6000';
    if(method==='eth_call'&&(params[0] as {to:string}).to===operation.entryPointAddress)return '0x'+word(options.nonce??7n);
   }
   if(method!=='eth_getTransactionByHash')return peer.request(method,params);
   assert.deepEqual(params,[operation.transactionHash]);
   return {hash:operation.transactionHash,blockHash:'0x'+'b'.repeat(64),blockNumber:'0xa',type:'0x2',chainId:'0x2105',
    from:input.relayerAddress,to:operation.entryPointAddress,value:'0x0',input:calldata};
  }};
 };
 const settle=(options:FeeOptions={},signature=signed,
  failurePolicy?:'COMPANY_PAYS_REVERT'|typeof outerPolicy)=>
  controls.rehearseCompanyBaseGasReceipt(reader('first',options),reader('second',options),context,policy,signature,failurePolicy);
 await fund(ledger,q,'10000','10000');
 await controls.reserve(q,authorization(q));
 await controls.prepare(q.transactionId,input.operationId,prepared,q.operations[0]!.callDigest);
 await controls.prepareProtectedSignature(q.transactionId,input.operationId,prepared,'0x'+'d'.repeat(64));
 await controls.bindExecution(q.transactionId,input.operationId,prepared,execution,signed);
 const held=(await ledger.verify()).head;
 await assert.rejects(settle(),/exact staged relayer/);
 const baseBinding={transactionId:q.transactionId,operationId:input.operationId,quoteDigest:q.digest,authorizationDigest:evidence,
  userOperationHash:operation.userOperationHash,signedEnvelopeDigest:signed,relayer:input.relayerAddress,relayerNonce:'29',
  entryPoint:operation.entryPointAddress,bundleCalldataSha256,validAfter:String(Math.floor(Date.parse(q.estimatedAt)/1000)),
  validUntil:String(expiry),signingDigest:'0x'+'7'.repeat(64)};
 const digestBytes=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
 const packDraft=(binding=baseBinding)=>{
  const draft={...binding,unsignedType2:'0x02c0'};
  const preparationDigest=gasDigest(['ORIO-COMPANY-BASE-BUNDLE-DRAFT/v1',draft]);
  const bytes=Buffer.from(JSON.stringify({...draft,preparationDigest,status:'UNSIGNED_COMPANY_BASE_BUNDLE_DRAFT',
   broadcastAuthorized:false,submitted:false}));
  return {bytes,preparationDigest,draftSha256:digestBytes(bytes)};
 };
 const draft=packDraft();
 const packLiquidity=(binding=baseBinding,prepared=draft,overrides:Record<string,unknown>={},feeOverrides:Record<string,unknown>={})=>{
  const now=Date.now(),observedAt=typeof overrides.observedAt==='number'?overrides.observedAt:now-10;
  const facts={transactionId:binding.transactionId,quoteDigest:binding.quoteDigest,preparationDigest:prepared.preparationDigest,
   signingDigest:binding.signingDigest,relayer:binding.relayer,relayerNonce:binding.relayerNonce,
   requiredNativeWei:'2340',observedNativeWei:'10000',observedAt,expiresAt:Math.min(Date.parse(q.expiresAt),observedAt+10_000),
   fee:{chainId:'8453',status:'UNFINALIZED_PRICE_ESTIMATE_ONLY',oracle:'0x420000000000000000000000000000000000000f',
    sources:['provider-a','provider-b'],blockNumber:'10',blockHash:'0x'+'5'.repeat(64),blockTimestamp:String(Math.floor(observedAt/1000)),
    baseFeeWei:'1',l1FeeWei:'100',operatorFeeWei:'20',unsignedBundleBytes:'2',outerGasLimit:'200',...feeOverrides},
   ...overrides};
  const evidenceDigest=gasDigest(['ORIO-COMPANY-BUNDLE-LIQUIDITY/v1',facts]);
  const bytes=Buffer.from(JSON.stringify({...facts,status:'COMPANY_BUNDLE_RELAYER_LIQUIDITY_OBSERVED',evidenceDigest,
   onChainNonceLocked:false,signingAuthorized:false,broadcastAuthorized:false,submitted:false}));
  return {bytes,sha256:digestBytes(bytes),evidenceDigest};
 };
 const liquidity=packLiquidity();
 const stage=(observation=liquidity)=>controls.stageCompanyBundleRehearsal(draft.bytes,draft.draftSha256,observation.bytes,observation.sha256);
 const archiveSha256='4'.repeat(64);
 let signingApprovalDigest='b'.repeat(64),completedAt=Date.now();
 const submit=(changes:Record<string,unknown>={},expectedArchive=archiveSha256,changesToCompletion:Record<string,unknown>={})=>{
  const facts={...baseBinding,preparationDigest:draft.preparationDigest,draftSha256:draft.draftSha256,
   submissionArchiveSha256:archiveSha256,transactionHash:operation.transactionHash,signedNativePayloadSha256:'5'.repeat(64),...changes};
  const bytes=Buffer.from(JSON.stringify({...facts,bindingDigest:gasDigest(['ORIO-COMPANY-BASE-BUNDLE-SUBMISSION/v1',facts]),
   status:'VERIFIED_COMPANY_BASE_BUNDLE_SUBMISSION',recorded:false,broadcastAuthorized:false,submitted:false,financialExecutionEnabled:false}));
  const completion={transactionId:facts.transactionId,signingDigest:facts.signingDigest,transactionHash:facts.transactionHash,
   archiveSha256:facts.submissionArchiveSha256,signedNativePayloadSha256:facts.signedNativePayloadSha256,
   approvalDigest:signingApprovalDigest,completedAt,...changesToCompletion};
  const verifiedCompletion=Buffer.from(JSON.stringify({...completion,completionDigest:companyBundleCompletionDigest(completion),
   status:'LOCAL_COMPANY_BUNDLE_SIGNING_COMPLETION_PROVEN',broadcastAuthorized:false,submitted:false,financialExecutionEnabled:false}));
  return controls.recordCompanyBundleSubmissionRehearsal(bytes,digestBytes(bytes),expectedArchive,
   verifiedCompletion,digestBytes(verifiedCompletion));
 };
 await assert.rejects(submit(),/exact staged nonce/);
 await assert.rejects(controls.stageCompanyBundleRehearsal(draft.bytes,'1'.repeat(64),liquidity.bytes,liquidity.sha256),/Untrusted/);
 await assert.rejects(stage(packLiquidity(baseBinding,draft,{relayerNonce:'30'})),/exact signing draft/);
 await assert.rejects(stage(packLiquidity(baseBinding,draft,{}, {l1FeeWei:'301'})),/exceeds the committed quote/);
 await assert.rejects(stage(packLiquidity(baseBinding,draft,{observedAt:Date.now()-600,expiresAt:Date.now()-100})),
  /expired before staging/);
 assert.equal((await pool.query('SELECT count(*)::text AS n FROM orio_gas.local_base_relayer_nonce_claims')).rows[0].n,'0');
 const staged=await Promise.all([stage(),stage()]);
 assert.deepEqual(staged[0],staged[1]);
 assert.equal(staged[0]!.signingAuthorized,false);
 assert.equal(staged[0]!.liquidityEvidenceDigest,liquidity.evidenceDigest);
 const refreshed=packLiquidity(baseBinding,draft,{}, {blockHash:'0x'+'7'.repeat(64)});
 assert.equal((await stage(refreshed)).liquidityEvidenceDigest,refreshed.evidenceDigest);
 assert.equal((await pool.query('SELECT count(*)::text AS n FROM orio_gas.local_company_bundle_liquidity')).rows[0].n,'2');
 await assert.rejects(submit(),/consumed signing claim/);
 const authority=generateKeyPairSync('ed25519'),publicKeyPem=Buffer.from(authority.publicKey.export({format:'pem',type:'spki'}));
 const keyArn='arn:aws:kms:us-east-1:720232346199:key/00000000-0000-4000-8000-000000000001';
 const trust={publicKeyPem,expectedPublicKeySha256:digestBytes(publicKeyPem),expectedPackageSha256:evidence,
  expectedKeyArn:keyArn,expectedRelayer:input.relayerAddress};
 const approval=(overrides:Record<string,unknown>={})=>{
  const now=Date.now();
  const body={transactionId:q.transactionId,quoteDigest:q.digest,draftSha256:draft.draftSha256,
   liquidityEvidenceDigest:liquidity.evidenceDigest,signingDigest:baseBinding.signingDigest,relayer:input.relayerAddress,keyArn,
   packageSha256:evidence,issuedAt:now,expiresAt:Math.min(now+3000,staged[0]!.liquidityExpiresAt),...overrides};
  return {...body,signature:sign(null,companyBundleSigningApprovalBytes(body),authority.privateKey).toString('base64')};
 };
 await assert.rejects(controls.claimCompanyBundleSigningRehearsal(approval({signingDigest:'0x'+'f'.repeat(64)}),trust),
  /lacks the exact open draft/);
 await assert.rejects(controls.claimCompanyBundleSigningRehearsal(approval({packageSha256:'7'.repeat(64)}),trust),
  /Untrusted or expired/);
 await assert.rejects(controls.claimCompanyBundleSigningRehearsal(approval({expiresAt:staged[0]!.liquidityExpiresAt+100}),trust),
  /outside the staged liquidity window/);
 const detached=approval();
 const claims=await Promise.allSettled([detached,detached].map(item=>controls.claimCompanyBundleSigningRehearsal(item,trust)));
 const one=claims.filter(row=>row.status==='fulfilled'),rejected=claims.find(row=>row.status==='rejected');
 assert.equal(one.length,1);
 assert.match(String(rejected?.reason),/already consumed/);
 assert.equal(one[0]!.value.status,'LOCAL_COMPANY_BUNDLE_SIGNING_CLAIM_CONSUMED');
 assert.equal(one[0]!.value.signingAuthorized,false);
 signingApprovalDigest=one[0]!.value.approvalDigest;
 completedAt=Date.parse(one[0]!.value.claimedAt);
 await assert.rejects(controls.claimCompanyBundleSigningRehearsal(approval({liquidityEvidenceDigest:refreshed.evidenceDigest}),trust),
  /already consumed/);
 await assert.rejects(pool.query('INSERT INTO orio_gas.local_recovery_preparations VALUES ($1,$2,$3,$4,$4,$4,$5,now())',
  [q.transactionId,input.relayerAddress,'29',evidence,baseBinding.signingDigest]),/local_base_relayer_nonce_claims_pkey/);
 await assert.rejects(submit({},'6'.repeat(64)),/submission digest/);
 await assert.rejects(submit({relayerNonce:'30'}),/exact staged nonce/);
 await assert.rejects(submit({},archiveSha256,{archiveSha256:'7'.repeat(64)}),/differs from the verified archive/);
 await assert.rejects(submit({},archiveSha256,{approvalDigest:'7'.repeat(64)}),/consumed approval window/);
 await assert.rejects(submit({},archiveSha256,{completedAt:one[0]!.value.expiresAt}),/consumed approval window/);
 if(scenario==='success'){
  await pool.query(`CREATE FUNCTION public.reject_company_completion() RETURNS trigger LANGUAGE plpgsql AS $$
   BEGIN RAISE EXCEPTION 'tested completion failure'; END $$;
   CREATE TRIGGER reject_company_completion BEFORE INSERT ON orio_gas.local_company_bundle_signing_completions
   FOR EACH ROW EXECUTE FUNCTION public.reject_company_completion()`);
  await assert.rejects(submit(),/tested completion failure/);
  assert.equal((await pool.query('SELECT count(*)::text AS n FROM orio_gas.local_company_bundle_submissions')).rows[0].n,'0');
  assert.equal((await pool.query('SELECT count(*)::text AS n FROM orio_gas.local_company_bundle_signing_claims')).rows[0].n,'1');
  await pool.query('DROP TRIGGER reject_company_completion ON orio_gas.local_company_bundle_signing_completions');
  // Recovery records the original, timely signing evidence even after the claim expires.
  await setTimeout(Math.max(1,one[0]!.value.expiresAt-Date.now()+10));
 }
 const recorded=await Promise.all([submit(),submit()]);
 assert.deepEqual(recorded[0],recorded[1]);
 assert.equal(recorded[0]!.broadcastAuthorized,false);
 assert.match(recorded[0]!.completionDigest,/^[0-9a-f]{64}$/);
 assert.equal((await pool.query('SELECT count(*)::text AS n FROM orio_gas.local_company_bundle_signing_completions')).rows[0].n,'1');
 await assert.rejects(submit({transactionHash:'0x'+'6'.repeat(64)}),/Conflicting verified/);
 assert.equal((await pool.query('SELECT count(*)::text AS n FROM orio_gas.local_base_relayer_nonce_claims')).rows[0].n,'1');
 await assert.rejects(settle({},'e'.repeat(64)),/exact staged relayer/);
 assert.equal((await settle({reverted:true})).status,'DISPOSABLE_COMPANY_BASE_GAS_REVIEW_REQUIRED');
 await assert.rejects(settle({},signed,'COMPANY_PAYS_REVERT'),/requires a finalized UserOperation revert/);
 const failurePolicy=isOuter?outerPolicy:companyPaysRevert?'COMPANY_PAYS_REVERT':undefined;
 const failedFunding=isOuter?{outer:true,time:expiry+2}:{debit:1000,reverted:companyPaysRevert};
 await assert.rejects(settle(failedFunding,signed,failurePolicy),/negative|insufficient/i);
 assert.deepEqual((await ledger.verify()).head,held);
 for(const table of ['costs','closures','local_company_bundle_receipts'])
  assert.equal((await pool.query('SELECT count(*)::text AS n FROM orio_gas.'+table)).rows[0].n,'0');
 if(isOuter){
  assert.equal((await settle({...failedFunding,nonce:8n},signed,outerPolicy)).status,'DISPOSABLE_COMPANY_BASE_GAS_REVIEW_REQUIRED');
  await assert.rejects(settle(failedFunding,signed,{...outerPolicy,nonceCheckpoint:{blockNumber:'12',blockHash:checkpointHash}}),
   /not finalized by both/);
  await ledger.createAccount({id:relayer,asset:'native:8453:ETH',normalSide:'debit',allowNegative:false});
  await ledger.post({idempotencyKey:'relayer_fixture_funding',externalRef:'relayer_fixture_funding',description:'Disposable relayer ETH',
   postings:[{accountId:relayer,side:'debit',units:'2000'},
    {accountId:'gas_company_capital_test',side:'credit',units:'2000'}]});
 }
 const observed:FeeOptions=isOuter?{outer:true,time:expiry+2}:companyPaysRevert?{reverted:true,debit:3200,l1:2000}:{};
 const [first,second]=await Promise.all([settle(observed,signed,failurePolicy),
  settle({...observed,advanceHead:true},signed,failurePolicy)]);
 assert.deepEqual(first,second);
 assert.equal(first.status,'DISPOSABLE_COMPANY_BASE_GAS_SETTLED');
 assert.ok(first.closure&&'chargeUnits' in first.closure);
 assert.equal(first.closure.chargeUnits,companyPaysRevert?'0':'1120');
 assert.equal(first.closure.refundUnits,companyPaysRevert?'2340':'1220');
 assert.equal(first.treasury.relayerReimbursementWei,isOuter?'0':companyPaysRevert?'3200':'1201');
 assert.equal(first.financialExecutionEnabled,false);
 assert.equal(await balance(ledger,account.prepaid),companyPaysRevert?'10000':'8880');
 assert.equal(await balance(ledger,account.expense),companyPaysRevert&&!isOuter?'3020':'1120');
 assert.equal(await balance(ledger,account.ethAvailable),isOuter?'10000':companyPaysRevert?'6800':'8799');
 assert.equal(await balance(ledger,account.ethHeld),'0');
 assert.equal(await balance(ledger,relayer),isOuter?'880':companyPaysRevert?'180':'81');
 assert.equal((await ledger.balances()).some(row=>/^(reserve|customer|company_fee|holder)/.test(row.id)),false);
 const closed=await ledger.verify();
 assert.equal(closed.ok,true);
 assert.equal(closed.head.sequence,isOuter?'4':companyPaysRevert?'3':'5');
 await assert.rejects(settle({...observed,debit:1202,l1:101},signed,failurePolicy),/Conflicting company bundle closure/);
 if(companyPaysRevert)await assert.rejects(settle(observed),isOuter?/receipt mismatch/:/Conflicting company bundle closure/);
 assert.deepEqual((await ledger.verify()).head,closed.head);
 if(scenario==='success'){
  const competingQuote=quoteGas({...q,transactionId:'competing-company-bundle'},q.estimatedAt);
  const competingPrepared='eip155:8453:reservation:'+'8'.repeat(64),competingHash='0x'+'3'.repeat(64);
  await controls.reserve(competingQuote,authorization(competingQuote));
  await controls.prepare(competingQuote.transactionId,input.operationId,competingPrepared,competingQuote.operations[0]!.callDigest);
  await controls.prepareProtectedSignature(competingQuote.transactionId,input.operationId,competingPrepared,'0x'+'d'.repeat(64));
  await controls.bindExecution(competingQuote.transactionId,input.operationId,competingPrepared,'eip155:8453:userop:'+competingHash.slice(2),signed);
  const competing={...baseBinding,transactionId:competingQuote.transactionId,quoteDigest:competingQuote.digest,userOperationHash:competingHash};
  const attempt=(relayerNonce:string)=>{
   const next={...competing,relayerNonce},other=packDraft(next),funding=packLiquidity(next,other);
   return controls.stageCompanyBundleRehearsal(other.bytes,other.draftSha256,funding.bytes,funding.sha256);
  };
  await assert.rejects(attempt('29'),/nonce is already reserved/);
  for(let count=0;count<2;count++){
   await pool.query('INSERT INTO orio_gas.local_recovery_preparations VALUES ($1,$2,$3,$4,$4,$4,$5,now()) ON CONFLICT DO NOTHING',
    [competingQuote.transactionId,input.relayerAddress,'30',evidence,baseBinding.signingDigest]);
  }
  await assert.rejects(attempt('30'),/nonce is already reserved/);
 }
 await assert.rejects(pool.query('TRUNCATE orio_gas.local_company_bundle_receipts'),/append-only/i);
}));
}

test('Base rehearsal rejects a nonlocal connection string before contacting RPC or PostgreSQL',async()=>{
 const pool=new Pool({connectionString:'postgresql://postgres@database.invalid/orio_control'});
 const source={sourceId:'never',async request(){throw Error('Unexpected provider request');}};
 try{
  await assert.rejects(new GasControls(pool).rehearseBaseGasReceipt(source,source,baseFeeInput(),'f'.repeat(64),'f'.repeat(64)),/disposable local/);
  await assert.rejects(new GasControls(pool).rehearseCompanyBaseGasReceipt(source,source,{
   ...baseFeeInput(),bundleCalldataSha256:'f'.repeat(64),
  },'f'.repeat(64),'f'.repeat(64)),/disposable local/);
 }finally{await pool.end();}
});

test('dedicated native recovery receipt books and refunds atomically without reusing a UserOperation or charging twice',async()=>fixture(async(pool,ledger,controls)=>{
 const migration=await readFile(new URL('../pending-migrations/028_base_recovery_relay_local_receipts.sql',import.meta.url),'utf8');
 await pool.query(migration);
 await pool.query(await readFile(new URL('../pending-migrations/029_base_recovery_relay_local_prepare.sql',import.meta.url),'utf8'));
 const account='0x'+'1'.repeat(40),payer='0x'+'2'.repeat(40),oldOwner='0x'+'3'.repeat(40),now=new Date().toISOString();
 const q=quoteGas({...quote(),transactionId:`base-recovery:${account}:1`,ownerRef:payer,chainId:'8453',action:'OTHER',
  paymentAsset:'erc20:8453:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',operations:[{
   operationId:'finalize-recovery',callDigest:evidence,executionGasLimit:'100',maxFeePerGasWei:'2',
   l1DataFeeCapWei:'30',otherNetworkFeeCapWei:'10'}]},now);
 const gas=gasAccounts(q),a=authorization(q),archive='a'.repeat(64),policy='b'.repeat(64),tx='0x'+'c'.repeat(64);
 const executionRef='eip155:8453:tx:'+tx;
 const recovered={status:'FINALIZED_GUARDED_BASE_RECOVERY_RELAY_OBSERVED',chainId:'8453',account,transactionId:q.transactionId,
  transactionHash:tx,authorizationDigest:a.authorizationDigest,quoteDigest:q.digest,submissionArchiveSha256:archive,
  blockNumber:'100',blockHash:'0x'+'d'.repeat(64),timestamp:String(Math.ceil(Date.parse(now)/1000)),logIndex:'1',
  previousOwner:oldOwner,currentOwner:payer,newRevision:'1',executionWei:'100',l1DataWei:'20',otherNetworkWei:'5',networkWei:'125',
  cost:{...cost(executionRef),operationId:'finalize-recovery'},ledgerPosted:false,financialExecutionEnabled:false};
 const close=(r:unknown=recovered,override?:string)=>{
  const bytes=Buffer.from(JSON.stringify(r));
  return controls.rehearseBaseRecoveryReceipt(bytes,override??createHash('sha256').update(bytes).digest('hex'),archive,policy);
 };
 await fund(ledger,q);
 await controls.reserve(q,a);
 const loadedHold=await controls.signingReservation(q.transactionId);
 assert.equal(loadedHold.authorizationDigest,a.authorizationDigest);
 assert.equal(loadedHold.quote.digest,q.digest);
 assert.ok(BigInt(loadedHold.reserveReceipt.sequence)>0n);
 await assert.rejects(close(recovered,'f'.repeat(64)),/Untrusted verified recovery/);
 await assert.rejects(close(),/exact separate relay/);
 await controls.prepare(q.transactionId,'finalize-recovery',executionRef,evidence);
 await assert.rejects(close(),/exact separate relay/);
 // This fixture isolates the post-receipt atomic boundary. The following
 // test drives the ordinary staging and binding methods themselves.
 await pool.query('INSERT INTO orio_gas.local_recovery_preparations VALUES($1,$2,1,$3,$3,$3,$4,$5)',
  [q.transactionId,'0x'+'4'.repeat(40),evidence,'0x'+'a'.repeat(64),q.expiresAt]);
 await pool.query('INSERT INTO orio_gas.local_recovery_submissions VALUES($1,$2,$3,$4,$4,$4)',
  [q.transactionId,executionRef,archive,evidence]);
 await assert.rejects(close({...recovered,currentOwner:'0x'+'e'.repeat(40)}),/committed reservation/);
 await assert.rejects(close({...recovered,l1DataWei:'31',networkWei:'136',cost:{...recovered.cost,l1DataWei:'31'}}),/not collectible/);
 const held=await ledger.verify();
 await pool.query(`CREATE FUNCTION public.reject_local_recovery_close() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN RAISE EXCEPTION 'tested recovery closure failure'; END $$;
  CREATE TRIGGER reject_local_recovery_close BEFORE INSERT ON orio_gas.closures FOR EACH ROW EXECUTE FUNCTION public.reject_local_recovery_close()`);
 await assert.rejects(close(),/tested recovery closure failure/);
 for(const relation of ['local_recovery_receipts','costs','closures'])
  assert.equal((await pool.query('SELECT count(*)::text AS count FROM orio_gas.'+relation)).rows[0].count,'0');
 assert.deepEqual((await ledger.verify()).head,held.head);
 await pool.query('DROP TRIGGER reject_local_recovery_close ON orio_gas.closures');
 const [one,two]=await Promise.all([close(),close()]);
 assert.deepEqual(one,two);
 assert.equal(one.closure.chargeUnits,'53');
 assert.equal(one.closure.refundUnits,'50');
 assert.equal(await balance(ledger,gas.prepaid),'947');
 assert.equal(await balance(ledger,gas.ethAvailable),'875');
 assert.equal(await balance(ledger,gas.expense),'125');
 assert.equal(await balance(ledger,gas.held),'0');
 assert.equal(await balance(ledger,gas.ethHeld),'0');
 assert.equal((await pool.query('SELECT count(*)::text AS count FROM orio_gas.local_recovery_receipts')).rows[0].count,'1');
 assert.equal((await ledger.verify()).head.sequence,'4');
 await assert.rejects(close({...recovered,logIndex:'2'}),/Conflicting retained/);
}));

test('native recovery draft durably fences one proposal and one relayer nonce before any signing',async()=>fixture(async(pool,ledger,controls)=>{
 const migration=await readFile(new URL('../pending-migrations/029_base_recovery_relay_local_prepare.sql',import.meta.url),'utf8');
 await pool.query(migration);
 const recurring=quote(),payer='0x'+'2'.repeat(40),previousOwner='0x'+'3'.repeat(40),relayer='0x'+'4'.repeat(40);
 const now=new Date().toISOString(),expiry=String(Math.floor(Date.parse(recurring.expiresAt)/1000));
 const proposal='0x'+'8'.repeat(64),word=(v:string)=>BigInt(v).toString(16).padStart(64,'0');
 const make=(account:string)=>{
  const transactionId=`base-recovery:${account}:1`,data='0x3243adc2'+proposal.slice(2)+word('0')+word('1')+word(expiry)+word(relayer);
  const action={chainId:'8453',account,previousOwner,relayer,proposal,ownerRevision:'0',recoveryNonce:'1',
   readyAt:'1',payer,contractSetDigest:'b'.repeat(64),enrollmentDigest:'c'.repeat(64),
   validUntil:expiry,target:account,value:'0',data};
  const intent={...action,transactionId,operationId:'finalize-recovery',actionDigest:gasDigest(['ORIO-BASE-RECOVERY-RELAY/v1',action]),
   callDigest:gasDigest(['ORIO-RECOVERY-FINALIZE-CALL/v1',account,'0',data])};
  return {intent,q:quoteGas({...recurring,transactionId,ownerRef:payer,chainId:'8453',action:'OTHER',
   actionDigest:intent.actionDigest,paymentAsset:'erc20:8453:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
   operations:[{...recurring.operations[0]!,operationId:intent.operationId,callDigest:intent.callDigest}]},now)};
 };
 const a=make('0x'+'1'.repeat(40)),b=make('0x'+'5'.repeat(40));
 await fund(ledger,a.q);
 await controls.reserve(a.q,authorization(a.q));
 await controls.reserve(b.q,authorization(b.q));
 const makeBody=async(v:typeof a)=>{
  const held=await controls.signingReservation(v.q.transactionId);
  return {intent:v.intent,quoteDigest:v.q.digest,authorizationDigest:held.authorizationDigest,reserveReceipt:held.reserveReceipt,
   checkpoint:{blockNumber:'100',blockHash:'0x'+'d'.repeat(64),timestamp:String(Math.floor(Date.now()/1000))},
   relayerNonce:'6',unsignedType2:'0x02aabb',signingDigest:'0x'+'6'.repeat(64),maximumNetworkWei:v.q.maximumNetworkWei};
 };
 const aa=await makeBody(a),bb=await makeBody(b);
 const stage=(body:typeof aa,override?:string)=>{
  const draft={status:'UNSIGNED_BASE_NATIVE_RECOVERY_RELAY_DRAFT',...body,
   preparationDigest:gasDigest(['ORIO-BASE-RECOVERY-DRAFT/v1',body]),liveFeeEvidenceIsFinalized:false,
   nonceLocked:false,persistedForSigning:false,signed:false,submitted:false,financialExecutionEnabled:false};
  const bytes=Buffer.from(JSON.stringify(draft));
  return controls.stageBaseRecoveryRelayRehearsal(bytes,override??createHash('sha256').update(bytes).digest('hex'));
 };
 await assert.rejects(stage(aa,'e'.repeat(64)),/Untrusted recovery signing draft/);
 await assert.rejects(stage({...aa,reserveReceipt:{...aa.reserveReceipt,eventHash:'e'.repeat(64)}}),/committed reserve journal/);
 const pending=await ledger.verify();
 const [first,second]=await Promise.all([stage(aa),stage(aa)]);
 assert.deepEqual(first,second);
 assert.equal(first.signingAuthorized,false);
 assert.equal(first.relayerNonce,'6');
 await assert.rejects(stage({...aa,signingDigest:'0x'+'7'.repeat(64)}),/different immutable preparation/);
 await assert.rejects(stage(bb),/different immutable preparation/);
 await assert.rejects(controls.cancelUnsubmitted(a.q.transactionId),/Prepared native recovery/);
 assert.equal((await pool.query('SELECT count(*)::text AS n FROM orio_gas.local_recovery_preparations')).rows[0].n,'1');
 assert.equal((await pool.query('SELECT count(*)::text AS n FROM orio_gas.submissions')).rows[0].n,'0');
 const proof={transactionId:first.transactionId,relayer:first.relayer,relayerNonce:first.relayerNonce,
  preparationDigest:first.preparationDigest,draftSha256:first.draftSha256,signingDigest:first.signingDigest,
  signedPayloadSha256:'7'.repeat(64),submissionArchiveSha256:'8'.repeat(64),transactionHash:'0x'+'9'.repeat(64),
  quoteDigest:a.q.digest,authorizationDigest:aa.authorizationDigest};
 const bind=(value=proof,override?:string)=>{
  const report={status:'VERIFIED_BASE_NATIVE_RECOVERY_SUBMISSION',...value,
   bindingDigest:gasDigest(['ORIO-BASE-RECOVERY-SUBMISSION/v1',value]),recorded:false,
   broadcastAuthorized:false,submitted:false,financialExecutionEnabled:false};
  const bytes=Buffer.from(JSON.stringify(report));
  return controls.bindBaseRecoveryRelayRehearsal(bytes,override??createHash('sha256').update(bytes).digest('hex'));
 };
 await assert.rejects(bind(proof,'e'.repeat(64)),/Untrusted recovery submission report/);
 await assert.rejects(bind({...proof,signingDigest:'0x'+'5'.repeat(64)}),/exact open preparation/);
 const [one,two]=await Promise.all([bind(),bind()]);
 assert.deepEqual(one,two);
 assert.equal(one.broadcastAuthorized,false);
 assert.equal(one.executionRef,'eip155:8453:tx:'+proof.transactionHash);
 await assert.rejects(bind({...proof,submissionArchiveSha256:'6'.repeat(64)}),/Conflicting immutable/);
 for(const relation of ['submissions','local_recovery_submissions'])
  assert.equal((await pool.query('SELECT count(*)::text AS n FROM orio_gas.'+relation)).rows[0].n,'1');
 assert.deepEqual((await ledger.verify()).head,pending.head);
}));

test('failed native recovery refunds the full customer hold and spends only company ETH',async()=>fixture(async(pool,ledger,controls)=>{
 for(const migration of ['028_base_recovery_relay_local_receipts.sql','029_base_recovery_relay_local_prepare.sql'])
  await pool.query(await readFile(new URL('../pending-migrations/'+migration,import.meta.url),'utf8'));
 const account='0x'+'1'.repeat(40),payer='0x'+'2'.repeat(40),time=new Date().toISOString();
 const q=quoteGas({...quote(),transactionId:`base-recovery:${account}:1`,ownerRef:payer,chainId:'8453',action:'OTHER',
  paymentAsset:'erc20:8453:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',operations:[{
   operationId:'finalize-recovery',callDigest:evidence,executionGasLimit:'100',maxFeePerGasWei:'2',
   l1DataFeeCapWei:'30',otherNetworkFeeCapWei:'10'}]},time);
 const gas=gasAccounts(q),a=authorization(q),archive='a'.repeat(64),policy='b'.repeat(64),tx='0x'+'c'.repeat(64);
 const ref='eip155:8453:tx:'+tx;
 const failure={status:'FINALIZED_GUARDED_BASE_RECOVERY_FAILURE_OBSERVED',chainId:'8453',account,payer,
  transactionId:q.transactionId,transactionHash:tx,authorizationDigest:a.authorizationDigest,quoteDigest:q.digest,
  submissionArchiveSha256:archive,blockNumber:'100',blockHash:'0x'+'d'.repeat(64),
  timestamp:String(Math.floor(Date.parse(q.expiresAt)/1000)),outsideQuoteDeadline:true,outsideQuotedFees:true,
  executionWei:'200',l1DataWei:'50',otherNetworkWei:'5',networkWei:'255',customerChargeAllowed:false,
  cost:{...cost(ref),operationId:'finalize-recovery',outcome:'REVERT',executionWei:'200',l1DataWei:'50'},
  ledgerPosted:false,financialExecutionEnabled:false};
 const close=(value:unknown=failure)=>{
  const bytes=Buffer.from(JSON.stringify(value));
  return controls.rehearseFailedBaseRecoveryReceipt(bytes,createHash('sha256').update(bytes).digest('hex'),archive,policy);
 };
 await fund(ledger,q,'1000','250');
 await controls.reserve(q,a);
 await assert.rejects(close(),/exact recorded native relay/);
 await controls.prepare(q.transactionId,'finalize-recovery',ref,evidence);
 await pool.query('INSERT INTO orio_gas.local_recovery_preparations VALUES($1,$2,1,$3,$3,$3,$4,$5)',
  [q.transactionId,'0x'+'4'.repeat(40),evidence,'0x'+'a'.repeat(64),q.expiresAt]);
 await pool.query('INSERT INTO orio_gas.local_recovery_submissions VALUES($1,$2,$3,$4,$4,$4)',
  [q.transactionId,ref,archive,evidence]);
 await assert.rejects(close({...failure,customerChargeAllowed:true}),/nonbillable finalized/);
 await assert.rejects(close({...failure,outsideQuotedFees:false}),/Invalid company recovery expense/);
 const before=await ledger.verify();
 await assert.rejects(close(),/negative|insufficient/i);
 assert.deepEqual((await ledger.verify()).head,before.head);
 for(const relation of ['local_recovery_receipts','costs','closures'])
  assert.equal((await pool.query('SELECT count(*)::text AS n FROM orio_gas.'+relation)).rows[0].n,'0');
 await ledger.post({idempotencyKey:'failed_recovery_company_fixture',externalRef:'fixture-extra-company-eth',
  description:'Synthetic replenishment of company gas only',postings:[
   {accountId:gas.ethAvailable,side:'debit',units:'750'},
   {accountId:'gas_company_capital_test',side:'credit',units:'750'}]});
 const [one,two]=await Promise.all([close(),close()]);
 assert.deepEqual(one,two);
 assert.deepEqual(one,{status:'FAILED_RECOVERY_COMPANY_EXPENSE',actualNetworkWei:'255',
  chargeUnits:'0',refundUnits:q.maximumPaymentUnits,customerCharged:false});
 assert.equal(await balance(ledger,gas.prepaid),'1000');
 assert.equal(await balance(ledger,gas.reimbursement),'0');
 assert.equal(await balance(ledger,gas.held),'0');
 assert.equal(await balance(ledger,gas.ethHeld),'0');
 assert.equal(await balance(ledger,gas.ethAvailable),'745');
 assert.equal(await balance(ledger,gas.expense),'255');
 for(const relation of ['local_recovery_receipts','costs','closures'])
  assert.equal((await pool.query('SELECT count(*)::text AS n FROM orio_gas.'+relation)).rows[0].n,'1');
 assert.equal((await ledger.verify()).ok,true);
}));

test('disposable Base gas closer selects immutable approvals for one login without exposing table privileges',async()=>fixture(async(pool,ledger,controls)=>{
 const source=await readFile(new URL('../pending-migrations/024_bound_base_gas_close.sql',import.meta.url),'utf8');
 await pool.query(source);
 const input=baseFeeInput('SEPARATE','300',Date.now()-1000),q=input.quote,a=gasAccounts(q);
 const stamp=Math.floor(Date.parse(q.estimatedAt)/1000)+10,policy='c'.repeat(64),signed='b'.repeat(64);
 const proof=await previewFinalizedBaseGas(baseFeeSource('one',{time:stamp}),baseFeeSource('two',{time:stamp}),input);
 const prepared='eip155:8453:reservation:'+'9'.repeat(64);
 await fund(ledger,q,'10000','10000');
 await controls.reserve(q,authorization(q));
 await controls.prepare(q.transactionId,input.operationId,prepared,q.operations[0]!.callDigest);
 await controls.prepareProtectedSignature(q.transactionId,input.operationId,prepared,'0x'+'d'.repeat(64));
 await controls.bindExecution(q.transactionId,input.operationId,prepared,proof.cost.executionRef,signed);
 const password='fixture-'+randomUUID(),roles=['orio_base_gas_worker','orio_base_gas_unbound_fixture'] as const;
 const root=new Pool({connectionString:rootUrl.href}),workers:Pool[]=[];
 try{
  for(const role of roles){
   await root.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'; GRANT orio_base_gas_closer TO ${role}`);
   const url=new URL(rootUrl);url.pathname='/orio_base_gas_qualification';url.username=role;url.password=password;
   workers.push(new Pool({connectionString:url.href}));
  }
  const [bound,unbound]=workers;
  for(const worker of [bound!,unbound!])for(const sql of [
   'SELECT * FROM orio_gas.reservations','SELECT * FROM orio_gas.base_close_commands','SELECT * FROM orio_gas.costs',
   "INSERT INTO orio_gas.costs VALUES('unrelated','unrelated','{}',NULL)",
   "SELECT orio_ledger.create_account('foreign','USD','debit',false)",
  ])await assert.rejects(worker.query(sql),/permission denied/);
  await assert.rejects(unbound!.query('SELECT orio_gas.apply_bound_base_close()'),/No current bound/);
  const keys=generateKeyPairSync('ed25519'),publicKeyPem=Buffer.from(keys.publicKey.export({type:'spki',format:'pem'}));
  const trust={publicKeyPem,expectedTrustSha256:createHash('sha256').update(publicKeyPem).digest('hex'),expectedCodeSha256:'6'.repeat(64)};
  const issuedAt=Date.now(),body={transactionId:q.transactionId,operationId:input.operationId,executionRef:proof.cost.executionRef,
   quoteDigest:q.digest,evidenceDigest:proof.cost.evidenceDigest,signedPayloadDigest:signed,policyDigest:policy,
   codeSha256:trust.expectedCodeSha256,issuedAt,expiresAt:issuedAt+60_000};
  const approve=(details:typeof body)=>({...details,signature:sign(null,baseGasQualificationApprovalBytes(details),keys.privateKey).toString('base64')});
  const first=baseFeeSource('one',{time:stamp}),second=baseFeeSource('two',{time:stamp});
  const stage=(approved=approve(body))=>stageLocalBaseGasQualificationCommand(pool,first,second,input,approved,trust);
  await assert.rejects(stage({...approve(body),evidenceDigest:'5'.repeat(64)}),/signature/);
  await assert.rejects(stage(approve({...body,signedPayloadDigest:'7'.repeat(64)})),/binding missing/);
  const assigned=await stage();
  assert.deepEqual(await stage(),assigned);
  assert.equal((await pool.query('SELECT approval_digest FROM orio_gas.base_close_commands')).rows[0].approval_digest,assigned.approvalDigest);
  assert.equal((await pool.query('SELECT * FROM orio_gas.closures')).rowCount,0);
  await assert.rejects(stage(approve({...body,policyDigest:'8'.repeat(64)})),/Conflicting previously staged/);
  await assert.rejects(unbound!.query('SELECT orio_gas.apply_bound_base_close()'),/No current bound/);
  const command="SELECT orio_gas.apply_bound_base_close() AS result";
  // Move only the fixture's expiry, so this test need not wait for a live clock.
  const simulateExpiry=async(expiresAt:Date)=>{
   const fixtureAdmin=await pool.connect();
   try{
    await fixtureAdmin.query('BEGIN');
    await fixtureAdmin.query('ALTER TABLE orio_gas.base_close_commands DISABLE TRIGGER immutable_base_close_command');
    await fixtureAdmin.query('UPDATE orio_gas.base_close_commands SET expires_at=$1 WHERE login_role=$2',[expiresAt,roles[0]]);
    await fixtureAdmin.query('ALTER TABLE orio_gas.base_close_commands ENABLE TRIGGER immutable_base_close_command');
    await fixtureAdmin.query('COMMIT');
   }catch(error){
    await fixtureAdmin.query('ROLLBACK');
    throw error;
   }finally{fixtureAdmin.release();}
  };
  await simulateExpiry(new Date(0));
  await assert.rejects(bound!.query(command),/expired before posting/);
  assert.equal((await pool.query('SELECT * FROM orio_gas.costs')).rowCount,0);
  assert.equal((await pool.query('SELECT * FROM orio_gas.closures')).rowCount,0);
  await simulateExpiry(new Date(body.expiresAt));
  const same=await Promise.all([bound!.query(command),bound!.query(command)]);
  assert.deepEqual(same[0]!.rows[0].result,{...proof.projection,status:'SETTLED'});
  assert.deepEqual(same[0]!.rows,same[1]!.rows);
  const entry=createBaseGasCloseHandler(()=>bound!.connect());
  assert.deepEqual(await entry({action:'close-bound-qualification'}),{ok:true,scope:'DISPOSABLE_BASE_GAS_QUALIFICATION',
   closureDigest:gasDigest(same[0]!.rows[0].result),financialExecutionEnabled:false});
  await simulateExpiry(new Date(0));
  assert.deepEqual((await bound!.query(command)).rows,same[0]!.rows);
  assert.equal((await pool.query('SELECT * FROM orio_gas.costs')).rowCount,1);
  assert.equal((await pool.query('SELECT * FROM orio_gas.closures')).rowCount,1);
  assert.equal(await balance(ledger,a.prepaid),'9180');assert.equal(await balance(ledger,a.ethAvailable),'9180');
  assert.equal((await ledger.verify()).head.sequence,'4');assert.equal((await ledger.verify()).ok,true);

  const transactionHash='0x'+'e'.repeat(64),userOperationHash='0x'+'f'.repeat(64);
  const nextQuote=quoteGas({...q,transactionId:'second-dedicated-base-transaction'},q.estimatedAt);
  const nextInput={...input,quote:nextQuote,operation:{...input.operation,transactionHash,userOperationHash}};
  const nextSource=(name:string)=>baseFeeSource(name,{time:stamp,transactionHash,userOperationHash,debit:800});
  const nextProof=await previewFinalizedBaseGas(nextSource('one'),nextSource('two'),nextInput);
  const nextPrepared='eip155:8453:reservation:'+'8'.repeat(64);
  await controls.reserve(nextQuote,authorization(nextQuote));
  await controls.prepare(nextQuote.transactionId,input.operationId,nextPrepared,q.operations[0]!.callDigest);
  await controls.prepareProtectedSignature(nextQuote.transactionId,input.operationId,nextPrepared,'0x'+'a'.repeat(64));
  await controls.bindExecution(nextQuote.transactionId,input.operationId,nextPrepared,nextProof.cost.executionRef,signed);
  const nextAssigned=await stageLocalBaseGasQualificationCommand(pool,nextSource('one'),nextSource('two'),nextInput,
   approve({...body,transactionId:nextQuote.transactionId,quoteDigest:nextQuote.digest,
    executionRef:nextProof.cost.executionRef,evidenceDigest:nextProof.cost.evidenceDigest}),trust);
  await assert.rejects(bound!.query(command),/Exact Base gas approval digest is required/);
  const selected='SELECT orio_gas.apply_bound_base_close($1) AS result';
  await assert.rejects(unbound!.query(selected,[nextAssigned.approvalDigest]),/No current bound/);
  assert.deepEqual((await bound!.query(selected,[assigned.approvalDigest])).rows,same[0]!.rows);
  assert.deepEqual(await entry({action:'close-bound-qualification',approvalDigest:nextAssigned.approvalDigest}),{
   ok:true,scope:'DISPOSABLE_BASE_GAS_QUALIFICATION',
   closureDigest:gasDigest({...nextProof.projection,status:'SETTLED'}),financialExecutionEnabled:false});
  assert.equal((await pool.query('SELECT * FROM orio_gas.costs')).rowCount,2);
  assert.equal((await pool.query('SELECT * FROM orio_gas.closures')).rowCount,2);
  assert.equal(await balance(ledger,a.prepaid),'8260');assert.equal(await balance(ledger,a.ethAvailable),'8260');
  assert.equal((await ledger.verify()).ok,true);
 }finally{
  for(const worker of workers)await worker.end();
  for(const role of roles)await root.query('DROP ROLE IF EXISTS '+role);
  await root.end();
 }
},true,true));

test('Base gas closer migration refuses installation outside the explicitly named qualification database',async()=>fixture(async pool=>{
 const sql=await readFile(new URL('../pending-migrations/024_bound_base_gas_close.sql',import.meta.url),'utf8');
 await assert.rejects(pool.query(sql),/requires its disposable/);
 await pool.query('ROLLBACK');
 assert.equal((await pool.query("SELECT to_regprocedure('orio_gas.apply_bound_base_close(text)') AS routine")).rows[0].routine,null);
}));
test('insufficient company ETH or user gas prepayment rolls back the entire reservation', async () => {
  for (const [user, eth] of [['102', '1000'], ['1000', '239']]) await fixture(async (pool, ledger, controls) => {
    const q = quote(); await fund(ledger, q, user, eth); const before = await ledger.verify();
    await assert.rejects(controls.reserve(q, authorization(q)), /Insufficient/);
    assert.equal((await pool.query('SELECT * FROM orio_gas.reservations')).rowCount, 0);
    assert.deepEqual((await ledger.verify()).head, before.head);
  });
});
test('concurrent different operations cannot reserve the same user gas funds twice', async () => fixture(async (_pool, ledger, controls) => {
  const q = quote('one'), other = quote('two'); await fund(ledger, q, '103');
  const results = await Promise.allSettled([controls.reserve(q, authorization(q)), controls.reserve(other, authorization(other))]);
  assert.equal(results.filter(item => item.status === 'fulfilled').length, 1);
  assert.equal((await ledger.verify()).ok, true);
}));
test('prepared execution binds exact call and reference; uncertain submission cannot charge or retry a new reference', async () => fixture(async (_pool, ledger, controls) => {
  const q = quote(); await fund(ledger, q); await controls.reserve(q, authorization(q));
  await assert.rejects(controls.prepare(q.transactionId, 'call', 'ref', 'b'.repeat(64)), /authorized/);
  await controls.prepare(q.transactionId, 'call', 'ref', evidence);
  await controls.prepare(q.transactionId, 'call', 'ref', evidence);
  await assert.rejects(controls.prepare(q.transactionId, 'call', 'another', evidence), /Uncertain/);
  await assert.rejects(controls.cancelUnsubmitted(q.transactionId), /reconciliation/);
  const result = await controls.settle(q.transactionId, evidence);
  assert.equal(result.status, 'REVIEW_REQUIRED'); assert.equal(result.chargeUnits, null);
}));
test('platform failure books actual ETH expense but cannot automatically debit a user', async () => fixture(async (_pool, ledger, controls) => {
  const q = quote(), accounts = gasAccounts(q); await fund(ledger, q); await controls.reserve(q, authorization(q));
  const receipt = cost(); receipt.outcome = 'PLATFORM_FAILURE';
  assert.equal(await prepareAndRecord(controls, q, receipt), 'REVIEW_REQUIRED');
  assert.equal((await controls.settle(q.transactionId, evidence)).status, 'REVIEW_REQUIRED');
  assert.equal(await balance(ledger, accounts.expense), '125');
  assert.equal(await balance(ledger, accounts.held), '103'); assert.equal(await balance(ledger, accounts.reimbursement), '0');
}));
test('over-cap gas evidence is preserved for review without exceeding authorization or drawing other reserves', async () => fixture(async (pool, ledger, controls) => {
  const q = quote(); await fund(ledger, q); await controls.reserve(q, authorization(q));
  const receipt = cost(); receipt.executionWei = '1000';
  assert.equal(await prepareAndRecord(controls, q, receipt), 'REVIEW_REQUIRED');
  const recorded = await pool.query('SELECT * FROM orio_gas.costs'); assert.equal(recorded.rowCount, 1);
  assert.equal(recorded.rows[0].expense_sequence, null);
  assert.equal((await controls.settle(q.transactionId, evidence)).chargeUnits, null);
  assert.equal(await balance(ledger, gasAccounts(q).ethAvailable), '760');
}));
test('cost retries do not double book; conflicting receipts and cross-user-operation reference reuse fail', async () => fixture(async (_pool, ledger, controls) => {
  const q = quote(), other = quote('other'); await fund(ledger, q);
  await controls.reserve(q, authorization(q)); await controls.reserve(other, authorization(other));
  await prepareAndRecord(controls, q); const checkpoint = (await ledger.verify()).head;
  await controls.recordCost(q.transactionId, cost()); assert.deepEqual((await ledger.verify()).head, checkpoint);
  await assert.rejects(controls.recordCost(q.transactionId, { ...cost(), executionWei: '101' }), /Conflicting/);
  await assert.rejects(controls.prepare(other.transactionId, 'call', cost().executionRef, evidence), /claimed/);
}));
test('unsubmitted cancellation refunds all gas holds once and prevents later execution', async () => fixture(async (_pool, ledger, controls) => {
  const q = quote(); await fund(ledger, q); await controls.reserve(q, authorization(q));
  await controls.cancelUnsubmitted(q.transactionId); await controls.cancelUnsubmitted(q.transactionId);
  assert.equal(await balance(ledger, gasAccounts(q).prepaid), '1000');
  assert.equal(await balance(ledger, gasAccounts(q).ethAvailable), '1000');
  await assert.rejects(controls.prepare(q.transactionId, 'call', 'ref', evidence), /closed/);
}));
test('failed closure rolls back reimbursement, refund, journal chain and outbox atomically', async () => fixture(async (pool, ledger, controls) => {
  const q = quote(); await fund(ledger, q); await controls.reserve(q, authorization(q)); await prepareAndRecord(controls, q);
  const before = await ledger.verify(), outbox = await pool.query('SELECT count(*) FROM orio_ledger.outbox');
  await pool.query("ALTER TABLE orio_gas.closures ADD CONSTRAINT test_failure CHECK (transaction_id <> 'purchase')");
  await assert.rejects(controls.settle(q.transactionId, evidence), /test_failure/);
  assert.deepEqual((await ledger.verify()).head, before.head);
  assert.deepEqual((await pool.query('SELECT count(*) FROM orio_ledger.outbox')).rows, outbox.rows);
  assert.equal(await balance(ledger, gasAccounts(q).held), '103');
}));
test('ORIO gas prepayments reimburse treasury without redemptions, minting, fees or appreciation', async () => fixture(async (pool, ledger, controls) => {
  const q = quote('orio-gas', 'ORIO'); await fund(ledger, q); await controls.reserve(q, authorization(q));
  await prepareAndRecord(controls, q); assert.equal((await controls.settle(q.transactionId, evidence)).chargeUnits, '53');
  assert.equal(await balance(ledger, gasAccounts(q).reimbursement), '53');
  assert.equal((await pool.query("SELECT count(*) FROM information_schema.tables WHERE table_schema IN ('orio_conversion','orio_redemption')")).rows[0].count, '0');
}));
test('gas evidence is append-only and authorization changes cannot reuse a reservation', async () => fixture(async (pool, ledger, controls) => {
  const q = quote(); await fund(ledger, q);
  await assert.rejects(controls.reserve(q, { ...authorization(q), maximumPaymentUnits: '104' }), /authorization/);
  await controls.reserve(q, authorization(q));
  await assert.rejects(controls.reserve(q, { ...authorization(q), authorizationDigest: 'b'.repeat(64) }), /conflict/);
  await assert.rejects(pool.query('DELETE FROM orio_gas.reservations'), /append-only/);
  await assert.rejects(pool.query('TRUNCATE orio_gas.reservations CASCADE'), /append-only/);
}));

test('partial low-unit costs do not block later operations and final rounding happens once', async () => fixture(async (_pool, ledger, controls) => {
  const input = quote(); input.rate.unitsNumerator = '1'; input.rate.weiDenominator = '100';
  input.operations = ['first', 'second'].map(operationId => ({ operationId, callDigest: evidence,
    executionGasLimit: '60', maxFeePerGasWei: '1', l1DataFeeCapWei: '0', otherNetworkFeeCapWei: '0' }));
  const q = quoteGas(input, new Date().toISOString()); await fund(ledger, q); await controls.reserve(q, authorization(q));
  for (const operationId of ['first', 'second']) {
    await controls.prepare(q.transactionId, operationId, operationId + '-ref', evidence);
    await controls.recordCost(q.transactionId, { ...cost(operationId + '-ref'), operationId, executionWei: '60', l1DataWei: '0', otherNetworkWei: '0' });
  }
  const result = await controls.settle(q.transactionId, evidence);
  assert.equal(result.chargeUnits, '1'); assert.equal(result.refundUnits, '1');
}));
test('authenticated zero-expenditure success credits the entire hold without a zero-valued journal', async () => fixture(async (_pool, ledger, controls) => {
  const q = quote(); await fund(ledger, q); await controls.reserve(q, authorization(q));
  const receipt = { ...cost(), executionWei: '0', l1DataWei: '0', otherNetworkWei: '0' };
  assert.equal(await prepareAndRecord(controls, q, receipt), 'RECORDED');
  const result = await controls.settle(q.transactionId, evidence);
  assert.equal(result.status, 'SETTLED'); assert.equal(result.chargeUnits, '0'); assert.equal(result.refundUnits, '103');
  assert.equal(await balance(ledger, gasAccounts(q).ethAvailable), '1000');
}));
test('expiry after waiting for the ledger head rolls back reservation and all journal effects', async () => fixture(async (pool, ledger, controls) => {
  const original = quote(); await fund(ledger, original); const checkpoint = (await ledger.verify()).head;
  original.expiresAt = new Date(Date.now() + 150).toISOString();
  const q = quoteGas(original, new Date().toISOString());
  const blocker = await pool.connect(); let pending: Promise<string> | undefined;
  try {
    await blocker.query('BEGIN'); await blocker.query('SELECT * FROM orio_ledger.chain_head FOR UPDATE');
    pending = controls.reserve(q, authorization(q));
    // Attach a handler immediately so rejection while releasing the lock is not unhandled.
    const result = assert.rejects(pending, /expire/);
    await setTimeout(200); await blocker.query('COMMIT'); await result;
    assert.deepEqual((await ledger.verify()).head, checkpoint);
    assert.equal((await pool.query('SELECT * FROM orio_gas.reservations')).rowCount, 0);
  } finally { await blocker.query('ROLLBACK'); blocker.release(); if (pending) await pending.catch(() => {}); }
}));
test('non-prepaid quotes cannot imply an unimplemented collection mechanism has funded gas', async () => fixture(async (_pool, ledger, controls) => {
  const request = quote(); request.paymentMethod = 'ADDITIONAL_BALANCE';
  const q = quoteGas(request, new Date().toISOString()); await fund(ledger, q);
  await assert.rejects(controls.reserve(q, authorization(q)), /collection adapter/);
}));

test('permit preparation prevents cancellation before signing; final execution binds exactly once', async () => fixture(async (pool, ledger, controls) => {
  const q = quote(), prepared = 'eip155:84532:reservation:' + evidence;
  const execution = 'eip155:84532:userop:' + 'b'.repeat(64);
  await fund(ledger, q); await controls.reserve(q, authorization(q));
  await assert.rejects(controls.bindExecution(q.transactionId, 'call', prepared, execution, evidence), /not prepared/);
  await controls.prepare(q.transactionId, 'call', prepared, evidence);
  await assert.rejects(controls.cancelUnsubmitted(q.transactionId), /reconciliation/);
  await assert.rejects(controls.recordCost(q.transactionId, cost(execution)), /does not match/);
  await controls.bindExecution(q.transactionId, 'call', prepared, execution, evidence);
  await controls.bindExecution(q.transactionId, 'call', prepared, execution, evidence);
  await assert.rejects(controls.bindExecution(q.transactionId, 'call', prepared, 'eip155:84532:userop:' + 'c'.repeat(64), evidence), /Conflicting/);
  await assert.rejects(pool.query('DELETE FROM orio_gas.execution_bindings'), /append-only/);
  await controls.recordCost(q.transactionId, cost(execution));
  assert.equal((await controls.settle(q.transactionId, evidence)).status, 'SETTLED');
}));

test('direct and bound execution references share one claim namespace in either insertion order', async () => {
  for (const directFirst of [true, false]) await fixture(async (pool, ledger, controls) => {
    const direct = quote('direct'), bound = quote('bound'), prepared = 'eip155:84532:reservation:' + evidence;
    const execution = 'eip155:84532:userop:' + 'b'.repeat(64);
    await fund(ledger, direct); await controls.reserve(direct, authorization(direct)); await controls.reserve(bound, authorization(bound));
    await controls.prepare(bound.transactionId, 'call', prepared, evidence);
    if (directFirst) {
      await controls.prepare(direct.transactionId, 'call', execution, evidence);
      await assert.rejects(controls.bindExecution(bound.transactionId, 'call', prepared, execution, evidence), /claimed/);
      assert.equal((await pool.query('SELECT * FROM orio_gas.execution_bindings')).rowCount, 0);
      await controls.recordCost(direct.transactionId, cost(execution));
    } else {
      await controls.bindExecution(bound.transactionId, 'call', prepared, execution, evidence);
      await assert.rejects(controls.prepare(direct.transactionId, 'call', execution, evidence), /claimed/);
      assert.equal((await pool.query('SELECT * FROM orio_gas.submissions WHERE transaction_id=$1', [direct.transactionId])).rowCount, 0);
      await controls.recordCost(bound.transactionId, cost(execution));
    }
    assert.equal((await pool.query('SELECT * FROM orio_gas.costs')).rowCount, 1);
    assert.equal((await ledger.verify()).ok, true);
  });
});
test('concurrent direct preparation and final binding cannot own the same execution', async () => fixture(async (_pool, ledger, controls) => {
  const direct = quote('direct'), bound = quote('bound'), prepared = 'eip155:84532:reservation:' + evidence;
  const execution = 'eip155:84532:userop:' + 'b'.repeat(64);
  await fund(ledger, direct); await controls.reserve(direct, authorization(direct)); await controls.reserve(bound, authorization(bound));
  await controls.prepare(bound.transactionId, 'call', prepared, evidence);
  const results = await Promise.allSettled([controls.prepare(direct.transactionId, 'call', execution, evidence),
    controls.bindExecution(bound.transactionId, 'call', prepared, execution, evidence)]);
  assert.equal(results.filter(item => item.status === 'fulfilled').length, 1);
  assert.equal((await ledger.verify()).ok, true);
}));
test('binding migration backfills existing direct executions and retains immutable claim ownership', async () => fixture(async (pool, ledger, controls) => {
  const q = quote(); await fund(ledger, q); await controls.reserve(q, authorization(q));
  await controls.prepare(q.transactionId, 'call', cost().executionRef, evidence);
  await pool.query(await readFile(new URL('../migrations/009_gas_execution_bindings.sql', import.meta.url), 'utf8'));
  const claims = await pool.query('SELECT * FROM orio_gas.execution_claims');
  assert.equal(claims.rowCount, 1); assert.equal(claims.rows[0].transaction_id, q.transactionId);
  await assert.rejects(pool.query('DELETE FROM orio_gas.execution_claims'), /append-only/);
  await controls.recordCost(q.transactionId, cost());
  assert.equal((await controls.settle(q.transactionId, evidence)).status, 'SETTLED');
}, false));


test('protected signing pins exactly one permit after funded preparation and never changes it on retry',async()=>fixture(async(pool,ledger,controls)=>{
 const q=quote();await fund(ledger,q);await controls.reserve(q,authorization(q));
 const snapshot=await controls.signingReservation(q.transactionId);
 assert.equal(snapshot.quote.digest,q.digest);assert.ok(BigInt(snapshot.reserveReceipt.sequence)>0n);
 const ref='eip155:84532:reservation:'+'c'.repeat(64),digest='0x'+'d'.repeat(64);
 await assert.rejects(controls.prepareProtectedSignature(q.transactionId,'call',ref,digest),/prepared before signing/);
 await controls.prepare(q.transactionId,'call',ref,evidence);
 await Promise.all(Array.from({length:5},()=>controls.prepareProtectedSignature(q.transactionId,'call',ref,digest)));
 await assert.rejects(controls.prepareProtectedSignature(q.transactionId,'call',ref,'0x'+'e'.repeat(64)),/payload conflict/);
 assert.equal((await pool.query('SELECT count(*) FROM orio_gas.signing_preparations')).rows[0].count,'1');
 for(const sql of ['UPDATE orio_gas.signing_preparations SET typed_digest=typed_digest','DELETE FROM orio_gas.signing_preparations','TRUNCATE orio_gas.signing_preparations'])await assert.rejects(pool.query(sql));
 await assert.rejects(controls.cancelUnsubmitted(q.transactionId),/reconciliation/);
}));
test('cancelled gas reservations cannot be loaded or prepared for protected signing',async()=>fixture(async(_pool,ledger,controls)=>{
 const q=quote();await fund(ledger,q);await controls.reserve(q,authorization(q));await controls.cancelUnsubmitted(q.transactionId);
 await assert.rejects(controls.signingReservation(q.transactionId),/closed/);
 await assert.rejects(controls.prepareProtectedSignature(q.transactionId,'call','eip155:84532:reservation:'+'c'.repeat(64),'0x'+'d'.repeat(64)),/closed/);
}));
