import {createHash} from 'node:crypto';
import {chainAddress,chainHash,chainIdentifier,chainObject,chainQuantity,ChainFinalityPending,finalizedReceipt,
 requireChainSources} from './chain-evidence.ts';
import type {ChainReader} from './chain-evidence.ts';
import {gasDigest,gasReference,gasUnits} from './gas-policy.ts';

type RecoveryReader=ChainReader&{request(method:'eth_getTransactionByHash',params:unknown[]):Promise<unknown>};
export interface CompanyBundleBroadcastRecoveryTarget {
 transactionId:string;transactionHash:string;relayer:string;relayerNonce:string;entryPoint:string;
 calldataSha256:string;approvalDigest:string;readinessDigest:string;
}

/** Classify the exact committed attempt from trusted ledger readback. No action is authorized by any outcome. */
export async function observeCompanyBundleBroadcastRecovery(first:RecoveryReader,second:RecoveryReader,
 input:CompanyBundleBroadcastRecoveryTarget){
 requireChainSources(first,second);
 const scope=structuredClone(input);
 const {transactionId,transactionHash,relayer,relayerNonce,entryPoint,calldataSha256,approvalDigest,readinessDigest}=scope;
 gasReference(transactionId);
 if(chainHash(transactionHash)!==transactionHash||chainAddress(relayer)!==relayer||
  entryPoint!=='0x4337084d9e255ff0702461cf8895ce9e3b5ff108'||
  gasUnits(relayerNonce)>BigInt(Number.MAX_SAFE_INTEGER)||
  ![calldataSha256,approvalDigest,readinessDigest].every(value=>typeof value==='string'&&/^[a-f0-9]{64}(?![\s\S])/.test(value)))
  throw Error('Invalid company broadcast recovery target');

 const read=async(source:RecoveryReader)=>{
  if(chainQuantity(await source.request('eth_chainId',[]))!==8453n)throw Error('Chain identity mismatch');
  const [rawTransaction,rawReceipt]=await Promise.all([
   source.request('eth_getTransactionByHash',[transactionHash]),source.request('eth_getTransactionReceipt',[transactionHash]),
  ]);
  if(rawTransaction===null){
   if(rawReceipt!==null)throw Error('Company broadcast receipt is missing its transaction');
   return {state:'NOT_OBSERVED' as const};
  }
  const transaction=chainObject(rawTransaction);
  if(chainHash(transaction.hash)!==transactionHash||chainAddress(transaction.from)!==relayer||
   chainAddress(transaction.to)!==entryPoint||chainQuantity(transaction.type)!==2n||chainQuantity(transaction.chainId)!==8453n||
   chainQuantity(transaction.value)!==0n||chainQuantity(transaction.nonce).toString()!==relayerNonce)
   throw Error('Company broadcast transaction differs from the committed target');
  const data=chainIdentifier(transaction.input,/^0x(?:[a-f0-9]{2}){100,65536}$/);
  if(createHash('sha256').update(Buffer.from(data.slice(2),'hex')).digest('hex')!==calldataSha256)
   throw Error('Company broadcast calldata differs from the committed target');
  if(transaction.blockNumber===null&&transaction.blockHash===null&&rawReceipt===null)
   return {state:'PENDING' as const};
  const blockHash=chainHash(transaction.blockHash),blockNumber=chainQuantity(transaction.blockNumber).toString();
  if(rawReceipt===null)return {state:'INCLUSION_UNCONFIRMED' as const,blockHash,blockNumber};
  const receipt=chainObject(rawReceipt);
  const status=receipt.status;
  if((status!=='0x1'&&status!=='0x0')||chainHash(receipt.transactionHash)!==transactionHash||
   chainHash(receipt.blockHash)!==blockHash||chainQuantity(receipt.blockNumber).toString()!==blockNumber)
   throw Error('Company broadcast receipt disagrees with its transaction');
  try{
   const finalized=await finalizedReceipt(source,'8453',transactionHash,status);
   if(finalized.blockHash!==blockHash||finalized.blockNumber!==blockNumber)
    throw Error('Company broadcast receipt moved during finality verification');
  }catch(error){
   if(error instanceof ChainFinalityPending)return {state:'INCLUSION_UNCONFIRMED' as const,blockHash,blockNumber};
   throw error;
  }
  return {state:status==='0x1'?'FINALIZED_OUTER_SUCCESS' as const:'FINALIZED_OUTER_REVERT' as const,blockHash,blockNumber};
 };

 const [one,two]=await Promise.all([read(first),read(second)]);
 if(one.blockHash&&two.blockHash&&(one.blockHash!==two.blockHash||one.blockNumber!==two.blockNumber))
  throw Error('Company broadcast providers disagree on the inclusion block');
 const bothFinal=one.state.startsWith('FINALIZED_')&&two.state.startsWith('FINALIZED_');
 if(bothFinal&&one.state!==two.state)throw Error('Company broadcast providers disagree on the finalized outcome');
 const observation=one.state===two.state?one:{state:'INCONCLUSIVE' as const};
 const facts={transactionId,transactionHash,approvalDigest,readinessDigest,sources:[first.sourceId,second.sourceId].sort(),observation};
 return {...facts,evidenceDigest:gasDigest(['ORIO-BASE-COMPANY-BROADCAST-RECOVERY/v1',facts]),
  rebroadcastAuthorized:false,userOperationOutcomeVerified:false,ledgerPosted:false,financialExecutionEnabled:false};
}
