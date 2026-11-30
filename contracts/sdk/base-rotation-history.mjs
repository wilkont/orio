import {Interface} from 'ethers';
import {chainAddress,chainHash,chainObject,chainQuantity} from '../../services/control-foundation/src/chain-evidence.ts';
import {HttpsBaseRotationHistoryReader} from '../../services/control-foundation/src/chain-rpc.ts';
import {gasDigest} from '../../services/control-foundation/src/gas-policy.ts';

const abi=new Interface([
 'event MasterReplaced(uint256 indexed generation,address indexed previous,address indexed replacement,address oldClaims,address replacementClaims,address route,uint256 outgoing,uint256 received,uint256 pretradeUsd54,uint256 replacementUsd54)',
 'event AutonomousCheckpoint(uint256 indexed version,uint8 indexed kind,bytes32 indexed operationId,bytes state)',
 'event Transfer(address indexed from,address indexed to,uint256 value)',
 'event PayoutClaimed(address indexed recipient,uint256 units)',
]);
const topic=name=>abi.getEvent(name).topicHash;
const names=new Map(['MasterReplaced','AutonomousCheckpoint','Transfer','PayoutClaimed'].map(name=>[topic(name),name]));
const maxIndex=(1n<<256n)-1n;
const uint=value=>{
 if(typeof value!=='string'||!/^(0|[1-9][0-9]{0,77})(?![\s\S])/.test(value)||BigInt(value)>maxIndex)
  throw Error('Invalid rotation cursor integer');
 return BigInt(value);
};
const hex=value=>'0x'+value.toString(16);
const ordered=(a,b)=>a.height<b.height?-1:a.height>b.height?1:a.index<b.index?-1:a.index>b.index?1:0;

/** Bounded observation only, not a journal or a cursor write. The importer
 * must supply its durable cursor and post every returned fact before advancing. */
export async function observeBaseRotationHistory({state,rotation,cursor,endBlock,first,second},
 makeReader=(config,groups)=>new HttpsBaseRotationHistoryReader(config,groups)){
 const {digest,status,ledgerPosted,financialExecutionEnabled,...proof}=rotation;
 if(state.status!=='BASE_ROTATION_STATE_OBSERVED_ONLY'||state.chainId!=='8453'||state.generation!=='1'||
    status!=='FINALIZED_BASE_ROTATION_RECEIPT_OBSERVED'||ledgerPosted!==false||financialExecutionEnabled!==false||
    digest!==gasDigest(proof)||rotation.chainId!=='8453'||rotation.controller!==state.controller||
    first.sourceId===second.sourceId||new URL(first.endpoint).hostname===new URL(second.endpoint).hostname)
  throw Error('Exact independent rotation history scope required');
 const [old,next]=state.books;
 if(old?.address!==rotation.oldClaims||next?.address!==rotation.newClaims||old.asset!==rotation.oldAsset||next.asset!==rotation.newAsset)
  throw Error('Rotation history book identity differs');
 const groups=[
  {address:state.controller,topics:[topic('MasterReplaced'),topic('AutonomousCheckpoint')]},
  {address:state.currency,topics:[topic('Transfer')]},
  ...[old,next].map(book=>({address:book.address,topics:[topic('PayoutClaimed')]})),
 ];
 const start=uint(cursor.blockNumber),end=uint(endBlock),index=cursor.logIndex==='-1'?-1n:uint(cursor.logIndex);
 const initial={height:start,index},cutover={height:uint(rotation.blockNumber),index:uint(rotation.checkpointLogIndex)};
 const seenRotation=ordered(initial,cutover)>=0,expectedVersion=uint(rotation.version);
 const version=uint(cursor.version),canon=chainHash(cursor.blockHash);
 if(start===0n||end<start||end-start>=200n||end>uint(state.runtime.blockNumber)||
    start===cutover.height&&canon!==rotation.blockHash||
    cursor.generation!==(seenRotation?'1':'0')||(seenRotation?version<expectedVersion:version>=expectedVersion))
  throw Error('Incompatible rotation history window or cursor');
 const rotatePosition={height:cutover.height,index:uint(rotation.rotationLogIndex)};
 const owners=new Map(groups.map(row=>[row.address,new Set(row.topics)]));
 const read=async reader=>{
  if(await reader.chain()!=='0x2105')throw Error('Wrong rotation history chain');
  const anchor=async height=>{
   const b=chainObject(await reader.block(hex(height)));
   if(chainQuantity(b.number)!==height)throw Error('Rotation history block identity differs');
   return chainHash(b.hash);
  };
  const final=chainObject(await reader.block('finalized'));
  if(chainQuantity(final.number)<end)throw Error('Rotation history target is not finalized');
  const anchors=new Map([[start,await anchor(start)]]);
  if(anchors.get(start)!==canon)throw Error('Rotation history cursor is not canonical');
  const endHash=end===start?canon:await anchor(end);
  anchors.set(end,endHash);
  if(end===uint(state.runtime.blockNumber)&&endHash!==state.runtime.blockHash||
     end===chainQuantity(final.number)&&endHash!==chainHash(final.hash))
   throw Error('Rotation history target anchor differs');
  const sub=await reader.logs(start,end);
  if(!Array.isArray(sub)||sub.length!==4||!sub.every(rows=>Array.isArray(rows)&&rows.length<=512)||
     sub.reduce((n,rows)=>n+rows.length,0)>512)throw Error('Rotation history result exceeds bounds');
  const facts=[],positions=new Set();
  for(const [groupIndex,rows] of sub.entries())for(const raw of rows){
   const row=chainObject(raw),height=chainQuantity(row.blockNumber),index=chainQuantity(row.logIndex),
    blockHash=chainHash(row.blockHash),tx=chainHash(row.transactionHash),address=chainAddress(row.address);
   if(row.removed!==false||height<start||height>end||address!==groups[groupIndex].address||
      !Array.isArray(row.topics)||!owners.get(address)?.has(row.topics[0])||
      typeof row.data!=='string'||row.data.length>4098||!/^0x(?:[0-9a-f]{2})*(?![\s\S])/.test(row.data))
    throw Error('Unexpected rotation history log');
   const key=height+':'+index;
   if(positions.has(key))throw Error('Duplicate rotation history position');
   positions.add(key);
   if(!anchors.has(height))anchors.set(height,await anchor(height));
   if(anchors.get(height)!==blockHash||height===cutover.height&&blockHash!==rotation.blockHash)
    throw Error('Noncanonical rotation history log');
   if(ordered({height,index},initial)<=0)continue;
   const event=abi.getEvent(names.get(row.topics[0])),args=abi.decodeEventLog(event,row.data,row.topics);
   const encoded=abi.encodeEventLog(event,args);
   if(encoded.data!==row.data||gasDigest(encoded.topics)!==gasDigest(row.topics))throw Error('Noncanonical rotation history event');
   facts.push({height,index,blockHash,tx,address,event:event.name,args,data:row.data,topics:row.topics});
  }
  facts.sort(ordered);
  let active=cursor.generation,v=version,rotateSeen=false;
  const evidence=[];
  for(const row of facts){
   let generation=active,kind=row.event;
   if(row.event==='MasterReplaced'){
    if(active!=='0'||rotateSeen||ordered(row,rotatePosition)!==0||row.tx!==rotation.transactionHash||
       row.args.generation!==1n||row.args.previous.toLowerCase()!==old.asset||row.args.replacement.toLowerCase()!==next.asset||
       row.args.oldClaims.toLowerCase()!==old.address||row.args.replacementClaims.toLowerCase()!==next.address||
       String(row.args.outgoing)!==rotation.outgoing||String(row.args.received)!==rotation.received)
     throw Error('Unknown or repeated master rotation');
    rotateSeen=true;
   }else if(row.event==='AutonomousCheckpoint'){
    if(row.args.version!==v+1n||row.args.kind>6n||row.args.kind===6n&&active!=='1')
     throw Error('Missing or invalid rotation checkpoint sequence');
    v=row.args.version;
    if(row.args.kind===5n){
     if(active!=='0'||!rotateSeen&&ordered(initial,rotatePosition)<0||ordered(row,cutover)!==0||
        row.tx!==rotation.transactionHash||v!==expectedVersion||BigInt(row.args.operationId)!==1n)
      throw Error('Unverified rotation checkpoint');
     active='1';generation='1';
    }
    kind='CHECKPOINT_'+row.args.kind;
   }else if(row.event==='PayoutClaimed'){
    generation=row.address===old.address?'0':'1';
    if(generation==='1'&&active==='0')throw Error('Replacement payout precedes finalized rotation');
   }
   evidence.push({blockNumber:String(row.height),logIndex:String(row.index),blockHash:row.blockHash,
    transactionHash:row.tx,address:row.address,kind,generation,eventDigest:gasDigest([row.topics,row.data])});
  }
  if(!seenRotation&&end>=cutover.height&&active!=='1')throw Error('Missing approved rotation from the complete block window');
  if(end===uint(state.runtime.blockNumber)&&String(v)!==state.stateVersion)throw Error('Rotation history does not reach the observed monetary version');
  if(await anchor(start)!==canon||await anchor(end)!==endHash)throw Error('Rotation history anchor changed');
  return {events:evidence,through:{blockNumber:String(end),blockHash:endHash,logIndex:String(maxIndex),generation:active,version:String(v)}};
 };
 const [a,b]=await Promise.all([read(makeReader(first,groups)),read(makeReader(second,groups))]);
 if(gasDigest(a)!==gasDigest(b))throw Error('Rotation history providers disagree');
 const facts={chainId:'8453',controller:state.controller,cursor,rotationDigest:digest,...a};
 return {...facts,status:'BOUNDED_BASE_ROTATION_HISTORY_OBSERVED',
  digest:gasDigest(facts),cursorPersisted:false,ledgerPosted:false,financialExecutionEnabled:false};
}
