import {chainAddress,chainHash,chainQuantity,chainObject,finalizedLog,finalizedReceipt}
 from '../../services/control-foundation/src/chain-evidence.ts';
import {autonomousTopics,verifyReplacementAutonomousExecution} from '../../services/control-foundation/src/finalized-autonomous.ts';
import {gasDigest} from '../../services/control-foundation/src/gas-policy.ts';

/** Specialized direct or relayed replacement-generation receipt. It is not a
 * deployment approval or an accounting action. */
export async function observeBaseReplacementExecution({state,rotation,first,second,companyRecipient,transactionHash,logIndex}){
 const {status,digest:rotationDigest,ledgerPosted,financialExecutionEnabled,...basis}=rotation;
 if(state.status!=='BASE_ROTATION_STATE_OBSERVED_ONLY'||state.chainId!=='8453'||state.generation!=='1'||
    status!=='FINALIZED_BASE_ROTATION_RECEIPT_OBSERVED'||ledgerPosted!==false||financialExecutionEnabled!==false||
    gasDigest(basis)!==rotationDigest||rotation.controller!==state.controller||rotation.chainId!=='8453'||
    state.books[0]?.address!==rotation.oldClaims||state.books[1]?.address!==rotation.newClaims||
    state.activeClaims!==rotation.newClaims||state.activeMaster!==rotation.newAsset||companyRecipient!==state.companyRecipient)
  throw Error('Exact verified replacement settlement scope required');
 const tx=chainHash(transactionHash);
 const pinReceipt=reader=>{
  let receipt;
  return {sourceId:reader.sourceId,request(method,params){
   if(method!=='eth_getTransactionReceipt')return reader.request(method,params);
   if(params.length!==1||params[0]!==tx)throw Error('Unexpected replacement transaction read');
   return receipt??=(async()=>{
    const value=chainObject(await reader.request(method,params));
    if(!Array.isArray(value.logs)||value.logs.length>512)throw Error('Replacement receipt exceeds bounded scope');
    return structuredClone(value);
   })();
  }};
 };
 const one=pinReceipt(first),two=pinReceipt(second);
 const deployment={id:'base-rotation-v2',chainId:'8453',deploymentBlock:rotation.blockNumber,controller:state.controller,
  currency:state.currency,vault:state.vault,master:state.activeMaster,claims:state.activeClaims,
  masterDecimals:state.decimals,companyRecipient:chainAddress(companyRecipient)};
 const proof=await verifyReplacementAutonomousExecution(one,two,deployment,tx,logIndex);
 const height=BigInt(proof.blockNumber),cutover=BigInt(rotation.blockNumber);
 if(height<cutover||height===cutover&&(proof.blockHash!==rotation.blockHash||BigInt(logIndex)<=BigInt(rotation.checkpointLogIndex))||
    height>BigInt(state.runtime.blockNumber)||proof.blockNumber===state.runtime.blockNumber&&proof.blockHash!==state.runtime.blockHash||
    BigInt(proof.version)<=BigInt(rotation.version)||BigInt(proof.version)>BigInt(state.stateVersion)||tx===rotation.transactionHash)
  throw Error('Replacement settlement lies outside the admitted generation');
 const read=async(reader)=>{
  const snap=await finalizedReceipt(reader,'8453',tx);
  if(snap.blockHash!==proof.blockHash||snap.blockNumber!==proof.blockNumber||
     !Array.isArray(snap.receipt.logs)||snap.receipt.logs.length>512)throw Error('Replacement receipt identity changed');
  const required=new Set(proof.receiptIndexes),assets=[state.activeMaster,state.currency],witnesses=[];
  let checkpoints=0,starts=0;
  for(const raw of snap.receipt.logs){
   const entry=chainObject(raw),idx=String(chainQuantity(entry.logIndex)),log=finalizedLog(snap,tx,idx);
   const address=chainAddress(log.address),topic=log.topics?.[0];
   if(address===rotation.oldClaims||address===rotation.oldAsset||
      address===state.activeClaims&&topic!==autonomousTopics.credit||
      assets.includes(address)&&topic===autonomousTopics.transfer&&!required.has(idx))
    throw Error('Replacement receipt mixes legacy assets, payouts or unrelated transfers');
   if(address===state.controller&&topic===autonomousTopics.checkpoint)checkpoints++;
   if(address===state.controller&&topic===autonomousTopics.start)starts++;
   if(idx===logIndex||address===state.currency&&topic===autonomousTopics.transfer)
    witnesses.push({logIndex:idx,address,eventDigest:gasDigest([log.topics,log.data]),
     kind:idx===logIndex?'CHECKPOINT_'+proof.kind:'Transfer'});
  }
  if(checkpoints!==1||starts!==1)throw Error('Expected one exact replacement monetary operation');
  const block=chainObject(await reader.request('eth_getBlockByNumber',['0x'+height.toString(16),false]));
  if(chainHash(block.hash)!==proof.blockHash||chainQuantity(block.number)!==height)throw Error('Replacement checkpoint changed');
  const seconds=Number(chainQuantity(block.timestamp));
  if(!Number.isSafeInteger(seconds)||seconds<0)throw Error('Invalid replacement checkpoint timestamp');
  return {observedAt:new Date(seconds*1000).toISOString(),
   witnesses:witnesses.sort((a,b)=>BigInt(a.logIndex)<BigInt(b.logIndex)?-1:1)};
 };
 const [a,b]=await Promise.all([read(one),read(two)]);
 if(gasDigest(a)!==gasDigest(b))throw Error('Independent replacement history witnesses disagree');
 const facts={chainId:'8453',controller:state.controller,rotationDigest,generation:'1',activeAsset:state.activeMaster,
  activeBook:state.activeClaims,assetDecimals:state.decimals,proof,historyEvidence:a.witnesses,observedAt:a.observedAt};
 return {...facts,digest:gasDigest(facts),status:'FINALIZED_BASE_REPLACEMENT_EXECUTION_OBSERVED',
  ledgerPosted:false,financialExecutionEnabled:false};
}
