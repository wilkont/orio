import {AbiCoder,Interface} from 'ethers';
import {chainAddress,chainHash,chainObject,chainQuantity,finalizedLog,finalizedReceipt,requireChainSources}
 from '../../services/control-foundation/src/chain-evidence.ts';
import {gasDigest} from '../../services/control-foundation/src/gas-policy.ts';

const coder=AbiCoder.defaultAbiCoder(),words=Array(9).fill('uint256');
const events=new Interface([
 'event AutonomousStart(uint256 indexed previousVersion)',
 'event CompanyWithdrawalStarted(address indexed asset,address indexed recipient,uint256 units)',
 'event Transfer(address indexed from,address indexed to,uint256 value)',
 'event RetiredCompanyFeesDelivered(address indexed asset,uint256 units,uint256 version)',
 'event AutonomousCheckpoint(uint256 indexed version,uint8 indexed kind,bytes32 indexed operationId,bytes state)',
]);

/** One direct retired-fee delivery, never a general reserve withdrawal. */
export async function observeRetiredBaseCompanyDelivery({state,rotation,first,second,companyRecipient,transactionHash,logIndex}){
 requireChainSources(first,second);
 const tx=chainHash(transactionHash),{status,digest:rotationDigest,ledgerPosted,financialExecutionEnabled,...basis}=rotation;
 if(state.status!=='BASE_ROTATION_STATE_OBSERVED_ONLY'||state.chainId!=='8453'||state.generation!=='1'||
    status!=='FINALIZED_BASE_ROTATION_RECEIPT_OBSERVED'||ledgerPosted!==false||financialExecutionEnabled!==false||
    gasDigest(basis)!==rotationDigest||rotation.chainId!=='8453'||rotation.controller!==state.controller||
    state.activeMaster!==rotation.newAsset||state.activeClaims!==rotation.newClaims||
    state.books[0]?.asset!==rotation.oldAsset||state.books[0]?.address!==rotation.oldClaims||
    companyRecipient!==state.companyRecipient||companyRecipient!==rotation.companyRecipient||chainAddress(companyRecipient)!==companyRecipient||
    companyRecipient==='0x'+'0'.repeat(40)||typeof logIndex!=='string'||!/^(0|[1-9][0-9]{0,77})(?![\s\S])/.test(logIndex))
  throw Error('Invalid exact retired-fee receipt scope');
 const read=async reader=>{
  const s=await finalizedReceipt(reader,'8453',tx),{receipt,blockHash,blockNumber}=s,height=BigInt(blockNumber);
  if(height<BigInt(rotation.blockNumber)||height>BigInt(state.runtime.blockNumber)||tx===rotation.transactionHash||
     blockNumber===rotation.blockNumber&&blockHash!==rotation.blockHash||
     blockNumber===state.runtime.blockNumber&&blockHash!==state.runtime.blockHash||chainAddress(receipt.to)!==state.controller||
     !Array.isArray(receipt.logs)||receipt.logs.length>128)throw Error('Retired-fee receipt is outside the finalized rotation range');
  const tracked=[state.controller,state.vault,rotation.oldAsset,rotation.newAsset,state.currency,rotation.oldClaims,rotation.newClaims];
  const rows=receipt.logs.filter(w=>tracked.includes(chainAddress(w.address))).map(raw=>{
   const idx=String(chainQuantity(raw.logIndex));
   return {idx,log:finalizedLog(s,tx,idx)};
  }).sort((a,b)=>BigInt(a.idx)<BigInt(b.idx)?-1:1);
  const expected=[[state.controller,'AutonomousStart'],[state.vault,'CompanyWithdrawalStarted'],[rotation.oldAsset,'Transfer'],
   [state.controller,'RetiredCompanyFeesDelivered'],[state.controller,'AutonomousCheckpoint']];
  if(rows.length!==expected.length||rows.at(-1).idx!==logIndex||
    blockNumber===rotation.blockNumber&&BigInt(rows[0].idx)<=BigInt(rotation.checkpointLogIndex))
   throw Error('Retired-fee receipt mixes monetary activity or has missing logs');
  const args=rows.map(({log},i)=>{
   const [address,name]=expected[i],event=events.getEvent(name);
   if(chainAddress(log.address)!==address||log.topics?.[0]!==event.topicHash)throw Error('Unexpected retired-fee event');
   const decoded=events.decodeEventLog(event,log.data,log.topics),encode=events.encodeEventLog(event,decoded);
   if(encode.data!==log.data||gasDigest(encode.topics)!==gasDigest(log.topics))throw Error('Noncanonical retired-fee event');
   return decoded;
  });
  const [[previousVersion],[asset,recipient,units],[from,to,moved],[deliveredAsset,deliveredUnits,deliveredVersion],checkpoint]=args;
  if(asset.toLowerCase()!==rotation.oldAsset||deliveredAsset.toLowerCase()!==rotation.oldAsset||
     recipient.toLowerCase()!==companyRecipient||to.toLowerCase()!==companyRecipient||from.toLowerCase()!==state.vault||
     units<=0n||moved!==units||deliveredUnits!==units||deliveredVersion!==checkpoint.version||
     checkpoint.version!==previousVersion+1n||checkpoint.version<=BigInt(rotation.version)||
     checkpoint.version>BigInt(state.stateVersion)||checkpoint.kind!==6n||BigInt(checkpoint.operationId)!==checkpoint.version)
   throw Error('Retired-fee amount, recipient or checkpoint differs');
  const mon=coder.decode(words,checkpoint.state);
  const [supply,price,backing,rounding,company,cycle,phase,priceBasis,claims]=mon;
  if(coder.encode(words,mon)!==checkpoint.state||price<=0n||priceBasis!==0n||phase>3n)
   throw Error('Invalid unchanged active monetary checkpoint');
  const block=chainObject(await reader.request('eth_getBlockByNumber',['0x'+height.toString(16),false]));
  if(chainHash(block.hash)!==blockHash||chainQuantity(block.number)!==height)throw Error('Retired-fee canonical block changed');
  const seconds=Number(chainQuantity(block.timestamp));
  if(!Number.isSafeInteger(seconds)||seconds<0)throw Error('Invalid retired-fee receipt time');
  return {observedAt:new Date(seconds*1000).toISOString(),retiredFee:{asset:rotation.oldAsset,recipient:companyRecipient,units:String(units)},
   proof:{transactionHash:tx,checkpointLogIndex:logIndex,blockHash,blockNumber,operationId:checkpoint.operationId,
    version:String(checkpoint.version),previousVersion:String(previousVersion),kind:'6',supplyAtoms:String(supply),
    referencePriceUsd36:String(price),reserveMasterUnits:String(backing),roundingUsd54:String(rounding),
    companyUnits:String(company),cycle:String(cycle),phase:String(phase),masterUsd36:'0',pendingClaims:String(claims),
    allocations:[],receiptIndexes:rows.map(row=>row.idx),companyWithdrawal:null},
   historyEvidence:[{logIndex,address:state.controller,kind:'CHECKPOINT_6',
    eventDigest:gasDigest([rows.at(-1).log.topics,rows.at(-1).log.data])}]};
 };
 const [a,b]=await Promise.all([read(first),read(second)]);
 if(gasDigest(a)!==gasDigest(b))throw Error('Retired-fee receipt providers disagree');
 const facts={chainId:'8453',controller:state.controller,rotationDigest,generation:'1',activeAsset:state.activeMaster,
  activeBook:state.activeClaims,assetDecimals:state.decimals,...a};
 return {...facts,digest:gasDigest(facts),status:'FINALIZED_BASE_REPLACEMENT_EXECUTION_OBSERVED',
  ledgerPosted:false,financialExecutionEnabled:false};
}
