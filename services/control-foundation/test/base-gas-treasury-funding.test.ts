import assert from 'node:assert/strict';
import { createHash,generateKeyPairSync,sign } from 'node:crypto';
import test from 'node:test';
import { HttpsBaseTreasuryReader } from '../src/chain-rpc.ts';
import type { BaseTreasuryReader } from '../src/chain-rpc.ts';
import { baseGasFundingApprovalBytes,draftBaseGasTreasuryDeposit,verifyBaseGasTreasuryDeposit } from '../src/base-gas-treasury-funding.ts';
import type { BaseGasFundingPermit } from '../src/base-gas-treasury-funding.ts';
import type { Deployment } from '../src/release.ts';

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

function fixture(opts:{pending?:number;active?:boolean;changedDeposit?:boolean;senderCode?:string;
 fallbackFee?:number; alteredInput?:boolean; wrongLog?:boolean; time?:number}={}){
 const reader=(sourceId:string):BaseTreasuryReader=>({sourceId,async request(method,params){
  if(method==='eth_chainId')return '0x2105';
  if(method==='eth_getBlockByNumber'){
   const included=params[0]==='0x13';
   return {number:included?'0x13':'0x14',hash:included?includedHash:finalHash,
    timestamp:hex(included?opts.time??now/1000-30:now/1000-10)};
  }
  if(method==='eth_getCode')return params[0]===sender?opts.senderCode??'0x':'0x60';
  if(method==='eth_getTransactionCount'){
   assert.equal(params[0],sender);return hex(params[1]==='pending'?opts.pending??5:5);
  }
  if(method==='eth_call'){
   const {to,data}=params[0] as {to:string;data:string};
   if(data==='0x3c2b3f54')return word(opts.active?1n:0n);
   if(data==='0xc7dee18f')return word(0n);
   if(data==='0x8da5cb5b')return word(authority);
   if(data==='0xb0d691fe')return word(entry);
   if(data.startsWith('0x275aedd2'))return word(10n);
   if(data==='0xc399ec88'||to===entry)return word(opts.changedDeposit?101n:100n);
   throw Error('Unexpected test call');
  }
  if(method==='eth_getTransactionByHash')return {hash:txHash,blockHash:includedHash,blockNumber:'0x13',chainId:'0x2105',
   from:sender,to:paymaster,input:opts.alteredInput?'0x1234':'0xd0e30db0',value:hex(1000),nonce:'0x5',
   type:'0x2',accessList:[],gas:hex(40000),maxFeePerGas:'0x2',maxPriorityFeePerGas:'0x1'};
  assert.equal(method,'eth_getTransactionReceipt');
  const location={transactionHash:txHash,blockHash:includedHash,blockNumber:'0x13'};
  return {...location,status:'0x1',from:sender,to:paymaster,gasUsed:hex(30000),effectiveGasPrice:'0x2',l1Fee:hex(opts.fallbackFee??600),
   logs:[{...location,address:entry,logIndex:'0x4',removed:false,topics:[pointTopic,word(paymaster)],
    data:word(opts.wrongLog?1101n:1100n)}]};
 }});
 return {approval:approval(),trust,expectedTrustDigest,deployment,runtimeManifest,first:reader('first'),second:reader('second'),clock:()=>now};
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
