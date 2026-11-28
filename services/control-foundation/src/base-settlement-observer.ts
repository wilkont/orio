import { chainAddress, chainHash, chainObject, chainQuantity, finalizedLog, finalizedReceipt } from './chain-evidence.ts';
import type { ChainReader } from './chain-evidence.ts';
import type { ReserveReader } from './chain-rpc.ts';
import { autonomousConfiguration, verifyAutonomousClaim, verifyAutonomousExecution } from './finalized-autonomous.ts';
import type { AutonomousDeployment } from './finalized-autonomous.ts';
import { gasDigest } from './gas-policy.ts';
import { verifyRuntimeContractEvidence } from './runtime-contract-evidence.ts';
import type { BaseShadowFact } from './base-shadow-accounting.ts';

export type BaseSettlementReader=ChainReader&ReserveReader;
const activationTopic='0x5926150a0070f9d523bfbd0d8ad9be3d6806e99f6636adbc8e05ec4828593a9b';
const max48=1n<<48n;
const index=(value:unknown):string=>{
 if(typeof value!=='string'||!/^(?:0|[1-9][0-9]{0,77})(?![\s\S])/.test(value)||BigInt(value)>=1n<<256n)
  throw Error('Invalid settlement log index');
 return value;
};
const slot=(value:string)=>'0x'+BigInt(value).toString(16).padStart(64,'0');
const after=(block:string,log:string,previousBlock:string,previousLog:string)=>
 BigInt(block)>BigInt(previousBlock)||block===previousBlock&&BigInt(log)>BigInt(previousLog);

/** Read-only observation. Inputs come from verified release/activation archives,
 * not user-submitted receipts. No database or execution capability is present. */
export interface ActivatedBaseEvidenceInput {
 deployment:AutonomousDeployment; contractSetDigest:string; runtimeManifest:Buffer;
 activation:{transactionHash:string;logIndex:string;approvalSetDigest:string};
 first:BaseSettlementReader;second:BaseSettlementReader;nowSeconds?:number;
}
export async function verifyActivatedBaseDeployment(input:ActivatedBaseEvidenceInput){
 const c=autonomousConfiguration(input.deployment),{first,second}=input;
 const activationTx=chainHash(input.activation.transactionHash),activationIndex=index(input.activation.logIndex);
 const approvalSetDigest=chainHash(input.activation.approvalSetDigest);
 if(c.chainId!=='8453'||approvalSetDigest==='0x'+'0'.repeat(64))
  throw Error('Invalid Base settlement observation scope');
 const runtime=await verifyRuntimeContractEvidence({chainId:c.chainId,contractSetDigest:input.contractSetDigest},
  input.runtimeManifest,first,second,input.nowSeconds);
 const roles=new Map(runtime.contracts.map(contract=>[contract.role,contract.address]));
 for(const [role,address] of [['controller',c.controller],['currency',c.currency],['reserve-vault',c.vault],
  ['master',c.master],['withdrawal-claims',c.claims]] as const)
  if(roles.get(role)!==address)throw Error(`Settlement configuration differs from runtime manifest: ${role}`);
 const pin={blockHash:runtime.blockHash,requireCanonical:true};
 const bindings=[['0x3c2b3f54',approvalSetDigest],['0x8bc2d690',slot(c.companyRecipient)],['0xee97f7f3',slot(c.master)],
  ['0xe5a6b10f',slot(c.currency)],['0xfbfa77cf',slot(c.vault)],['0xa247bc32',slot(c.claims)]] as const;
 const activated=await Promise.all([first,second].map(async reader=>{
  for(const [data,expected] of bindings)
   if(await reader.request('eth_call',[{to:c.controller,data},pin])!==expected)
    throw Error('Release commitment or controller binding mismatch');
  const snapshot=await finalizedReceipt(reader,c.chainId,activationTx),log=finalizedLog(snapshot,activationTx,activationIndex);
  const {topics,data}=log;
  if(chainAddress(log.address)!==c.controller||!Array.isArray(topics)||topics.length!==2||chainHash(topics[0])!==activationTopic||chainHash(topics[1])!==approvalSetDigest||
    typeof data!=='string'||!/^0x[0-9a-f]{64}(?![\s\S])/.test(data)||BigInt(data)>=max48)
   throw Error('Finalized launch event did not bind the approved release digest');
  const block=chainObject(await reader.request('eth_getBlockByNumber',['0x'+BigInt(snapshot.blockNumber).toString(16),false]));
  const eventTime=chainQuantity(block.timestamp),expiry=BigInt(data);
  if(chainHash(block.hash)!==snapshot.blockHash||chainQuantity(block.number)!==BigInt(snapshot.blockNumber)||eventTime>=expiry||
     eventTime>BigInt(runtime.blockTimestamp)||BigInt(snapshot.blockNumber)<BigInt(c.deploymentBlock)||
     BigInt(snapshot.blockNumber)>BigInt(runtime.blockNumber))
   throw Error('Launch event time or finalized height outside the bound scope');
  return {blockNumber:snapshot.blockNumber,blockHash:snapshot.blockHash,eventTime:String(eventTime),expiry:String(expiry)};
 }));
 if(gasDigest(activated[0])!==gasDigest(activated[1]))throw Error('Launch receipt providers disagree');
 const live=activated[0]!;
 return {configuration:c,runtime,approvalSetDigest,activation:{transactionHash:activationTx,logIndex:activationIndex,...live}};
}

export async function verifyObservedBaseSettlement(input:ActivatedBaseEvidenceInput&{
 receipt:{action:'execution'|'payout';transactionHash:string;logIndex:string};
}){
 const tx=chainHash(input.receipt.transactionHash),receiptIndex=index(input.receipt.logIndex),action=input.receipt.action;
 if(!['execution','payout'].includes(action))throw Error('Invalid Base settlement observation action');
 const {configuration:c,runtime,approvalSetDigest,activation}=await verifyActivatedBaseDeployment(input);
 const {first,second}=input;
 const fact:BaseShadowFact=action==='execution'?{action,proof:await verifyAutonomousExecution(first,second,c,tx,receiptIndex)}:
  {action,proof:await verifyAutonomousClaim(first,second,c,tx,receiptIndex)};
 const proof=fact.proof;
 if(!after(proof.blockNumber,receiptIndex,activation.blockNumber,activation.logIndex)||BigInt(proof.blockNumber)>BigInt(runtime.blockNumber))
  throw Error('Settlement receipt outside the activated release envelope');
 const observation={status:'VERIFIED_FINALIZED_SETTLEMENT_OBSERVATION' as const,chainId:c.chainId,action,
  contractSetDigest:runtime.contractSetDigest,approvalSetDigest,activation,
  receipt:{transactionHash:tx,logIndex:receiptIndex,blockNumber:proof.blockNumber,blockHash:proof.blockHash,proofDigest:gasDigest(proof)},
  checkpoint:{blockNumber:runtime.blockNumber,blockHash:runtime.blockHash},ledgerPosted:false};
 return {observation,fact};
}

/** Exportable incident/qualification evidence does not contain decoded wallet addresses. */
export async function observeBaseSettlement(input:Parameters<typeof verifyObservedBaseSettlement>[0]){
 return (await verifyObservedBaseSettlement(input)).observation;
}
