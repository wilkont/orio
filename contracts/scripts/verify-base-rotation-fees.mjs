import {createHash} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {sha256,Signature} from 'ethers';
import {boundedFile} from './prepare-base-wallet-factory.mjs';
import {baseDeploymentProviderConfig} from './verify-base-deployment-preflight.mjs';
import {baseRotationDeploymentReader} from './verify-base-rotation-deployment.mjs';
import {exactUnsignedRotationCreation,verifyRotationSpendPermit} from './prepare-base-rotation-authorization.mjs';
import {baseRotationDeploymentReadScope,readExactRotationCreation} from '../sdk/base-rotation-deployment.mjs';
import {chainHash,chainObject,chainQuantity,requireChainSources} from '../../services/control-foundation/src/chain-evidence.ts';

const oracle='0x420000000000000000000000000000000000000f';
const hex=n=>'0x'+n.toString(16);
const sha=x=>createHash('sha256').update(x).digest('hex');
const digest=x=>typeof x==='string'&&/^[0-9a-f]{64}(?![\s\S])/.test(x);
const uint=x=>typeof x==='string'&&/^(0|[1-9][0-9]{0,19})(?![\s\S])/.test(x);
const decode=bytes=>JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
const scalar=x=>{
 if(typeof x!=='string'||!/^0x[0-9a-f]{1,64}(?![\s\S])/.test(x)||BigInt(x)===0n)throw Error('Invalid rotation transaction signature scalar');
 return '0x'+x.slice(2).padStart(64,'0');
};

/** Accounting evidence for one successful, finalized, previously spend-approved creation. No signing or ledger posting. */
export async function verifyBaseRotationFees(input){
 const {first,second,transactionHash,draftBytes,draftSha256}=input,txHash=chainHash(transactionHash);
 requireChainSources(first,second);
 if(first===second)throw Error('Distinct rotation fee evidence providers are required');
 // Validate historical permit at issuance; the canonical inclusion time is checked below.
 const {h,p,ceiling,authorizationDigest}=verifyRotationSpendPermit(input,input.permit?.payload?.issuedAtMs);
 if(!Buffer.isBuffer(draftBytes)||!draftBytes.length||draftBytes.length>128_000||!digest(draftSha256)||sha(draftBytes)!==draftSha256)
  throw Error('Rotation unsigned draft differs from its independent pin');
 const draft=chainObject(decode(draftBytes)),expected=exactUnsignedRotationCreation(h,p),pricing=draft.feeEnvelope?.estimate;
 if(draft.status!=='UNSIGNED_SPEND_APPROVED_INACTIVE_BASE_ROTATION_CREATION'||draft.authorizationDigest!==authorizationDigest||
    draft.authorizationId!==p.authorizationId||draft.handoffSha256!==p.handoffSha256||draft.releaseDigest!==p.releaseDigest||
    draft.externalContractSetDigest!==p.externalContractSetDigest||draft.chainId!==p.chainId||draft.sender!==h.deployer||
    draft.nonce!==h.nonce||draft.controller!==h.controller||draft.initCodeKeccak256!==h.initCodeKeccak256||
    draft.signed!==false||draft.submitted!==false||draft.financialExecutionEnabled!==false||
    draft.unsignedType2!==expected.unsignedSerialized||draft.signingDigest!==expected.unsignedHash||
    !Number.isSafeInteger(draft.validUntilMs)||draft.validUntilMs>p.expiresAtMs||draft.validUntilMs<=p.issuedAtMs||
    !digest(draft.feeEnvelope?.oracleRuntimeSha256)||pricing?.oracle!==oracle||pricing?.status!=='UNFINALIZED_PRICE_ESTIMATE_ONLY')
  throw Error('Rotation unsigned draft does not match the permit and exact creation');
 if(!uint(pricing.blockNumber)||!uint(pricing.blockTimestamp))throw Error('Invalid archived rotation pricing scope');
 const pricingHeight=BigInt(pricing.blockNumber),pricingHash=chainHash(pricing.blockHash),
  pricingTime=BigInt(pricing.blockTimestamp)*1000n;
 if(pricingHeight===0n||pricingTime<0n||BigInt(draft.validUntilMs)>pricingTime+60_000n)
  throw Error('Invalid archived rotation pricing scope');
 const evaluate=async reader=>{
  const {proof,height,origin,receipt,transaction:tx,block}=await readExactRotationCreation(reader,h,txHash);
  if(tx.type!=='0x2'||receipt.type!=='0x2'||chainQuantity(tx.chainId)!==8453n||!Array.isArray(tx.accessList)||tx.accessList.length||
    chainQuantity(tx.gas)!==BigInt(p.gasLimit)||chainQuantity(tx.maxFeePerGas)!==BigInt(p.maxFeePerGasWei)||
    chainQuantity(tx.maxPriorityFeePerGas)!==BigInt(p.maxPriorityFeePerGasWei))
   throw Error('Finalized rotation transaction differs from the signed fee parameters');
  const yParity=chainQuantity(tx.yParity??tx.v);
  if(yParity>1n||tx.v!==undefined&&chainQuantity(tx.v)!==yParity)throw Error('Invalid rotation typed signature parity');
  const signed=exactUnsignedRotationCreation(h,p);
  signed.signature=Signature.from({r:scalar(tx.r),s:scalar(tx.s),yParity:Number(yParity)});
  if(signed.hash!==txHash||signed.from?.toLowerCase()!==h.deployer)throw Error('Rotation transaction hash or signature sender differs');
  const includedAt=origin*1000n;
  if(includedAt<BigInt(p.issuedAtMs)||includedAt<pricingTime||includedAt>=BigInt(draft.validUntilMs)||height<pricingHeight||
    height===pricingHeight&&proof.blockHash!==pricingHash)throw Error('Rotation creation was included outside the approved draft window');
  const priceBlock=chainObject(await reader.request('eth_getBlockByNumber',[hex(pricingHeight),false]));
  if(chainHash(priceBlock.hash)!==pricingHash||chainQuantity(priceBlock.number)!==pricingHeight||
    chainQuantity(priceBlock.timestamp)*1000n!==pricingTime)throw Error('Archived rotation pricing block is not canonical');
  const gasUsed=chainQuantity(receipt.gasUsed),effective=chainQuantity(receipt.effectiveGasPrice),base=chainQuantity(block.baseFeePerGas),
   l1=chainQuantity(receipt.l1Fee),cap=BigInt(p.maxFeePerGasWei),sum=base+BigInt(p.maxPriorityFeePerGasWei);
  if(gasUsed<21_000n||gasUsed>BigInt(p.gasLimit)||base>cap||effective===0n||effective!==(sum<cap?sum:cap)||l1>BigInt(p.maximumL1FeeWei))
   throw Error('Finalized rotation execution price or L1 fees do not match the approved envelope');
  const pin={blockHash:proof.blockHash,requireCanonical:true};
  const [code,op]=await Promise.all([reader.request('eth_getCode',[oracle,pin]),reader.request('eth_call',[
   {to:oracle,data:'0x275aedd2'+gasUsed.toString(16).padStart(64,'0')},pin])]);
  if(typeof code!=='string'||code.length>49_154||!/^0x(?:[0-9a-f]{2})+(?![\s\S])/.test(code)||
    sha256(code).slice(2)!==draft.feeEnvelope.oracleRuntimeSha256)throw Error('Rotation fee oracle runtime changed by inclusion');
  if(typeof op!=='string'||!/^0x[0-9a-f]{64}(?![\s\S])/.test(op))throw Error('Malformed finalized rotation operator fee');
  const operator=BigInt(op),execution=gasUsed*effective,total=execution+l1+operator;
  if(operator>BigInt(p.maximumOperatorFeeWei)||receipt.operatorFee!==undefined&&chainQuantity(receipt.operatorFee)!==operator||total>ceiling)
   throw Error('Rotation operator fee or total differs from the approved envelope');
  const again=chainObject(await reader.request('eth_getBlockByNumber',[hex(height),false]));
  if(chainHash(again.hash)!==proof.blockHash||chainQuantity(again.timestamp)!==origin||chainQuantity(again.number)!==height||
    chainQuantity(again.baseFeePerGas)!==base)throw Error('Finalized rotation fee anchor changed');
  return {blockNumber:proof.blockNumber,blockHash:proof.blockHash,transactionIndex:String(chainQuantity(tx.transactionIndex)),
   includedAtMs:String(includedAt),gasUsed:String(gasUsed),effectiveGasPriceWei:String(effective),
   fees:{executionWei:String(execution),l1Wei:String(l1),operatorWei:String(operator),totalWei:String(total)}};
 };
 const checks=await Promise.allSettled([evaluate(first),evaluate(second)]);
 for(const r of checks)if(r.status==='rejected')throw r.reason;
 const [a,b]=checks.map(r=>r.value);
 if(JSON.stringify(a)!==JSON.stringify(b))throw Error('Finalized rotation fee evidence disagrees across providers');
 return {status:'FINALIZED_BASE_ROTATION_FEES_WITHIN_PERMIT',chainId:h.chainId,transactionHash:txHash,controller:h.controller,
  authorizationId:p.authorizationId,authorizationDigest,handoffSha256:p.handoffSha256,draftSha256,releaseDigest:p.releaseDigest,
  sender:h.deployer,signingDigest:expected.unsignedHash,maximumTotalFeeWei:p.maximumTotalFeeWei,...a,
  financialExecutionEnabled:false,ledgerPosted:false};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{
  const [file,handoffSha256,permitFile,trust,expectedTrustDigest,draftFile,draftSha256,transactionHash,output]=process.argv.slice(2);
  if(process.argv.length!==11||!output?.endsWith('.json'))throw Error('Invalid argument count');
  const [handoff,permitBytes,trustBytes,draftBytes]=await Promise.all([boundedFile(file,128_000),boundedFile(permitFile,65_536),
   boundedFile(trust,1_048_576),boundedFile(draftFile,128_000)]);
  const scope=baseRotationDeploymentReadScope(handoff,handoffSha256,transactionHash);
  const reader=slot=>baseRotationDeploymentReader(baseDeploymentProviderConfig(slot),scope);
  const result=await verifyBaseRotationFees({handoff,handoffSha256,permit:decode(permitBytes),trustBytes,expectedTrustDigest,
   draftBytes,draftSha256,transactionHash,first:reader('FIRST'),second:reader('SECOND')});
  await writeFile(output,JSON.stringify(result,null,2)+'\n',{flag:'wx',mode:0o600});
  console.log('Wrote finalized rotation deployment fee evidence; no signing, submission or ledger posting.');
 }catch{
  console.error('No rotation fee audit written: retain the original receipt and investigate before release promotion.');
  process.exitCode=1;
 }
}
