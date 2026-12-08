import { chainAddress, chainHash, chainObject, chainQuantity, finalizedLog, finalizedReceipt } from './chain-evidence.ts';
import type { ChainReader } from './chain-evidence.ts';
import type { ReserveReader } from './chain-rpc.ts';
import { autonomousConfiguration, verifyAutonomousClaim, verifyAutonomousExecution } from './finalized-autonomous.ts';
import type { AutonomousDeployment } from './finalized-autonomous.ts';
import { gasDigest } from './gas-policy.ts';
import { verifyRuntimeContractEvidence } from './runtime-contract-evidence.ts';
import type { BaseShadowFact } from './base-shadow-accounting.ts';

export type BaseSettlementReader=ChainReader&ReserveReader;
const launchCommitmentTopic='0x1ab7df44e0c6c405ec50daa967e6d00a19a5ef98a733548f13724af4450bbd5d';
const executionTopic='0xc2617efa69bab66782fa219543714338489c4e9e178271560a91b82c3f612b58';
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
 activation:{transactionHash:string;logIndex:string;approvalSetDigest:string;operationId:string;
  timelockLogIndex:string;authorizationExpiresAt:string};
 first:BaseSettlementReader;second:BaseSettlementReader;nowSeconds?:number;
}
export async function verifyActivatedBaseDeployment(input:ActivatedBaseEvidenceInput){
 const c=autonomousConfiguration(input.deployment),{first,second}=input;
 const activationTx=chainHash(input.activation.transactionHash),activationIndex=index(input.activation.logIndex);
 const approvalSetDigest=chainHash(input.activation.approvalSetDigest);
 const operationId=chainHash(input.activation.operationId),timelockIndex=index(input.activation.timelockLogIndex);
 const expectedExpiry=BigInt(index(input.activation.authorizationExpiresAt)),zero=slot('0');
 if(c.chainId!=='8453'||approvalSetDigest===zero||operationId===zero||
    BigInt(timelockIndex)<=BigInt(activationIndex)||expectedExpiry<=0n||expectedExpiry>=max48)
  throw Error('Invalid Base settlement observation scope');
 const runtime=await verifyRuntimeContractEvidence({chainId:c.chainId,contractSetDigest:input.contractSetDigest},
  input.runtimeManifest,first,second,input.nowSeconds);
 const roles=new Map(runtime.contracts.map(contract=>[contract.role,contract.address]));
 const authority=roles.get('launch-authority');
 if(!authority)throw Error('No qualified launch authority in the runtime manifest');
 for(const [role,address] of [['controller',c.controller],['currency',c.currency],['reserve-vault',c.vault],
  ['master',c.master],['withdrawal-claims',c.claims]] as const)
  if(roles.get(role)!==address)throw Error(`Settlement configuration differs from runtime manifest: ${role}`);
 const pin={blockHash:runtime.blockHash,requireCanonical:true};
 const bindings=[['0x3c2b3f54',approvalSetDigest],['0x4b178bd3',slot(authority)],
  ['0x8bc2d690',slot(c.companyRecipient)],['0xee97f7f3',slot(c.master)],
  ['0xe5a6b10f',slot(c.currency)],['0xfbfa77cf',slot(c.vault)],['0xa247bc32',slot(c.claims)]] as const;
 const word=(v:string)=>slot(v).slice(2);
 const payload='49185194'+approvalSetDigest.slice(2)+word(String(expectedExpiry));
 const executionData='0x'+word(c.controller)+word('0')+word('96')+word('68')+payload.padEnd(192,'0');
 const activated=await Promise.all([first,second].map(async reader=>{
  for(const [data,expected] of bindings)
   if(await reader.request('eth_call',[{to:c.controller,data},pin])!==expected)
    throw Error('Release commitment or controller binding mismatch');
  if(await reader.request('eth_call',[{to:authority,data:'0x7958004c'+operationId.slice(2)},pin])!==slot('3'))
   throw Error('Reviewed timelock operation is not finalized as done');
  const openingEvidenceDigest=chainHash(await reader.request('eth_call',[{to:c.controller,data:'0x37935e27'},pin]));
  const snapshot=await finalizedReceipt(reader,c.chainId,activationTx),log=finalizedLog(snapshot,activationTx,activationIndex);
  const {topics,data}=log;
  if(chainAddress(log.address)!==c.controller||!Array.isArray(topics)||topics.length!==2||chainHash(topics[0])!==launchCommitmentTopic||chainHash(topics[1])!==approvalSetDigest||
    data!==slot(String(expectedExpiry)))
   throw Error('Finalized launch event did not bind the approved release digest');
  const executed=finalizedLog(snapshot,activationTx,timelockIndex);
  if(chainAddress(executed.address)!==authority||!Array.isArray(executed.topics)||executed.topics.length!==3||
    chainHash(executed.topics[0])!==executionTopic||chainHash(executed.topics[1])!==operationId||
    chainHash(executed.topics[2])!==zero||executed.data!==executionData)
   throw Error('Finalized timelock receipt did not execute the exact approved activation');
  const block=chainObject(await reader.request('eth_getBlockByNumber',['0x'+BigInt(snapshot.blockNumber).toString(16),false]));
  const eventTime=chainQuantity(block.timestamp),expiry=expectedExpiry;
  if(chainHash(block.hash)!==snapshot.blockHash||chainQuantity(block.number)!==BigInt(snapshot.blockNumber)||eventTime>=expiry||
     eventTime>BigInt(runtime.blockTimestamp)||BigInt(snapshot.blockNumber)<BigInt(c.deploymentBlock)||
     BigInt(snapshot.blockNumber)>BigInt(runtime.blockNumber))
   throw Error('Launch event time or finalized height outside the bound scope');
  return {blockNumber:snapshot.blockNumber,blockHash:snapshot.blockHash,eventTime:String(eventTime),expiry:String(expiry),openingEvidenceDigest};
 }));
 if(gasDigest(activated[0])!==gasDigest(activated[1]))throw Error('Launch receipt providers disagree');
 const {openingEvidenceDigest,...live}=activated[0]!;
 return {configuration:c,runtime,approvalSetDigest,openingEvidenceDigest,activation:{transactionHash:activationTx,logIndex:activationIndex,
  operationId,timelockLogIndex:timelockIndex,...live}};
}

export async function verifyObservedBaseSettlement(input:ActivatedBaseEvidenceInput&{
 receipt:{action:'execution'|'payout';transactionHash:string;logIndex:string};
}){
 const tx=chainHash(input.receipt.transactionHash),receiptIndex=index(input.receipt.logIndex),action=input.receipt.action;
 if(!['execution','payout'].includes(action))throw Error('Invalid Base settlement observation action');
 const {configuration:c,runtime,approvalSetDigest,activation,openingEvidenceDigest}=await verifyActivatedBaseDeployment(input);
 if(openingEvidenceDigest===slot('0'))throw Error('Base issuance opening has not finalized');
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
