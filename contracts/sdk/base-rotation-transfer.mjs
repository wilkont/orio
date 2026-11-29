import {Interface} from 'ethers';
import {chainAddress,chainHash,finalizedLog,finalizedReceipt,requireChainSources} from '../../services/control-foundation/src/chain-evidence.ts';
import {gasDigest} from '../../services/control-foundation/src/gas-policy.ts';

const abi=new Interface(['event Transfer(address indexed from,address indexed to,uint256 value)']);
const zero='0x'+'0'.repeat(40);
const transfer=abi.getEvent('Transfer');
const position=value=>typeof value==='string'&&/^(0|[1-9][0-9]{0,77})(?![\s\S])/.test(value);

/** One ordinary ORIO transfer only. Never classify a mint, burn, payout,
 * conversion, or another event in a mixed receipt as a wallet transfer. */
export async function observeBaseRotationTransfer({state,rotation,first,second,transactionHash,logIndex}){
 requireChainSources(first,second);
 const tx=chainHash(transactionHash),{digest:rotationDigest,status,ledgerPosted,financialExecutionEnabled,...proof}=rotation;
 if(state.status!=='BASE_ROTATION_STATE_OBSERVED_ONLY'||state.chainId!=='8453'||state.generation!=='1'||
    status!=='FINALIZED_BASE_ROTATION_RECEIPT_OBSERVED'||ledgerPosted!==false||financialExecutionEnabled!==false||
    gasDigest(proof)!==rotationDigest||rotation.controller!==state.controller||rotation.chainId!=='8453'||
    state.books[0]?.address!==rotation.oldClaims||state.books[1]?.address!==rotation.newClaims||!position(logIndex))
  throw Error('Exact verified rotation transfer scope required');
 const read=async(reader)=>{
  const s=await finalizedReceipt(reader,'8453',tx),log=finalizedLog(s,tx,logIndex);
  const {blockNumber,blockHash}=s,height=BigInt(blockNumber);
  if(height>BigInt(state.runtime.blockNumber)||blockNumber===state.runtime.blockNumber&&blockHash!==state.runtime.blockHash||
     blockNumber===rotation.blockNumber&&blockHash!==rotation.blockHash||
     !Array.isArray(s.receipt.logs)||s.receipt.logs.length>128||chainAddress(log.address)!==state.currency)
   throw Error('ORIO transfer lies outside the verified canonical window');
  const compare=s.receipt.logs.map(row=>chainAddress(row.address));
  if(compare.filter(address=>address===state.currency).length!==1||
     compare.some(address=>[state.controller,state.vault,rotation.oldClaims,rotation.newClaims,rotation.oldAsset,rotation.newAsset].includes(address)))
   throw Error('Mixed or ambiguous ORIO transfer receipt');
  const [from,to,value]=abi.decodeEventLog(transfer,log.data,log.topics),sender=from.toLowerCase(),recipient=to.toLowerCase();
  const raw=abi.encodeEventLog(transfer,[from,to,value]);
  if(raw.data!==log.data||gasDigest(raw.topics)!==gasDigest(log.topics)||sender===zero||recipient===zero)
   throw Error('Not an ordinary canonical ORIO transfer');
  const generation=height>BigInt(rotation.blockNumber)||blockNumber===rotation.blockNumber&&
   BigInt(logIndex)>BigInt(rotation.checkpointLogIndex)?'1':'0';
  if(generation!=='1')throw Error('ORIO transfer predates the committed rotation');
  return {chainId:'8453',controller:state.controller,currency:state.currency,rotationDigest,generation,
   transactionHash:tx,blockHash,blockNumber,logIndex,sender,recipient,units:String(value),
   transferEventDigest:gasDigest([log.topics,log.data])};
 };
 const [a,b]=await Promise.all([read(first),read(second)]);
 if(gasDigest(a)!==gasDigest(b))throw Error('ORIO transfer providers disagree');
 return {...a,digest:gasDigest(a),status:'FINALIZED_BASE_ROTATION_TRANSFER_OBSERVED',ledgerPosted:false,financialExecutionEnabled:false};
}
