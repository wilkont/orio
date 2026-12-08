import {AbiCoder,Interface} from 'ethers';
import {chainAddress,chainHash,chainObject,chainQuantity,finalizedLog,finalizedReceipt,requireChainSources}
 from '../../services/control-foundation/src/chain-evidence.ts';
import {gasDigest} from '../../services/control-foundation/src/gas-policy.ts';

const coder=AbiCoder.defaultAbiCoder();
const events=new Interface([
 'event AutonomousStart(uint256 indexed previousVersion)',
 'event MasterReplaced(uint256 indexed generation,address indexed previous,address indexed replacement,address oldClaims,address replacementClaims,address route,uint256 outgoing,uint256 received,uint256 pretradeUsd54,uint256 replacementUsd54)',
 'event AutonomousCheckpoint(uint256 indexed version,uint8 indexed kind,bytes32 indexed operationId,bytes state)',
 'event ExactReserveExchanged(uint256 sourceUnits,uint256 replacementUnits)',
 'event Transfer(address indexed from,address indexed to,uint256 amount)',
 'function maker() view returns(address)',
]);
const stateTypes=Array(9).fill('uint256');
const transfer=events.getEvent('Transfer').topicHash;
const hex=n=>'0x'+n.toString(16);

/** One exact atomic rotation receipt, not a scan or ledger post. The verified
 * state and release pins must come from private configured observability. */
export async function observeFinalizedBaseRotation({state,first,second,transactionHash,rotationLogIndex,approvedMaker}){
 requireChainSources(first,second);
 const tx=chainHash(transactionHash),maker=chainAddress(approvedMaker);
 if(state.status!=='BASE_ROTATION_STATE_OBSERVED_ONLY'||state.generation!=='1'||state.chainId!=='8453'||
   typeof rotationLogIndex!=='string'||!/^(0|[1-9][0-9]{0,77})(?![\s\S])/.test(rotationLogIndex)||
   maker==='0x'+'0'.repeat(40)||maker!==approvedMaker||tx===('0x'+'0'.repeat(64)))
  throw Error('Invalid Base rotation receipt scope');
 const {controller,vault,currency,activeMaster,activeClaims}=state;
 const original=state.books[0],route=state.runtime.contracts.find(contract=>contract.role==='replacement-route')?.address;
 if(!route||!original||new Set([maker,controller,route,vault,currency,original.address,activeClaims,original.asset,activeMaster]).size!==9)
  throw Error('Conflicting reserve rotation actors and assets');
 const read=async(reader)=>{
  const snapshot=await finalizedReceipt(reader,'8453',tx),{receipt,blockHash,blockNumber}=snapshot;
  if(BigInt(blockNumber)>BigInt(state.runtime.blockNumber)||
     blockNumber===state.runtime.blockNumber&&blockHash!==state.runtime.blockHash||
     chainAddress(receipt.to)!==controller||!Array.isArray(receipt.logs)||receipt.logs.length>128)
   throw Error('Rotation receipt is outside reviewed finalized direct execution');
  const logs=receipt.logs.map(value=>{
   const log=chainObject(value),at=String(chainQuantity(log.logIndex));
   return {at:BigInt(at),log:finalizedLog(snapshot,tx,at),address:chainAddress(log.address)};
  }).sort((a,b)=>a.at<b.at?-1:a.at>b.at?1:0);
  const canonical=(log,name)=>{
   const event=events.getEvent(name);
   const values=events.decodeEventLog(event,log.data,log.topics);
   const encoded=events.encodeEventLog(event,values);
   if(encoded.data!==log.data||gasDigest(encoded.topics)!==gasDigest(log.topics))throw Error('Noncanonical rotation event');
   return values;
  };
  const tally=logs.filter(log=>log.address===controller);
  if(tally.length!==3||String(tally[1].at)!==rotationLogIndex||
     logs.some(log=>[currency,original.address,activeClaims].includes(log.address)))
   throw Error('Rotation receipt mixes issuance, payouts or another monetary action');
  const [previousVersion]=canonical(tally[0].log,'AutonomousStart');
  const r=canonical(tally[1].log,'MasterReplaced'),checkpoint=canonical(tally[2].log,'AutonomousCheckpoint');
  const [gen,prev,next,oldClaims,newClaims,actualRoute,outgoing,received,priorValue,replacementValue]=r;
  if(gen!==1n||[prev,next,oldClaims,newClaims,actualRoute].some((address,i)=>
    address.toLowerCase()!==[original.asset,activeMaster,original.address,activeClaims,route][i])||
    outgoing<=0n||received<=0n||priorValue<=0n||replacementValue<=0n)
   throw Error('Rotation event differs from the admitted asset and payout bindings');
  if(checkpoint.version!==previousVersion+1n||checkpoint.version>BigInt(state.stateVersion)||
    checkpoint.kind!==5n||BigInt(checkpoint.operationId)!==1n)throw Error('Invalid consecutive rotation checkpoint');
  const decoded=coder.decode(stateTypes,checkpoint.state);
  const [supply,price,reserve,rounding,activeCompany,cycle,phase,newUsd,pendingClaims]=decoded;
  const coverage=received*newUsd*10n**BigInt(18-state.decimals);
  if(coder.encode(stateTypes,decoded)!==checkpoint.state||reserve!==received||coverage!==replacementValue||
    coverage<supply*price+rounding||price===0n||newUsd===0n||phase>3n||pendingClaims!==0n)
   throw Error('Rotation checkpoint does not reconcile new backing and empty claims');
  const exchange=logs.filter(log=>log.address===route);
  if(exchange.length!==1||exchange[0].at>=tally[1].at)throw Error('Missing unique exact reserve delivery');
  const [sourceUnits,replacementUnits]=canonical(exchange[0].log,'ExactReserveExchanged');
  if(sourceUnits!==outgoing||replacementUnits!==received)throw Error('Rotation route quantities disagree');
  const moves=logs.filter(log=>[original.asset,activeMaster].includes(log.address)&&log.log.topics?.[0]===transfer);
  const expected=[[original.asset,vault,route,outgoing],[activeMaster,maker,vault,received],[original.asset,route,maker,outgoing]];
  if(moves.length!==3||moves.some((item,i)=>{
   const [from,to,amount]=canonical(item.log,'Transfer'),[asset,payer,recipient,units]=expected[i];
   return item.address!==asset||from.toLowerCase()!==payer||to.toLowerCase()!==recipient||amount!==units||
    item.at<=tally[0].at||item.at>=exchange[0].at;
  }))throw Error('Exact old and new reserve transfer evidence differs');
  const chainMaker=await reader.request('eth_call',[{to:route,data:events.encodeFunctionData('maker')},
   {blockHash,requireCanonical:true}]);
  if(chainMaker!==events.encodeFunctionResult('maker',[maker]))throw Error('Rotation maker differs from trusted release');
  const anchor=chainObject(await reader.request('eth_getBlockByNumber',[hex(BigInt(blockNumber)),false]));
  if(chainHash(anchor.hash)!==blockHash||String(chainQuantity(anchor.number))!==blockNumber)
   throw Error('Rotation receipt anchor changed');
  return {chainId:'8453',controller,companyRecipient:state.companyRecipient,transactionHash:tx,blockNumber,blockHash,startLogIndex:String(tally[0].at),
   rotationLogIndex,checkpointLogIndex:String(tally[2].at),
   rotationEventDigest:gasDigest([tally[1].log.topics,tally[1].log.data]),
   checkpointEventDigest:gasDigest([tally[2].log.topics,tally[2].log.data]),
   previousVersion:String(previousVersion),version:String(checkpoint.version),outgoing:String(outgoing),received:String(received),
   priorValueUsd54:String(priorValue),replacementValueUsd54:String(replacementValue),supplyAtoms:String(supply),
   referencePriceUsd36:String(price),roundingUsd54:String(rounding),activeCompanyUnits:String(activeCompany),
   cycle:String(cycle),phase:String(phase),oldAsset:original.asset,newAsset:activeMaster,oldClaims:original.address,newClaims:activeClaims,
   transferLogIndices:moves.map(row=>String(row.at)),routeLogIndex:String(exchange[0].at)};
 };
 const [a,b]=await Promise.all([read(first),read(second)]);
 if(gasDigest(a)!==gasDigest(b))throw Error('Finalized Base rotation providers disagree');
 return {...a,digest:gasDigest(a),status:'FINALIZED_BASE_ROTATION_RECEIPT_OBSERVED',
  ledgerPosted:false,financialExecutionEnabled:false};
}
