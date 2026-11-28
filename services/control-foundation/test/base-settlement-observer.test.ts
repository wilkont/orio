import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { Pool } from 'pg';
import { observeBaseSettlement } from '../src/base-settlement-observer.ts';
import type { BaseSettlementReader } from '../src/base-settlement-observer.ts';
import { AutonomousSettlement } from '../src/autonomous-settlement.ts';
import { autonomousTopics } from '../src/finalized-autonomous.ts';
import type { AutonomousDeployment } from '../src/finalized-autonomous.ts';

const sha=(value:Buffer)=>createHash('sha256').update(value).digest('hex');
const hash=(n:number)=>'0x'+n.toString(16).padStart(64,'0');
const address=(n:number)=>'0x'+n.toString(16).padStart(40,'0');
const quantity=(n:number)=>'0x'+n.toString(16);
const addrWord=(a:string)=>'0x'+'0'.repeat(24)+a.slice(2);
const deployment:AutonomousDeployment={id:'base-production-candidate',chainId:'8453',deploymentBlock:'10',
 controller:address(1),currency:address(2),vault:address(3),claims:address(4),companyRecipient:address(5),
 master:'0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',masterDecimals:6};
const authority=address(6);
const activation={transactionHash:hash(20),logIndex:'2',approvalSetDigest:hash(22),operationId:hash(23),
 timelockLogIndex:'3',authorizationExpiresAt:'950'};
const receipt={action:'payout' as const,transactionHash:hash(21),logIndex:'4'};
const bindings=new Map([['0x3c2b3f54',activation.approvalSetDigest],['0x4b178bd3',addrWord(authority)],['0x8bc2d690',addrWord(deployment.companyRecipient)],
 ['0xee97f7f3',addrWord(deployment.master)],['0xe5a6b10f',addrWord(deployment.currency)],
 ['0xfbfa77cf',addrWord(deployment.vault)],['0xa247bc32',addrWord(deployment.claims)]]);
const runtimeManifest=Buffer.from(JSON.stringify({schemaVersion:1,chainId:'8453',contracts:
 Object.entries({'controller':deployment.controller,'currency':deployment.currency,'reserve-vault':deployment.vault,
 'withdrawal-claims':deployment.claims,'master':deployment.master,'launch-authority':authority}).map(([role,address])=>({role,address,runtimeSha256:sha(Buffer.from('60','hex'))}))}));

function fixture(opts:{expiry?:number;payoutBlock?:number;differentUnits?:boolean;wrongCommitment?:boolean;
 badOperation?:boolean;badExecutionData?:boolean;wrongExpiry?:boolean;incomplete?:boolean}={}){
 const expiry=opts.expiry??950,expiryWord=hash(expiry);
 const reader=(sourceId:string):BaseSettlementReader=>({sourceId,async request(method,params){
  if(method==='eth_chainId')return '0x2105';
  if(method==='eth_getBlockByNumber'){
   const n=params[0]==='finalized'?15:Number(BigInt(String(params[0])));
   return {number:quantity(n),hash:hash(n),timestamp:quantity(900+n)};
  }
  if(method==='eth_getCode')return '0x60';
  if(method==='eth_call'){
   assert.deepEqual(params[1],{blockHash:hash(15),requireCanonical:true});
   const call=params[0] as {to:string;data:string};
   if(call.to===authority){
    assert.equal(call.data,'0x7958004c'+activation.operationId.slice(2));
    return hash(opts.incomplete?2:3);
   }
   assert.equal(call.to,deployment.controller);
   return opts.wrongCommitment&&call.data==='0x3c2b3f54'?hash(666):bindings.get(call.data);
  }
  assert.equal(method,'eth_getTransactionReceipt');
  const tx=params[0],isLaunch=tx===activation.transactionHash,n=isLaunch?11:opts.payoutBlock??12;
  const identity={transactionHash:tx,blockNumber:quantity(n),blockHash:hash(n)};
  const log=(i:number,address:string,topics:string[],data:string)=>({...identity,logIndex:quantity(i),address,topics,data,removed:false});
  const units=hash(opts.differentUnits&&sourceId==='second'?101:100),recipient=addrWord(address(50));
  const payload='f5a8fbfb'+activation.approvalSetDigest.slice(2)+expiryWord.slice(2);
  const executionData=addrWord(deployment.controller)+[opts.badExecutionData?1:0,96,68].map(n=>hash(n).slice(2)).join('')+payload.padEnd(192,'0');
  return {...identity,status:'0x1',logs:isLaunch?
   [log(2,deployment.controller,['0x5926150a0070f9d523bfbd0d8ad9be3d6806e99f6636adbc8e05ec4828593a9b',activation.approvalSetDigest],
    opts.wrongExpiry?hash(expiry+1):expiryWord),log(3,authority,['0xc2617efa69bab66782fa219543714338489c4e9e178271560a91b82c3f612b58',
     opts.badOperation?hash(52):activation.operationId,hash(0)],executionData)]:
   [log(3,deployment.master,[autonomousTopics.transfer,addrWord(deployment.claims),recipient],units),
    log(4,deployment.claims,[autonomousTopics.claim,recipient],units)]};
 }});
 return {deployment,contractSetDigest:sha(runtimeManifest),runtimeManifest,activation:{...activation,authorizationExpiresAt:String(expiry)},receipt,
  first:reader('first'),second:reader('second'),nowSeconds:940};
}

test('verifies both finalized launch and Base payout while exposing no customer wallet data and posting nothing',async()=>{
 const result=await observeBaseSettlement(fixture());
 assert.equal(result.status,'VERIFIED_FINALIZED_SETTLEMENT_OBSERVATION');
 assert.equal(result.activation.blockNumber,'11');
 assert.equal(result.activation.operationId,activation.operationId);
 assert.equal(result.receipt.blockNumber,'12');
 assert.equal(result.ledgerPosted,false);
 assert.equal(result.receipt.transactionHash,receipt.transactionHash);
 assert.equal(JSON.stringify(result).includes(address(50)),false);
});
test('rejects stale activation, wrong release commitment, pre-activation and disputed payouts',async()=>{
 for(const [options,message] of [
  [{expiry:911},/event time/],[{wrongCommitment:true},/commitment/],
  [{badOperation:true},/exact approved activation/],[{badExecutionData:true},/exact approved activation/],
  [{wrongExpiry:true},/approved release digest/],[{incomplete:true},/finalized as done/],
  [{payoutBlock:10},/envelope/],[{differentUnits:true},/disagree/],[{payoutBlock:16},/not finalized/],
 ] as const)await assert.rejects(observeBaseSettlement(fixture(options)),message);
 const f=fixture();
 await assert.rejects(observeBaseSettlement({...f,deployment:{...deployment,claims:address(99)}}),/manifest/);
});
test('allowing Base receipt observations does not allow the database writer to start on mainnet',()=>{
 const f=fixture(),unused={} as Pool;
 for(const role of ['maintenance','scoped'] as const)
  assert.throws(()=>new AutonomousSettlement(unused,f.first,f.second,f.deployment,role),/mainnet database writes are disabled/);
});
