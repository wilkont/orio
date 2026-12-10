import assert from 'node:assert/strict';
import { createHash,generateKeyPairSync,sign } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFile,readdir } from 'node:fs/promises';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { Pool } from 'pg';
import { HttpsBaseTreasuryReader } from '../src/chain-rpc.ts';
import type { BaseTreasuryReader } from '../src/chain-rpc.ts';
import { baseGasFundingApprovalBytes,draftBaseGasTreasuryDeposit,verifyBaseGasTreasuryDeposit } from '../src/base-gas-treasury-funding.ts';
import type { BaseGasFundingPermit } from '../src/base-gas-treasury-funding.ts';
import type { Deployment } from '../src/release.ts';
import { prepareBaseCompanyGasAccounting } from '../src/base-gas-treasury-accounting.ts';
import { recordHostedBaseTreasuryCredit,stageHostedBaseTreasuryCredit } from '../src/base-gas-treasury-hosted.ts';
import type { HostedBaseTreasuryTarget } from '../src/base-gas-treasury-hosted.ts';
import type { PoolClient } from 'pg';
import { hostedTreasuryConnection,readHostedTreasuryTarget,readPinnedTreasuryArtifact,treasuryStageLogin,verifyHostedTreasuryDatabase } from '../src/base-gas-treasury-runtime.ts';
import { verifyPrivateBaseLedgerDatabase } from '../src/base-ledger-private-connection.ts';
import { ControlLedger } from '../src/ledger.ts';
import { reconcileLocalBaseGasTreasuryOpening } from '../src/base-gas-treasury-opening.ts';
import { classifyBaseGasLiquidity,observeLocalBaseGasLiquidity } from '../src/base-gas-treasury-liquidity.ts';
import { GasControls,gasAccounts } from '../src/gas-controls.ts';
import { quoteGas } from '../src/gas-policy.ts';

const keys=generateKeyPairSync('ed25519');
const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
const addr=(i:number)=>'0x'+i.toString(16).padStart(40,'0');
const hex=(i:bigint|number)=>'0x'+i.toString(16);
const word=(i:bigint|string)=>'0x'+BigInt(i).toString(16).padStart(64,'0');
const now=1800000000000;
const entry='0x4337084d9e255ff0702461cf8895ce9e3b5ff108';
const pointTopic='0x2da466a7b24304f47e87fa2e1e5a81b9831ce54fec19055ce277ca2f39ba42c4';
const controller=addr(1),authority=addr(2),paymaster=addr(3),sender=addr(4),txHash=word(5n);
const finalHash=word(5n+1n),includedHash=word(7n);
const openingHash=word(8n),factory=addr(11),entryCodeHash=word(12n),pmCodeHash=word(13n);
const runtimeManifest=Buffer.from(JSON.stringify({schemaVersion:1,chainId:'8453',contracts:[
 ['controller',controller],['launch-authority',authority],['paymaster',paymaster],['entry-point',entry],
].map(([role,address])=>({role,address,runtimeSha256:sha(Buffer.from('60','hex'))}))}));
const deployment:Deployment={mode:'public-live',chainId:'8453',projectId:'orio-spc-3-prod',
 releaseDigest:'a'.repeat(64),contractSetDigest:sha(runtimeManifest)};
const trust=Buffer.from(JSON.stringify([{id:'owner',roles:['financial'],revoked:false,publicKeyPem:keys.publicKey.export({type:'spki',format:'pem'})}]));
const expectedTrustDigest=sha(trust);
const permit:BaseGasFundingPermit={schemaVersion:1,purpose:'BASE_COMPANY_GAS_DEPOSIT',chainId:'8453',projectId:deployment.projectId,
 releaseDigest:deployment.releaseDigest,contractSetDigest:deployment.contractSetDigest,authorityDigest:expectedTrustDigest,
 authorizationId:'b'.repeat(64),signerId:'owner',issuedAt:now-60000,expiresAt:now+120000,
 sender,senderNonce:'5',paymaster,depositWei:'1000',expectedDepositBeforeWei:'100',maximumDepositAfterWei:'1100',
 gasLimit:'40000',maxFeePerGasWei:'2',maxPriorityFeePerGasWei:'1',maximumNetworkFeeWei:'90000'};
const approval=(payload=permit)=>({payload,signature:sign(null,baseGasFundingApprovalBytes(payload),keys.privateKey).toString('base64')});

function fixture(opts:{pending?:number;active?:boolean;changedDeposit?:boolean;senderCode?:string;currentDeposit?:number;secondDeposit?:number;
 fallbackFee?:number; alteredInput?:boolean; wrongLog?:boolean; time?:number; rotation?:boolean; ambiguous?:boolean;
 wrongFactory?:boolean; enabled?:boolean; configured?:boolean; openingAnchorChanged?:boolean; laterGovernance?:boolean;
 changedHistoricalRuntime?:boolean;fixedInitial?:boolean}={}){
 const runtime=opts.rotation?Buffer.from(JSON.stringify({schemaVersion:1,chainId:'8453',contracts:[
  ['rotation-controller',controller],['launch-authority',authority],['paymaster',paymaster],['entry-point',entry],['wallet-factory',factory],
  ...(opts.ambiguous?[['controller',addr(21)]]:[]),
 ].map(([role,address])=>({role,address,runtimeSha256:sha(Buffer.from('60','hex'))}))})):runtimeManifest;
 const target={...deployment,contractSetDigest:sha(runtime)};
 const initial=opts.rotation||opts.fixedInitial;
 const approved=initial?approval({...permit,contractSetDigest:target.contractSetDigest,expectedDepositBeforeWei:'0',maximumDepositAfterWei:'1000'}):approval();
 const opening=Buffer.from(JSON.stringify({status:'BASE_ROTATION_OPENING_EVIDENCE_ONLY',chainId:'8453',releaseDigest:target.releaseDigest,
  contractSetDigest:target.contractSetDigest,controller,launchApprovalsVerified:false,financialExecutionEnabled:false,treasuryFunded:false,
  checkpoint:{blockNumber:'18',blockHash:openingHash,timestamp:String(now/1000-40)}}));
 const reader=(sourceId:string):BaseTreasuryReader=>({sourceId,async request(method,params){
  if(method==='eth_chainId')return '0x2105';
  if(method==='eth_getBlockByNumber'){
   const included=params[0]==='0x13';
   if(params[0]==='0x12')return {number:'0x12',hash:opts.openingAnchorChanged?word(99n):openingHash,timestamp:hex(now/1000-40)};
   return {number:included?'0x13':'0x14',hash:included?includedHash:finalHash,
    timestamp:hex(included?opts.time??now/1000-30:now/1000-10)};
  }
  if(method==='eth_getCode'){
   if(opts.changedHistoricalRuntime&&params[0]===paymaster&&(params[1] as {blockHash:string}).blockHash===includedHash)return '0x61';
   return params[0]===sender?opts.senderCode??'0x':'0x60';
  }
  if(method==='eth_getTransactionCount'){
   assert.equal(params[0],sender);return hex(params[1]==='pending'?opts.pending??5:5);
  }
  if(method==='eth_call'){
   const {to,data}=params[0] as {to:string;data:string};
   const later=opts.laterGovernance&&(params[1] as {blockHash:string}).blockHash===finalHash;
   if(data==='0x3c2b3f54')return word(opts.active||later?1n:0n);
   if(data==='0x37935e27')return word(later?1n:0n);
   if(data==='0xc7dee18f')return word(opts.enabled||later?1n:0n);
   if(data==='0x7cc96380'||data==='0x011a423c')return word(opts.configured||later?1n:0n);
   if(data==='0xf4759746')return word(0n);
   if(data==='0x4b178bd3')return word(authority);
   if(data==='0x8da5cb5b')return word(authority);
   if(data==='0xb0d691fe')return word(entry);
   if(data==='0x16e4cbf9'&&to===factory)return word(opts.wrongFactory?addr(17):paymaster);
   if(data==='0xbc98cdec')return entryCodeHash;
   if(data==='0xd47f3d3e'&&to===factory)return pmCodeHash;
   if(data.startsWith('0x275aedd2'))return word(10n);
   if(data==='0xc399ec88'||to===entry)
    return word(sourceId==='second'&&opts.secondDeposit!==undefined?BigInt(opts.secondDeposit):
     opts.currentDeposit!==undefined?BigInt(opts.currentDeposit):initial?0n:opts.changedDeposit?101n:100n);
   throw Error('Unexpected test call');
  }
  if(method==='eth_getTransactionByHash')return {hash:txHash,blockHash:includedHash,blockNumber:'0x13',chainId:'0x2105',
   from:sender,to:paymaster,input:opts.alteredInput?'0x1234':'0xd0e30db0',value:hex(1000),nonce:'0x5',
   type:'0x2',accessList:[],gas:hex(40000),maxFeePerGas:'0x2',maxPriorityFeePerGas:'0x1'};
  assert.equal(method,'eth_getTransactionReceipt');
  const location={transactionHash:txHash,blockHash:includedHash,blockNumber:'0x13'};
  return {...location,status:'0x1',from:sender,to:paymaster,gasUsed:hex(30000),effectiveGasPrice:'0x2',l1Fee:hex(opts.fallbackFee??600),
   logs:[{...location,address:entry,logIndex:'0x4',removed:false,topics:[pointTopic,word(paymaster)],
    data:word(opts.wrongLog?1101n:initial?1000n:1100n)}]};
 }});
 return {approval:approved,trust,expectedTrustDigest,deployment:target,runtimeManifest:runtime,first:reader('first'),second:reader('second'),clock:()=>now,
  ...(opts.rotation?{rotationOpening:{bytes:opening,sha256:sha(opening)}}:{})};
}
test('draft fixes company, Base deposit, type-2 fee envelope and nonce and does not authorize spending',async()=>{
 const f=fixture(),d=await draftBaseGasTreasuryDeposit(f);
 assert.equal(d.status,'UNSIGNED_BASE_COMPANY_GAS_DEPOSIT');
 assert.deepEqual(d.transaction,{type:'2',from:sender,to:paymaster,data:'0xd0e30db0',valueWei:'1000',nonce:'5',
  accessList:[],gasLimit:'40000',maxFeePerGasWei:'2',maxPriorityFeePerGasWei:'1'});
 assert.equal(d.signed,false);assert.equal(d.submitted,false);assert.equal(d.networkFeeCapEnforcedOnChain,false);
 await assert.rejects(draftBaseGasTreasuryDeposit(fixture({active:true})),/inactive/);
 await assert.rejects(draftBaseGasTreasuryDeposit(fixture({changedDeposit:true})),/baseline/);
 await assert.rejects(draftBaseGasTreasuryDeposit(fixture({pending:6})),/nonce/);
 await assert.rejects(draftBaseGasTreasuryDeposit(fixture({senderCode:'0x60'})),/company EOA/);
 await assert.rejects(draftBaseGasTreasuryDeposit({...f,approval:{...f.approval,payload:{...permit,depositWei:'999'}}}),/signature/);
 await assert.rejects(draftBaseGasTreasuryDeposit({...f,deployment:{...deployment,releaseDigest:'d'.repeat(64)}}),/chosen production/);
 await assert.rejects(draftBaseGasTreasuryDeposit({...f,clock:()=>permit.expiresAt}),/outside its window/);
});
test('two-source finalized deposit matches exact signed intent and reconciles all observed Base fees',async()=>{
 const proof=(options:Parameters<typeof fixture>[0])=>verifyBaseGasTreasuryDeposit({...fixture(options),transactionHash:txHash,logIndex:'4'});
 const accepted=await proof({});
 assert.equal(accepted.entryPointDepositWei,'1100');
 assert.deepEqual(accepted.networkFees,{executionWei:'60000',l1Wei:'600',operatorWei:'10',totalWei:'60610'});
 assert.equal(accepted.ledgerPosted,false);
 await assert.rejects(proof({wrongLog:true}),/approved cumulative/);
 await assert.rejects(proof({alteredInput:true}),/exact funding approval/);
 await assert.rejects(proof({fallbackFee:30000}),/approved cap/);
 await assert.rejects(proof({time:now/1000-61}),/outside the authorized time/);
});
test('rotation funding needs the pinned empty opening and proves exact company ETH while sponsorship stays paused', async()=>{
 const f=fixture({rotation:true}),draft=await draftBaseGasTreasuryDeposit(f);
 assert.equal(draft.rotationGasOpening?.openingSha256,f.rotationOpening?.sha256);
 assert.equal(draft.rotationGasOpening?.walletFactory,factory);
 assert.equal(draft.rotationGasOpening?.depositWei,'0');
 assert.equal(draft.expectedDepositAfterWei,'1000');
 const verify=(opts:Parameters<typeof fixture>[0])=>verifyBaseGasTreasuryDeposit({...fixture({rotation:true,currentDeposit:1000,...opts}),
  transactionHash:txHash,logIndex:'4'});
 const observed=await verify({});
 assert.equal(observed.rotationGasOpening?.paymasterPaused,true);
 assert.deepEqual(observed.rotationGasOpening?.checkpoint,{blockNumber:'19',blockHash:includedHash});
 assert.deepEqual(await verify({laterGovernance:true}),observed);
 assert.equal(observed.rotationGasOpening?.depositWei,'1000');
 assert.equal(observed.rotationGasOpening?.hostedLedgerReconciled,false);
 assert.equal(observed.rotationGasOpening?.contractSetDigest,f.deployment.contractSetDigest);
 assert.equal(observed.ledgerPosted,false);assert.equal(observed.financialExecutionEnabled,false);
 const {rotationOpening,...missing}=f;
 await assert.rejects(draftBaseGasTreasuryDeposit(missing),/Pinned rotation opening evidence is required/);
 await assert.rejects(draftBaseGasTreasuryDeposit({...f,rotationOpening:{bytes:rotationOpening!.bytes,sha256:'c'.repeat(64)}}),/Pinned rotation opening/);
 await assert.rejects(draftBaseGasTreasuryDeposit(fixture({rotation:true,ambiguous:true})),/Ambiguous controller/);
 await assert.rejects(verify({enabled:true}),/must stay paused/);
 await assert.rejects(verify({active:true}),/must stay paused/);
 await assert.rejects(verify({configured:true}),/previously configured/);
 await assert.rejects(verify({wrongFactory:true}),/factory bindings differ/);
 await assert.rejects(verify({secondDeposit:1001}),/deposits do not match/);
 await assert.rejects(verify({openingAnchorChanged:true}),/checkpoint changed/);
 await assert.rejects(verify({changedHistoricalRuntime:true}),/Funding block runtime differs/);
 const unfunded=await prepareBaseCompanyGasAccounting({...fixture({rotation:true,currentDeposit:1000}),transactionHash:txHash,logIndex:'4'});
 assert.equal(unfunded.command.depositBeforeWei,'0');assert.equal(unfunded.command.depositAfterWei,'1000');
 assert.equal(unfunded.observation.rotationGasOpening?.controller,controller);assert.equal(unfunded.ledgerPosted,false);
});
test('treasury transport only reads the bound sender nonce and exact receipt/transaction hash',async()=>{
 let reads=0;
 const r=new HttpsBaseTreasuryReader({sourceId:'local',endpoint:'https://fixture.invalid'},{sender,transactionHash:txHash},
  async()=>{reads++;return Response.json({jsonrpc:'2.0',id:1,result:'0x5'});});
 await r.request('eth_getTransactionCount',[sender,'pending']);
 await r.request('eth_getTransactionByHash',[txHash]);
 await assert.rejects(r.request('eth_getTransactionCount',[controller,'pending']),/Unsupported/);
 await assert.rejects(r.request('eth_getTransactionCount',[sender,'latest']),/Unsupported/);
 await assert.rejects(r.request('eth_getTransactionReceipt',[word(8n)]),/Unsupported/);
 await assert.rejects(r.request('eth_sendRawTransaction' as never,['0x01']),/Unsupported/);
 assert.equal(reads,2);
});
test('hosted treasury staging proves the historical deposit after configuration and commits only exact receipts',async()=>{
 const funding={...fixture({fixedInitial:true,currentDeposit:1000,laterGovernance:true}),transactionHash:txHash,logIndex:'4'};
 const target:HostedBaseTreasuryTarget={account:'720232346199',region:'us-east-1',
  databaseHost:'orio-base-ledger-prod.fixture.us-east-1.rds.amazonaws.com',databaseResourceId:'db-FIXTURE100',
  releaseDigest:funding.deployment.releaseDigest,contractSetDigest:funding.deployment.contractSetDigest,
  firstProvider:'first',secondProvider:'second'};
 const queries:string[]=[];
 const session=(login:string,response:(sql:string,args?:string[])=>unknown)=>async()=>({
  query:(async(sql:string,args?:string[])=>{
   queries.push(sql);
   if(sql.startsWith('SELECT current_database'))return {rows:[{database:'orio_base_ledger',login,effective:login,tls:true,primary:true}]};
   if(['BEGIN','COMMIT','ROLLBACK'].includes(sql))return {command:sql,rows:[]};
   return {rows:[response(sql,args)]};
  }) as PoolClient['query'],
  release(){queries.push('release');},
 });
 const noConnect=async()=>{throw Error('Must verify before issuing a database connection');};
 await assert.rejects(stageHostedBaseTreasuryCredit(funding,{...target,secondProvider:'first'},noConnect),/Unbound/);
 await assert.rejects(stageHostedBaseTreasuryCredit({...funding,...fixture({fixedInitial:true,currentDeposit:1001})},target,noConnect),/deposit/);
 await assert.rejects(stageHostedBaseTreasuryCredit({...funding,...fixture({fixedInitial:true,currentDeposit:1000,active:true})},target,noConnect),/historical inactive/);
 await assert.rejects(stageHostedBaseTreasuryCredit(funding,target,session('other',()=>assert.fail('Wrong login received a command'))),/database session/);
 assert.deepEqual(queries.splice(-2),['ROLLBACK','release']);
 const staged=await stageHostedBaseTreasuryCredit(funding,target,session('orio_base_treasury_stage_worker',(sql,args)=>{
  assert.match(sql,/stage_hosted_base_company_credit/);
  const command=JSON.parse(args![0]!);
  assert.equal(command.contractSetDigest,target.contractSetDigest);
  assert.equal(command.depositBeforeWei,'0');
  assert.equal(command.depositWei,'1000');
  return {authorization_id:command.authorizationId};
 }));
 assert.equal(staged.ledgerPosted,false);
 assert.equal(staged.networkFeeWei,'60610');
 assert.deepEqual(queries.splice(-2),['COMMIT','release']);
 const receipt={status:'HOSTED_COMPANY_GAS_CREDIT_RECORDED',authorizationId:staged.authorizationId,
  evidenceDigest:staged.evidenceDigest,depositWei:staged.depositWei,companyNetworkFeeWei:staged.networkFeeWei,
  journalSequence:'1',financialExecutionEnabled:false};
 const writer=(value:typeof receipt)=>session('orio_base_treasury_credit_worker',sql=>{
  assert.match(sql,/apply_bound_base_company_credit\(\)/);
  return {receipt:value};
 });
 await assert.rejects(recordHostedBaseTreasuryCredit(staged,writer({...receipt,companyNetworkFeeWei:'1'})),/exact evidence/);
 assert.deepEqual(queries.splice(-2),['ROLLBACK','release']);
 assert.deepEqual(await recordHostedBaseTreasuryCredit(staged,writer(receipt)),receipt);
 assert.deepEqual(queries.splice(-2),['COMMIT','release']);
});
test('treasury runner requires exact pinned artifacts and the private IAM-enabled AWS instance',()=>{
 const draft={account:'720232346199',region:'us-east-1',databaseHost:'orio-base-ledger-prod.fixture.us-east-1.rds.amazonaws.com',
  databaseResourceId:'db-FIXTURE100',releaseDigest:'a'.repeat(64),contractSetDigest:'b'.repeat(64),
  firstProvider:'first.example',secondProvider:'second.example'};
 const bytes=Buffer.from(JSON.stringify(draft));
 const target=readHostedTreasuryTarget(bytes,sha(bytes));
 assert.deepEqual(target,draft);
 assert.throws(()=>readPinnedTreasuryArtifact(bytes,'0'.repeat(64)),/Untrusted/);
 const extra=Buffer.from(JSON.stringify({...draft,user:'orio_base_admin'}));
 assert.throws(()=>readHostedTreasuryTarget(extra,sha(extra)),/Invalid hosted/);
 const db={DBInstanceArn:'arn:aws:rds:us-east-1:720232346199:db:orio-base-ledger-prod',DbiResourceId:target.databaseResourceId,
  DBName:'orio_base_ledger',DBInstanceStatus:'available',Engine:'postgres',Endpoint:{Address:target.databaseHost,Port:5432},
  StorageEncrypted:true,PubliclyAccessible:false,IAMDatabaseAuthenticationEnabled:true};
 const lookup=(changes:Partial<typeof db>={},account:string=target.account,role='orio-base-treasury-stager')=>(...args:string[])=>{
  if(args[0]==='sts')return {Account:account,Arn:`arn:aws:sts::${account}:assumed-role/${role}/fixture`};
  assert.deepEqual(args,['rds','describe-db-instances','--db-instance-identifier','orio-base-ledger-prod']);
  return {DBInstances:[{...db,...changes}]};
 };
 verifyHostedTreasuryDatabase(target,treasuryStageLogin,lookup());
 verifyPrivateBaseLedgerDatabase(target,'orio_base_wallet_admission_worker',lookup({},target.account,'orio-base-wallet-admission-binder'));
 assert.throws(()=>verifyPrivateBaseLedgerDatabase(target,'orio_base_wallet_admission_worker',lookup()),/Unexpected private ledger AWS role/);
 verifyPrivateBaseLedgerDatabase(target,'orio_base_wallet_dispatch_worker',lookup({},target.account,'orio-base-wallet-dispatch-qualifier'));
 assert.throws(()=>verifyPrivateBaseLedgerDatabase(target,'orio_base_wallet_dispatch_worker',
  lookup({},target.account,'orio-base-wallet-admission-binder')),/Unexpected private ledger AWS role/);
 assert.throws(()=>verifyHostedTreasuryDatabase(target,treasuryStageLogin,lookup({},'710096437887')),/Unexpected private ledger AWS account/);
 assert.throws(()=>verifyHostedTreasuryDatabase(target,treasuryStageLogin,lookup({},target.account,'orio-base-treasury-poster')),/Unexpected private ledger AWS role/);
 for(const changes of [{PubliclyAccessible:true},{IAMDatabaseAuthenticationEnabled:false},{DbiResourceId:'db-OTHER100'}])
  assert.throws(()=>verifyHostedTreasuryDatabase(target,treasuryStageLogin,lookup(changes)),/Unexpected physical/);
 assert.throws(()=>hostedTreasuryConnection(target,treasuryStageLogin,Buffer.from('untrusted'),{}),/Invalid private ledger transport/);
});

test('liquidity recommendations are capped and suppressed if held ETH alone explains low availability or outcomes are uncertain',()=>{
 const low={availableWei:'50',heldWei:'100',depositWei:'150',uncertainReservations:0,
  lowWaterAvailableWei:'75',targetDepositWei:'150',maxAdvisoryTopUpWei:'20'};
 assert.equal(classifyBaseGasLiquidity(low).status,'LOW_AVAILABLE_NO_TOP_UP');
 const offer=classifyBaseGasLiquidity({...low,targetDepositWei:'200'});
 assert.equal(offer.advisoryTopUpWei,'20');
 assert.equal(offer.transferAuthorized,false);
 for(const state of [{uncertainReservations:1},{depositWei:'130'},{depositWei:'151'}]){
  const bad=classifyBaseGasLiquidity({...low,...state});
  assert.equal(bad.status,'RECONCILIATION_REQUIRED');
  assert.equal(bad.advisoryTopUpWei,null);
 }
 assert.throws(()=>classifyBaseGasLiquidity({...low,availableWei:'0.01'}),/Invalid treasury ETH amount/);
});

test('scoped company ETH credit records deposit and fee once, and does not touch prepayments or reserves',
 {skip:!process.env.ORIO_TEST_CONTAINER},async()=>{
 const url=new URL(process.env.ORIO_TEST_DATABASE_URL??'about:blank'),container=process.env.ORIO_TEST_CONTAINER??'';
 const docker=(...args:string[])=>execFileSync('docker',args,{encoding:'utf8'}).trim();
 const db='orio_base_treasury_qualification',login='orio_base_treasury_credit_worker',runtime='orio_local_treasury_test_runtime';
 if(!/^orio-control-test-[a-f0-9-]{36}$/.test(container)||url.hostname!=='127.0.0.1'||url.pathname!=='/orio_test'||
    docker('port',container,'5432')!==url.host||
    docker('inspect','--format','{{range .Mounts}}{{.Type}} {{.Destination}}{{end}}',container)!=='tmpfs /var/lib/postgresql/data')
  throw Error('Use isolated PostgreSQL container');
 const root=new Pool({connectionString:url.href});
 let made=false,admin:Pool|undefined,worker:Pool|undefined;
 try{
  const sql=await readFile(new URL('../pending-migrations/027_base_company_treasury_local_credit.sql',import.meta.url),'utf8');
  const rejected=await root.connect();
  try{await assert.rejects(rejected.query(sql),/disposable qualification database/);}
  finally{try{await rejected.query('ROLLBACK');}finally{rejected.release();}}
  await root.query('CREATE DATABASE '+db);made=true;
  const local=new URL(url);local.pathname='/'+db;
  admin=new Pool({connectionString:local.href});
  const migrations=new URL('../migrations/',import.meta.url);
  for(const f of(await readdir(migrations)).filter(f=>/^\d{3}_.+\.sql$/.test(f)).sort())
   await admin.query((await readFile(new URL(f,migrations),'utf8')).replaceAll('orio_ledger_runtime',runtime));
  await admin.query(sql);
  await admin.query(`CREATE ROLE ${login} LOGIN PASSWORD 'disposable-company-gas-credit-fixture';
   GRANT orio_base_treasury_credit TO ${login};
   REVOKE CONNECT,TEMPORARY ON DATABASE ${db} FROM PUBLIC;
   GRANT CONNECT ON DATABASE ${db} TO ${login}`);
  const scoped=new URL(local);scoped.username=login;scoped.password='disposable-company-gas-credit-fixture';
  worker=new Pool({connectionString:scoped.href,max:2});
  const invoke='SELECT orio_gas.apply_bound_base_company_credit() AS receipt';
  await assert.rejects(worker.query(invoke),/No staged/);
  const prepared=await prepareBaseCompanyGasAccounting({...fixture(),transactionHash:txHash,logIndex:'4'});
  assert.equal(prepared.ledgerPosted,false);
  const c=prepared.command;
  await admin.query('INSERT INTO orio_gas.base_company_credit_commands VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
   [c.login,c.authorizationId,c.authorizationDigest,c.receiptRef,c.evidenceDigest,c.depositWei,c.depositBeforeWei,
    c.depositAfterWei,c.executionFeeWei,c.l1FeeWei,c.operatorFeeWei]);
  for(const q of ["SELECT orio_gas.apply_bound_base_company_credit('arbitrary')",
    'SELECT * FROM orio_gas.base_company_credit_commands','SELECT * FROM orio_ledger.balances',
    "SELECT orio_ledger.post_journal('foreign','foreign','foreign','[]')"])
   await assert.rejects(worker.query(q),/permission denied|does not exist/);
  await assert.rejects(worker.query(invoke),/opening balance changed/);
  const ledger=new ControlLedger(admin),asset='native:8453:ETH',available='gas_eth_available_8453',
   capital='gas_company_contributed_capital_8453', expense='gas_company_setup_expense_8453';
  await ledger.createAccount({id:available,asset,normalSide:'debit',allowNegative:false});
  await ledger.createAccount({id:capital,asset,normalSide:'credit',allowNegative:false});
  await ledger.post({idempotencyKey:'synthetic-opening',externalRef:'synthetic-opening',description:'Prior isolated company gas account only',
   postings:[{accountId:available,side:'debit',units:'100'},{accountId:capital,side:'credit',units:'100'}]});
  const initial=await ledger.verify();
  for(const setup of [
   {sql:"INSERT INTO orio_settlement.receipt_claims VALUES($1,'conversion','unrelated-previous-claim')",
    args:[c.receiptRef],error:/duplicate key/},
   {sql:`INSERT INTO orio_gas.reservations VALUES('simulated-existing-use','{"chainId":"8453"}',repeat('d',64),1)`,
    args:[],error:/after Base gas reservations/},
  ]){
   const probe=await admin.connect();
   try{
    await probe.query('BEGIN');
    await probe.query(setup.sql,setup.args);
    await probe.query('SET LOCAL SESSION AUTHORIZATION '+login);
    await assert.rejects(probe.query(invoke),setup.error);
   }finally{try{await probe.query('ROLLBACK');}finally{probe.release();}}
  }
  await admin.query(`CREATE FUNCTION public.reject_company_gas_credit() RETURNS trigger LANGUAGE plpgsql
   AS $$ BEGIN RAISE EXCEPTION 'injected credit receipt failure'; END $$;
   CREATE TRIGGER reject_company_gas_credit BEFORE INSERT ON orio_gas.base_company_credit_receipts
   FOR EACH ROW EXECUTE FUNCTION public.reject_company_gas_credit()`);
  await assert.rejects(worker.query(invoke),/injected credit receipt failure/);
  assert.deepEqual(await ledger.verify(initial.head),initial);
  assert.equal((await admin.query('SELECT 1 FROM orio_settlement.receipt_claims WHERE external_ref=$1',[c.receiptRef])).rowCount,0);
  await admin.query(`DROP TRIGGER reject_company_gas_credit ON orio_gas.base_company_credit_receipts;
   DROP FUNCTION public.reject_company_gas_credit()`);
  const [a,b]=await Promise.all([worker.query(invoke),worker.query(invoke)]),receipt=a.rows[0].receipt;
  assert.deepEqual(b.rows[0].receipt,receipt);
  assert.equal(receipt.journalSequence,'2');
  assert.equal(receipt.companyNetworkFeeWei,'60610');
  assert.equal(receipt.financialExecutionEnabled,false);
  assert.equal((await admin.query('SELECT * FROM orio_gas.base_company_credit_receipts')).rowCount,1);
  assert.deepEqual(Object.fromEntries((await ledger.balances()).map(x=>[x.id,x.units])),
   {[available]:'1100',[capital]:'61710',[expense]:'60610'});
  assert.equal((await ledger.verify(initial.head)).ok,true);
  const owner=await admin.connect();
  try{
   const reconcile=(opts:Parameters<typeof fixture>[0])=>
    reconcileLocalBaseGasTreasuryOpening(owner,{...fixture(opts),transactionHash:txHash,logIndex:'4'});
   const reconciled=await reconcile({currentDeposit:1100});
   assert.equal(reconciled.status,'LOCAL_COMPANY_GAS_OPENING_RECONCILED');
   assert.equal(reconciled.availableWei,'1100');
   assert.equal(reconciled.heldWei,'0');
   assert.equal(reconciled.productionEvidence,false);
   assert.deepEqual(reconciled.ledgerHead,(await ledger.verify()).head);
   await assert.rejects(reconcile({currentDeposit:1100,secondDeposit:1101}),/paused opening baseline/);
   await assert.rejects(reconcile({currentDeposit:1100,active:true}),/paused opening baseline/);
   await ledger.post({idempotencyKey:'simulated-mismatched-opening',externalRef:'simulated-mismatched-opening',
    description:'Isolated excess ledger gas',postings:[{accountId:available,side:'debit',units:'1'},
     {accountId:capital,side:'credit',units:'1'}]});
   await assert.rejects(reconcile({currentDeposit:1100}),/unmatched or held ETH/);
   await ledger.post({idempotencyKey:'simulated-compensating-opening',externalRef:'simulated-compensating-opening',
    description:'Compensating fixture journal',postings:[{accountId:available,side:'credit',units:'1'},
     {accountId:capital,side:'debit',units:'1'}]});
   assert.equal((await reconcile({currentDeposit:1100})).availableWei,'1100');
   const f=fixture({currentDeposit:1100});
   const policy=Buffer.from(JSON.stringify({schemaVersion:1,chainId:'8453',contractSetDigest:deployment.contractSetDigest,
    paymaster,lowWaterAvailableWei:'1080',targetDepositWei:'1250',maxAdvisoryTopUpWei:'100',maximumFinalizedAgeSeconds:30}));
   const observe=(currentDeposit=1100,expectedPolicySha256=sha(policy),time=now)=>{
    const source=fixture({currentDeposit});
    return observeLocalBaseGasLiquidity(owner,{contractSetDigest:deployment.contractSetDigest,runtimeManifest,
     policyBytes:policy,expectedPolicySha256,first:source.first,second:source.second,clock:()=>time});
   };
   assert.equal((await observe()).status,'ABOVE_LOW_WATER');
   await assert.rejects(observe(1100,'f'.repeat(64)),/independently pinned/);
   await assert.rejects(observe(1100,sha(policy),now+31000),/observation expired/);
   const heldAt=Date.now(),evidence='e'.repeat(64),t=(ms:number)=>new Date(ms).toISOString();
   const quote=quoteGas({transactionId:'fixture-held-gas',ownerRef:'fixture-user',chainId:'8453',action:'TRANSFER',
    actionDigest:evidence,paymentAsset:'USDC_FIXTURE',paymentKind:'STABLECOIN',paymentMethod:'PREPAID',
    rate:{unitsNumerator:'1',weiDenominator:'1',evidenceDigest:evidence},estimatedAt:t(heldAt-1000),expiresAt:t(heldAt+120000),
    operations:[{operationId:'transfer',callDigest:evidence,executionGasLimit:'20',maxFeePerGasWei:'2',
     l1DataFeeCapWei:'3',otherNetworkFeeCapWei:'1'}]},t(heldAt));
   const accounts=gasAccounts(quote);
   await ledger.createAccount({id:accounts.prepaid,asset:quote.paymentAsset,normalSide:'credit',allowNegative:false});
   await ledger.createAccount({id:'fixture_usdc_cash',asset:quote.paymentAsset,normalSide:'debit',allowNegative:false});
   await ledger.post({idempotencyKey:'simulated-user-gas-prepayment',externalRef:'simulated-user-gas-prepayment',
    description:'Isolated test prepayment',postings:[{accountId:'fixture_usdc_cash',side:'debit',units:'100'},
     {accountId:accounts.prepaid,side:'credit',units:'100'}]});
   const controls=new GasControls(admin);
   await controls.reserve(quote,{ownerRef:quote.ownerRef,quoteDigest:quote.digest,actionDigest:quote.actionDigest,
    maximumPaymentUnits:quote.maximumPaymentUnits,authorizationDigest:evidence});
   const availableReport=await observe();
   assert.equal(availableReport.status,'LOW_WATER_REPLENISHMENT_REVIEW');
   assert.equal(availableReport.bookAvailableWei,'1056');
   assert.equal(availableReport.heldWei,'44');
   assert.equal(availableReport.advisoryTopUpWei,'100');
   assert.equal(availableReport.fundingEvidenceDigest,c.evidenceDigest);
   assert.equal(availableReport.productionEvidence,false);
   assert.equal(availableReport.transferAuthorized,false);
   await controls.prepare(quote.transactionId,'transfer','eip155:8453:reservation:'+'a'.repeat(64),evidence);
   const blocked=await observe();
   assert.equal(blocked.status,'RECONCILIATION_REQUIRED');
   assert.equal(blocked.uncertainReservations,1);
   assert.equal(blocked.advisoryTopUpWei,null);
   assert.equal((await observe(1099)).netUnreconciledWei,'-1');
   await assert.rejects(reconcile({currentDeposit:1100}),/reservations prevent opening certification/);
  }finally{owner.release();}
 }finally{
  await Promise.all([worker?.end(),admin?.end()]);
  try{
   if(made){
    for(let i=0;;i++){
     try{await root.query('DROP DATABASE '+db);break;}
     catch(error){if((error as {code?:string}).code!=='55006'||i===9)throw error;await setTimeout(100);}
    }
    await root.query('DROP ROLE IF EXISTS '+login+',orio_base_treasury_credit,'+runtime);
   }
  }finally{await root.end();}
 }
});

test('rotation opening ties the exact first company deposit to one all-ETH journal without touching customer accounts',
 {skip:!process.env.ORIO_TEST_CONTAINER},async()=>{
 const url=new URL(process.env.ORIO_TEST_DATABASE_URL??'about:blank'),container=process.env.ORIO_TEST_CONTAINER??'';
 const docker=(...args:string[])=>execFileSync('docker',args,{encoding:'utf8'}).trim();
 const db='orio_base_treasury_qualification',login='orio_base_treasury_credit_worker',runtime='orio_local_treasury_test_runtime';
 if(!/^orio-control-test-[a-f0-9-]{36}$/.test(container)||url.hostname!=='127.0.0.1'||url.pathname!=='/orio_test'||
    docker('port',container,'5432')!==url.host||
    docker('inspect','--format','{{range .Mounts}}{{.Type}} {{.Destination}}{{end}}',container)!=='tmpfs /var/lib/postgresql/data')
  throw Error('Use isolated PostgreSQL container');
 const root=new Pool({connectionString:url.href});
 let made=false,admin:Pool|undefined,worker:Pool|undefined;
 try{
  await root.query('CREATE DATABASE '+db);made=true;
  const local=new URL(url);local.pathname='/'+db;
  admin=new Pool({connectionString:local.href});
  const migrations=new URL('../migrations/',import.meta.url);
  for(const f of(await readdir(migrations)).filter(f=>/^\d{3}_.+\.sql$/.test(f)).sort())
   await admin.query((await readFile(new URL(f,migrations),'utf8')).replaceAll('orio_ledger_runtime',runtime));
  await admin.query(await readFile(new URL('../pending-migrations/027_base_company_treasury_local_credit.sql',import.meta.url),'utf8'));
  await admin.query(`CREATE ROLE ${login} LOGIN PASSWORD 'disposable-company-gas-credit-fixture';
   GRANT orio_base_treasury_credit TO ${login}; REVOKE CONNECT,TEMPORARY ON DATABASE ${db} FROM PUBLIC;
   GRANT CONNECT ON DATABASE ${db} TO ${login}`);
  const scoped=new URL(local);scoped.username=login;scoped.password='disposable-company-gas-credit-fixture';
  worker=new Pool({connectionString:scoped.href,max:2});
  const ledger=new ControlLedger(admin),customerAsset='erc20:8453:fixture-usdc';
  const prepaid=gasAccounts({ownerRef:'rotation-fixture-user',paymentAsset:customerAsset,chainId:'8453',transactionId:'rotation-fixture'}).prepaid;
  const customer=[{id:'fixture_rotation_reserve_cash',normalSide:'debit' as const,units:'50'},
   {id:'fixture_rotation_backing',normalSide:'credit' as const,units:'50'},
   {id:'fixture_rotation_prepay_cash',normalSide:'debit' as const,units:'9'},{id:prepaid,normalSide:'credit' as const,units:'9'}];
  for(const {id,normalSide} of customer)await ledger.createAccount({id,asset:customerAsset,normalSide,allowNegative:false});
  await ledger.post({idempotencyKey:'rotation-fixture-opening',externalRef:'rotation-fixture-opening',
   description:'Synthetic unrelated customer ledger assets',postings:customer.map(({id,normalSide,units})=>({accountId:id,side:normalSide,units}))});
  const input={...fixture({rotation:true,currentDeposit:1000}),transactionHash:txHash,logIndex:'4'};
  const {command:c}=await prepareBaseCompanyGasAccounting(input),owner=await admin.connect();
  try{
   await assert.rejects(reconcileLocalBaseGasTreasuryOpening(owner,input),/exact company gas credit/);
   await admin.query('INSERT INTO orio_gas.base_company_credit_commands VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
    [c.login,c.authorizationId,c.authorizationDigest,c.receiptRef,c.evidenceDigest,c.depositWei,c.depositBeforeWei,
     c.depositAfterWei,c.executionFeeWei,c.l1FeeWei,c.operatorFeeWei]);
   const run=()=>worker!.query('SELECT orio_gas.apply_bound_base_company_credit() AS receipt').then(r=>r.rows[0].receipt);
   const [a,b]=await Promise.all([run(),run()]);assert.deepEqual(a,b);
   const report=await reconcileLocalBaseGasTreasuryOpening(owner,input);
   assert.equal(report.availableWei,'1000');assert.equal(report.companyNetworkFeeWei,'60610');
   assert.equal(report.rotationOpening?.openingSha256,input.rotationOpening?.sha256);
   assert.equal(report.rotationOpening?.localLedgerReconciled,true);assert.equal(report.rotationOpening?.hostedLedgerReconciled,false);
   assert.equal(report.productionEvidence,false);assert.deepEqual(await reconcileLocalBaseGasTreasuryOpening(owner,input),report);
   await assert.rejects(reconcileLocalBaseGasTreasuryOpening(owner,{...input,...fixture({rotation:true,currentDeposit:1000,laterGovernance:true})}),/paused opening baseline/);
   const balances=new Map((await ledger.balances()).map(row=>[row.id,row.units]));
   for(const account of customer)assert.equal(balances.get(account.id),account.units);
   await ledger.createAccount({id:'rotation_fixture_extra_eth',asset:'native:8453:ETH',normalSide:'debit',allowNegative:false});
   await ledger.post({idempotencyKey:'rotation-extra-company-capital',externalRef:'rotation-extra-company-capital',
    description:'Simulated unrelated native company credit',postings:[
     {accountId:'rotation_fixture_extra_eth',side:'debit',units:'1'},
     {accountId:'gas_company_contributed_capital_8453',side:'credit',units:'1'}]});
   await assert.rejects(reconcileLocalBaseGasTreasuryOpening(owner,input),/first-deposit company capital/);
  }finally{owner.release();}
 }finally{
  await Promise.all([worker?.end(),admin?.end()]);
  try{
   if(made){
    for(let i=0;;i++){
     try{await root.query('DROP DATABASE '+db);break;}
     catch(error){if((error as {code?:string}).code!=='55006'||i===9)throw error;await setTimeout(100);}
    }
    await root.query('DROP ROLE IF EXISTS '+login+',orio_base_treasury_credit,'+runtime);
   }
  }finally{await root.end();}
 }
});
