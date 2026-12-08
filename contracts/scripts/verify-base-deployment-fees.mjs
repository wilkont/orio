import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {baseCreationRpcSource,boundedFile,checkBaseCreationOrder,readBaseDeploymentScope,readExactBaseCreation,
 verifyDeploymentTransactionHashes} from './prepare-base-wallet-factory.mjs';
import {verifyBaseDeploymentPermit} from './prepare-base-deployment-authorization.mjs';
import {chainHash,chainObject,chainQuantity,requireChainSources} from '../../services/control-foundation/src/chain-evidence.ts';

const feeOracle='0x420000000000000000000000000000000000000f';
const hex=n=>'0x'+BigInt(n).toString(16);
const decode=bytes=>JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));

/** Verify observed settlement of the exact deployment permit; no submission or bookkeeping. */
export async function verifyBaseDeploymentFees(input){
 const {first,second,transactionHashes}=input;
 verifyDeploymentTransactionHashes(transactionHashes);
 const scope=readBaseDeploymentScope(input.planBytes,input.expectedPlanDigest);
 // Authenticate the archived permit first. Actual finalized block timestamps, not
 // the current time or the draft clock, are checked against its validity window below.
 const {p,authorizationDigest}=verifyBaseDeploymentPermit(input,scope,input.permit?.payload?.issuedAtMs);
 if(first===second)throw Error('Distinct fee evidence providers are required');
 requireChainSources(first,second);
 const outcomes=await Promise.all([first,second].map(async source=>{
  const creations=[];
  for(const [index,step] of scope.steps.entries()){
   const fee=p.fees[index];
   const {proof,tx,receipt}=await readExactBaseCreation(source,step,transactionHashes[index],scope.sender);
   checkBaseCreationOrder(creations.at(-1),proof);
   if(chainQuantity(tx.chainId)!==8453n||tx.type!=='0x2'||receipt.type!=='0x2'||
    !Array.isArray(tx.accessList)||tx.accessList.length!==0||chainQuantity(tx.gas)!==BigInt(fee.gasLimit)||
    chainQuantity(tx.maxFeePerGas)!==BigInt(fee.maxFeePerGasWei)||
    chainQuantity(tx.maxPriorityFeePerGas)!==BigInt(fee.maxPriorityFeePerGasWei))
    throw Error('Finalized creation transaction differs from the signed fee envelope');
   const block=chainObject(await source.request('eth_getBlockByNumber',[hex(proof.blockNumber),false]));
   const timestamp=chainQuantity(block.timestamp)*1_000n;
   if(chainHash(block.hash)!==proof.blockHash||chainQuantity(block.number)!==BigInt(proof.blockNumber)||
    timestamp<BigInt(p.issuedAtMs)||timestamp>=BigInt(p.expiresAtMs))
    throw Error('Finalized creation is outside the signed time window or canonical block');
   const gas=chainQuantity(receipt.gasUsed),price=chainQuantity(receipt.effectiveGasPrice),l1=chainQuantity(receipt.l1Fee);
   if(gas===0n||price===0n||gas>BigInt(fee.gasLimit)||price>BigInt(fee.maxFeePerGasWei)||l1>BigInt(fee.maximumL1FeeWei))
    throw Error('Finalized creation execution or L1 fee exceeds the signed limits');
   const op=await source.request('eth_call',[{to:feeOracle,data:'0x275aedd2'+gas.toString(16).padStart(64,'0')},
    {blockHash:proof.blockHash,requireCanonical:true}]);
   if(typeof op!=='string'||!/^0x[0-9a-f]{64}(?![\s\S])/.test(op))throw Error('Missing finalized operator fee');
   const operator=BigInt(op);
   if(operator>BigInt(fee.maximumOperatorFeeWei)||
    receipt.operatorFee!==undefined&&chainQuantity(receipt.operatorFee)!==operator)
    throw Error('Finalized creation operator fee exceeds the signed limit or disagrees with the receipt');
   const total=gas*price+l1+operator;
   creations.push({...proof,includedAtMs:String(timestamp),gasUsed:String(gas),effectiveGasPriceWei:String(price),
    fees:{executionWei:String(gas*price),l1Wei:String(l1),operatorWei:String(operator),totalWei:String(total)}});
  }
  const total=creations.reduce((n,row)=>n+BigInt(row.fees.totalWei),0n);
  if(total>BigInt(p.maximumTotalFeeWei))throw Error('Finalized creations exceed the signed aggregate deployment limit');
  return {totalFeeWei:String(total),creations};
 }));
 if(JSON.stringify(outcomes[0])!==JSON.stringify(outcomes[1]))throw Error('Finalized deployment fee evidence differs across providers');
 return {status:'FINALIZED_BASE_CREATION_FEES_WITHIN_PERMIT',schemaVersion:1,chainId:'8453',authorizationId:p.authorizationId,
  authorizationDigest,originalPlanSha256:p.originalPlanSha256,externalContractSetDigest:p.externalContractSetDigest,
  releaseDigest:p.releaseDigest,maximumTotalFeeWei:p.maximumTotalFeeWei,sender:scope.sender,...outcomes[0],
  financialExecutionEnabled:false,ledgerPosted:false};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{
  const [plan,expectedPlanDigest,externalContractSetDigest,rehearsal,permitFile,trust,expectedTrustDigest,receiptList,output]=process.argv.slice(2);
  if(process.argv.length!==11||!output?.endsWith('.json'))throw Error('Invalid argument count');
  const [planBytes,rehearsalBytes,permitBytes,trustBytes,receiptBytes]=await Promise.all([boundedFile(plan,1_048_576),
   boundedFile(rehearsal,65_536),boundedFile(permitFile,65_536),boundedFile(trust,1_048_576),boundedFile(receiptList,8192)]);
  const transactionHashes=decode(receiptBytes);
  verifyDeploymentTransactionHashes(transactionHashes);
  const {sender}=readBaseDeploymentScope(planBytes,expectedPlanDigest);
  const source=slot=>baseCreationRpcSource(slot,sender,transactionHashes);
  const result=await verifyBaseDeploymentFees({planBytes,expectedPlanDigest,externalContractSetDigest,rehearsalBytes,
   permit:decode(permitBytes),trustBytes,expectedTrustDigest,transactionHashes,first:source('FIRST'),second:source('SECOND')});
  await writeFile(output,JSON.stringify(result,null,2)+'\n',{flag:'wx',mode:0o600});
  console.log('Wrote finalized creation fees; no signing, transaction or ledger posting.');
 }catch{
  console.error('No deployment fee report written. Retain the original receipts and investigate before continuing.');
  process.exitCode=1;
 }
}
