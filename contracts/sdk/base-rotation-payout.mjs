import {Interface} from 'ethers';
import {chainAddress,chainHash,chainQuantity,chainObject,finalizedLog,finalizedReceipt,requireChainSources}
 from '../../services/control-foundation/src/chain-evidence.ts';
import {gasDigest} from '../../services/control-foundation/src/gas-policy.ts';

const events=new Interface(['event PayoutClaimed(address indexed recipient,uint256 units)',
 'event Transfer(address indexed from,address indexed to,uint256 value)']);
const position=(v)=>typeof v==='string'&&/^(0|[1-9][0-9]{0,77})(?![\s\S])/.test(v);
const later=(block,index,otherBlock,otherIndex)=>block>otherBlock||block===otherBlock&&index>otherIndex;

/** Verify a post-rotation delivery using the exact admitted generation.
 * This is a receipt observer, not continuous history or a ledger posting. */
export async function observePostRotationPayout({state,rotation,first,second,generation,transactionHash,logIndex}){
 requireChainSources(first,second);
 const {digest:rotationDigest,status,ledgerPosted,financialExecutionEnabled,...rotationProof}=rotation;
 const tx=chainHash(transactionHash);
 if(state.status!=='BASE_ROTATION_STATE_OBSERVED_ONLY'||state.chainId!=='8453'||state.generation!=='1'||
    status!=='FINALIZED_BASE_ROTATION_RECEIPT_OBSERVED'||ledgerPosted!==false||financialExecutionEnabled!==false||
    rotationDigest!==gasDigest(rotationProof)||rotation.controller!==state.controller||rotation.chainId!=='8453'||
    rotation.oldAsset!==state.books[0]?.asset||rotation.newAsset!==state.books[1]?.asset||
    rotation.oldClaims!==state.books[0]?.address||rotation.newClaims!==state.books[1]?.address||
    !['0','1'].includes(generation)||!position(logIndex)||tx===rotation.transactionHash)
  throw Error('Exact approved rotation payout scope required');
 const book=state.books.find(row=>row.generation===generation);
 const read=async(reader)=>{
  const s=await finalizedReceipt(reader,'8453',tx);
  if(!later(BigInt(s.blockNumber),BigInt(logIndex),BigInt(rotation.blockNumber),BigInt(rotation.checkpointLogIndex))||
     BigInt(s.blockNumber)>BigInt(state.runtime.blockNumber)||
     s.blockNumber===state.runtime.blockNumber&&s.blockHash!==state.runtime.blockHash||
     s.blockNumber===rotation.blockNumber&&s.blockHash!==rotation.blockHash||
     !Array.isArray(s.receipt.logs)||s.receipt.logs.length>128)throw Error('Payout is outside the reviewed post-rotation range');
  const decode=(name,row)=>{
   const event=events.getEvent(name),args=events.decodeEventLog(event,row.data,row.topics);
   const encoded=events.encodeEventLog(event,args);
   if(encoded.data!==row.data||gasDigest(encoded.topics)!==gasDigest(row.topics))throw Error('Noncanonical rotation payout event');
   return args;
  };
  const logs=s.receipt.logs.map(chainObject),payout=finalizedLog(s,tx,logIndex);
  if(chainAddress(payout.address)!==book.address||
     logs.filter(row=>state.books.some(candidate=>candidate.address===chainAddress(row.address))).length!==1||
     logs.some(row=>[state.controller,state.currency].includes(chainAddress(row.address))))
   throw Error('Wrong payout book or mixed rotation payout receipt');
  const [receiver,amount]=decode('PayoutClaimed',payout),recipient=receiver.toLowerCase();
  const transfer=events.getEvent('Transfer').topicHash;
  const candidates=logs.filter(row=>chainAddress(row.address)===book.asset&&row.topics?.[0]===transfer).filter(row=>{
   const [from]=decode('Transfer',row);return from.toLowerCase()===book.address;
  });
  if(candidates.length!==1||amount<=0n)throw Error('Rotation payout movement missing or ambiguous');
  const transferLogIndex=String(chainQuantity(candidates[0].logIndex));
  const [,to,units]=decode('Transfer',finalizedLog(s,tx,transferLogIndex));
  if(BigInt(transferLogIndex)>=BigInt(logIndex)||to.toLowerCase()!==recipient||units!==amount||
     !later(BigInt(s.blockNumber),BigInt(transferLogIndex),BigInt(rotation.blockNumber),BigInt(rotation.checkpointLogIndex)))
   throw Error('Rotation payout movement differs from the claim');
  return {chainId:'8453',controller:state.controller,rotationDigest,generation,asset:book.asset,payoutBook:book.address,
   transactionHash:tx,blockHash:s.blockHash,blockNumber:s.blockNumber,logIndex,transferLogIndex,recipient,units:String(amount),
   payoutEventDigest:gasDigest([payout.topics,payout.data])};
 };
 const [a,b]=await Promise.all([read(first),read(second)]);
 if(gasDigest(a)!==gasDigest(b))throw Error('Post-rotation payout providers disagree');
 return {...a,digest:gasDigest(a),status:'FINALIZED_BASE_POST_ROTATION_PAYOUT_OBSERVED',
  ledgerPosted:false,financialExecutionEnabled:false};
}
