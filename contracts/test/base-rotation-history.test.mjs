import test from 'node:test';
import assert from 'node:assert/strict';
import {Interface,id} from 'ethers';
import {observeBaseRotationHistory} from '../sdk/base-rotation-history.mjs';
import {HttpsBaseRotationHistoryReader} from '../../services/control-foundation/src/chain-rpc.ts';
import {gasDigest} from '../../services/control-foundation/src/gas-policy.ts';

const a=n=>'0x'+n.toString(16).padStart(40,'0');
const h=n=>'0x'+n.toString(16);
const blockHash=n=>id('fixture block '+n);
const controller=a(1),currency=a(2),previous=a(3),replacement=a(4),oldBook=a(5),newBook=a(6);
const wallet=a(7),route=a(8),rotateTx=id('fixture rotation transaction');
const abi=new Interface([
 'event MasterReplaced(uint256 indexed generation,address indexed previous,address indexed replacement,address oldClaims,address replacementClaims,address route,uint256 outgoing,uint256 received,uint256 pretradeUsd54,uint256 replacementUsd54)',
 'event AutonomousCheckpoint(uint256 indexed version,uint8 indexed kind,bytes32 indexed operationId,bytes state)',
 'event Transfer(address indexed from,address indexed to,uint256 value)',
 'event PayoutClaimed(address indexed recipient,uint256 units)',
]);
const log=(height,index,address,evt,fields,tx=id(height+':'+index))=>({
 address,blockNumber:h(height),blockHash:blockHash(height),logIndex:h(index),transactionHash:tx,removed:false,
 ...abi.encodeEventLog(abi.getEvent(evt),fields),
});
const data=[
 log(10,6,controller,'MasterReplaced',[1,previous,replacement,oldBook,newBook,route,100,101,100,101],rotateTx),
 log(10,7,controller,'AutonomousCheckpoint',[8,5,'0x'+'1'.padStart(64,'0'),'0x'],rotateTx),
 log(10,8,oldBook,'PayoutClaimed',[wallet,12]),
 log(11,0,currency,'Transfer',[wallet,a(9),13]),
 log(11,1,controller,'AutonomousCheckpoint',[9,6,id('retired company delivery'),'0x']),
 log(11,2,newBook,'PayoutClaimed',[wallet,14]),
];
const proof={chainId:'8453',controller,blockNumber:'10',blockHash:blockHash(10),rotationLogIndex:'6',checkpointLogIndex:'7',
 oldClaims:oldBook,newClaims:newBook,oldAsset:previous,newAsset:replacement,version:'8',transactionHash:rotateTx,
 outgoing:'100',received:'101'};
const rotation={...proof,status:'FINALIZED_BASE_ROTATION_RECEIPT_OBSERVED',digest:gasDigest(proof),
 ledgerPosted:false,financialExecutionEnabled:false};
const state={status:'BASE_ROTATION_STATE_OBSERVED_ONLY',chainId:'8453',generation:'1',controller,currency,stateVersion:'9',
 books:[{address:oldBook,asset:previous},{address:newBook,asset:replacement}],runtime:{blockNumber:'11',blockHash:blockHash(11)}};
const fixture={state,rotation,cursor:{blockNumber:'10',blockHash:blockHash(10),logIndex:'3',generation:'0',version:'7'},
 endBlock:'11',first:{sourceId:'one',endpoint:'https://one.example/'},second:{sourceId:'two',endpoint:'https://two.example/'}};
const source=(change=(name,rows)=>rows)=>(config,groups)=>new HttpsBaseRotationHistoryReader(config,groups,async(url,request)=>{
 const {method,params}=JSON.parse(request.body);
 let result;
 if(method==='eth_chainId')result='0x2105';
 else if(method==='eth_getBlockByNumber'){
  const number=params[0]==='finalized'?11:Number(BigInt(params[0]));
  result={number:h(number),hash:blockHash(number)};
 }else{
  assert.equal(method,'eth_getLogs');
  const [filter]=params;
  assert.deepEqual(Object.keys(filter).sort(),['address','fromBlock','toBlock','topics']);
  assert.ok([controller,currency,oldBook,newBook].includes(filter.address));
  const height=entry=>BigInt(entry.blockNumber);
  result=change(config.sourceId,structuredClone(data)).filter(row=>row.address===filter.address&&
   height(row)>=BigInt(filter.fromBlock)&&height(row)<=BigInt(filter.toBlock)&&filter.topics[0].includes(row.topics[0]));
 }
 return Response.json({jsonrpc:'2.0',id:1,result});
});

test('bounded history crosses rotation and retains old and new payouts on their own generations',async()=>{
 const result=await observeBaseRotationHistory(fixture,source());
 assert.deepEqual(result.events.map(e=>[e.kind,e.generation]),[
  ['MasterReplaced','0'],['CHECKPOINT_5','1'],['PayoutClaimed','0'],['Transfer','1'],['CHECKPOINT_6','1'],['PayoutClaimed','1']]);
 assert.equal(result.through.version,'9');
 assert.equal(result.cursorPersisted,false);
 const after=await observeBaseRotationHistory({...fixture,cursor:{...fixture.cursor,logIndex:'7',generation:'1',version:'8'}},source());
 assert.deepEqual(after.events,result.events.slice(2));
});
test('history rejects a missing checkpoint, provider disagreement and premature replacement payouts',async()=>{
 await assert.rejects(observeBaseRotationHistory(fixture,source((_,rows)=>rows.filter(row=>row.logIndex!=='0x7'))),/checkpoint sequence/);
 await assert.rejects(observeBaseRotationHistory(fixture,source((id,rows)=>id==='two'?rows.filter(row=>row.address!==oldBook):rows)),/providers disagree/);
 await assert.rejects(observeBaseRotationHistory(fixture,source((_,rows)=>
  [...rows,log(10,5,newBook,'PayoutClaimed',[wallet,6])])),/precedes finalized rotation/);
 await assert.rejects(observeBaseRotationHistory(fixture,source((_,rows)=>[...rows,rows[0]])),/Duplicate/);
 await assert.rejects(observeBaseRotationHistory({...fixture,cursor:{...fixture.cursor,generation:'1'}},source()),/Incompatible/);
});
