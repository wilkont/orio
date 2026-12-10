import { createHash } from 'node:crypto';
import { chainAddress,chainHash,chainObject,chainQuantity,indexedAddress } from '../../services/control-foundation/src/chain-evidence.ts';
import { HttpsBaseWalletOperationHistoryReader } from '../../services/control-foundation/src/chain-rpc.ts';
import { userOperationEventTopic,verifyFinalizedUserOperation } from '../../services/control-foundation/src/finalized-user-operation.ts';
import { gasDigest } from '../../services/control-foundation/src/gas-policy.ts';

const entryPoint='0x4337084d9e255ff0702461cf8895ce9e3b5ff108';
const positive=/^[1-9][0-9]{0,18}(?![\s\S])/;
const noncePattern=/^(0|[1-9][0-9]{0,77})(?![\s\S])/;
const digest=/^[a-f0-9]{64}(?![\s\S])/;
const hex=value=>'0x'+value.toString(16);

/** Query only finalized evidence of the exact previously bound operation.
 * An empty result cannot determine pending status or permission to retry. */
export async function observeHostedBaseWalletDispatch(input,options={}){
 const {proofBytes,expectedProofSha256,binding,fromBlock,throughBlock,first,second}=input;
 if(!Buffer.isBuffer(proofBytes)||proofBytes.length<1||proofBytes.length>16_384||
    typeof expectedProofSha256!=='string'||!digest.test(expectedProofSha256)||
    createHash('sha256').update(proofBytes).digest('hex')!==expectedProofSha256||
    binding?.status!=='HOSTED_BASE_WALLET_BINDING_RECORDED'||binding.reportSha256!==expectedProofSha256||
    binding.broadcastAuthorized!==false||binding.financialExecutionEnabled!==false)
  throw Error('Untrusted hosted wallet dispatch evidence');
 const {schemaVersion,firstProvider,secondProvider,operation,report}=chainObject(JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(proofBytes)));
 const {status,entryPointValidationVerified,bundlerAdmissionVerified,submitted,digest:admissionDigest,...facts}=chainObject(report);
 const {nonce,paymaster}=chainObject(operation);
 const userOperationHash=chainHash(facts.userOperationHash),sender=chainAddress(facts.sender),paymasterAddress=chainAddress(paymaster);
 const executionRef='eip155:8453:userop:'+userOperationHash.slice(2);
 if(schemaVersion!==1||status!=='BASE_SIGNED_WALLET_STATE_PREREQUISITES_MET'||facts.chainId!=='8453'||
    [entryPointValidationVerified,bundlerAdmissionVerified,submitted].some(value=>value!==false)||gasDigest(facts)!==admissionDigest||
    binding.admissionDigest!==admissionDigest||binding.executionRef!==executionRef||
    typeof nonce!=='string'||!noncePattern.test(nonce)||BigInt(nonce)>=1n<<256n||
    ![facts.blockNumber,fromBlock,throughBlock].every(value=>typeof value==='string'&&positive.test(value))||
    first?.sourceId!==firstProvider||second?.sourceId!==secondProvider||firstProvider===secondProvider||
    new URL(first.endpoint).hostname===new URL(second.endpoint).hostname)
  throw Error('Wallet dispatch lookup differs from the retained admission');
 const start=BigInt(fromBlock),end=BigInt(throughBlock);
 if(start<BigInt(facts.blockNumber)||end<start||end-start>=200n)throw Error('Wallet dispatch lookup range is outside the bound');
 const readers=[first,second].map(configuration=>new HttpsBaseWalletOperationHistoryReader(configuration,userOperationHash,options.fetch));
 const readWindow=async reader=>{
  if(chainQuantity(await reader.request('eth_chainId',[]))!==8453n)throw Error('Wallet dispatch provider is on the wrong chain');
  const finalized=chainObject(await reader.request('eth_getBlockByNumber',['finalized',false]));
  if(chainQuantity(finalized.number)<end)throw Error('Wallet dispatch search range has not finalized');
  const readEndpoint=async height=>{
   const block=chainObject(await reader.request('eth_getBlockByNumber',[hex(height),false]));
   if(chainQuantity(block.number)!==height)throw Error('Wallet dispatch search boundary changed');
   return chainHash(block.hash);
  };
  const boundaries=await Promise.all([readEndpoint(start),readEndpoint(end)]);
  if(chainQuantity(finalized.number)===end&&chainHash(finalized.hash)!==boundaries[1])throw Error('Wallet dispatch finalized anchor changed');
  const matches=await reader.logs(start,end);
  if(!Array.isArray(matches)||matches.length>1)throw Error('Duplicate or invalid wallet operation evidence');
  const event=matches.map(raw=>{
   const log=chainObject(raw),height=chainQuantity(log.blockNumber);
   if(log.removed!==false||chainAddress(log.address)!==entryPoint||height<start||height>end||
      !Array.isArray(log.topics)||log.topics.length!==4||chainHash(log.topics[0])!==userOperationEventTopic||
      chainHash(log.topics[1])!==userOperationHash||indexedAddress(log.topics[2])!==sender||indexedAddress(log.topics[3])!==paymasterAddress)
    throw Error('Discovered wallet event differs from the exact operation');
   return {transactionHash:chainHash(log.transactionHash),logIndex:String(chainQuantity(log.logIndex)),
    blockHash:chainHash(log.blockHash),blockNumber:String(height)};
  })[0]??null;
  if(await readEndpoint(start)!==boundaries[0]||await readEndpoint(end)!==boundaries[1])throw Error('Wallet dispatch search boundary changed');
  return {boundaries,event};
 };
 const [a,b]=await Promise.all(readers.map(readWindow));
 if(gasDigest(a)!==gasDigest(b))throw Error('Wallet dispatch providers disagree');
 const flags={retryAuthorized:false,broadcastAuthorized:false,ledgerPosted:false,financialExecutionEnabled:false};
 const range={fromBlock,throughBlock,fromBlockHash:a.boundaries[0],throughBlockHash:a.boundaries[1]};
 if(!a.event)return {status:'WALLET_DISPATCH_UNRESOLVED',executionRef,range,...flags};
 const {event}=a;
 const receipt=await verifyFinalizedUserOperation(readers[0],readers[1],{
  chainId:'8453',entryPointAddress:entryPoint,accountAddress:sender,paymasterAddress,userOperationHash,nonce,
  transactionHash:event.transactionHash,logIndex:event.logIndex,
 });
 if(receipt.blockHash!==event.blockHash||receipt.blockNumber!==event.blockNumber)
  throw Error('Wallet dispatch discovery and finalized receipt disagree');
 return {status:'FINALIZED_WALLET_DISPATCH_OBSERVED',executionRef,range,receipt,...flags};
}
