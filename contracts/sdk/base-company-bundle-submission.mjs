import {createHash} from 'node:crypto';
import {Interface,Transaction} from 'ethers';
import {chainObject} from '../../services/control-foundation/src/chain-evidence.ts';
import {gasDigest,gasUnits} from '../../services/control-foundation/src/gas-policy.ts';
import {basePackedUserOperationHash,verifySignedBaseWalletOperation} from './base-wallet-signed-operation.mjs';
import {readCompanyBundleDraft} from '../../services/control-foundation/src/company-bundle-archive.ts';

const entry=new Interface(['function handleOps((address sender,uint256 nonce,bytes initCode,bytes callData,'+
 'bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData,bytes signature)[] ops,address beneficiary)']);
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const digest=/^[a-f0-9]{64}(?![\s\S])/;
const rawTransaction=/^0x02(?:[0-9a-f]{2})+(?![\s\S])/;
const address=/^0x[0-9a-f]{40}(?![\s\S])/;
const hash=/^0x[a-f0-9]{64}(?![\s\S])/;
const maxBytes=72_000;

export function parseUnsignedCompanyBaseBundle(draftBytes,expectedDraftSha256){
 const proof=readCompanyBundleDraft(draftBytes,expectedDraftSha256),{binding}=proof;
 const decoded=archive(draftBytes,expectedDraftSha256,maxBytes*2+8192);
 let tx;
 try{tx=Transaction.from(decoded.unsignedType2);}
 catch{throw Error('Invalid exact unsigned company transaction');}
 if(tx.signature!==null||tx.unsignedSerialized!==decoded.unsignedType2||tx.type!==2||tx.chainId!==8453n||
   tx.to?.toLowerCase()!==binding.entryPoint||tx.value!==0n||String(tx.nonce)!==binding.relayerNonce||
   tx.unsignedHash!==binding.signingDigest||tx.accessList?.length!==0||
   sha(Buffer.from(tx.data.slice(2),'hex'))!==binding.bundleCalldataSha256)
  throw Error('Invalid exact unsigned company transaction');
 try{
  const [operations,beneficiary]=entry.decodeFunctionData('handleOps',tx.data);
  if(operations.length!==1||beneficiary.toLowerCase()!==binding.relayer||
    entry.encodeFunctionData('handleOps',[operations,beneficiary])!==tx.data||
    basePackedUserOperationHash(operations[0].toObject(),binding.entryPoint)!==binding.userOperationHash)
   throw Error('Company operation differs');
 }catch{throw Error('Invalid company bundle operation or beneficiary');}
 return {...proof,tx};
}

function archive(bytes,expected,limit){
 if(!Buffer.isBuffer(bytes)||!bytes.length||bytes.length>limit||!digest.test(expected)||sha(bytes)!==expected)
  throw Error('Company bundle requires an independently pinned archive');
 return chainObject(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)));
}

/** Create the exact private pre-signing draft. The quote configuration, reservation
 * and relayer nonce are supplied by the trusted service from the admitted release. */
export function prepareUnsignedCompanyBaseBundle(input,clock=Date.now){
 const snapshot=structuredClone(input),now=clock();
 const proof=verifySignedBaseWalletOperation(snapshot,()=>now);
 const {quoteInput,reservation,operation,relayerNonce}=snapshot,relayer=quoteInput.companyRelayer?.toLowerCase();
 if(typeof relayer!=='string'||!address.test(relayer)||!digest.test(reservation.authorizationDigest)||
  relayer===snapshot.authorization.owner||relayer===snapshot.authorization.treasurySigner||
  typeof relayerNonce!=='string'||gasUnits(relayerNonce)>BigInt(Number.MAX_SAFE_INTEGER)||
  BigInt(Math.floor(now/1000))<=BigInt(proof.validAfter))
  throw Error('Company bundle requires a live committed authorization and trusted relayer nonce');
 const {feePolicy,feeObservation}=quoteInput.estimate;
 const quote=reservation.quote,fee=quote.operations[0],outerGasLimit=gasUnits(feeObservation.outerGasLimit,true);
 const data=entry.encodeFunctionData('handleOps',[[operation],relayer]);
 const tx=Transaction.from({type:2,chainId:8453n,to:proof.entryPoint,value:0n,nonce:Number(relayerNonce),
  gasLimit:outerGasLimit,maxFeePerGas:BigInt(fee.maxFeePerGasWei),maxPriorityFeePerGas:BigInt(feePolicy.maxPriorityFeePerGasWei),
  data,accessList:[]});
 if((tx.unsignedSerialized.length-2)/2>maxBytes||
   BigInt((tx.unsignedSerialized.length-2)/2)>gasUnits(feeObservation.unsignedBundleBytes,true))
  throw Error('Company bundle bytes exceed the authorized L1 size basis');
 const binding={transactionId:quote.transactionId,operationId:fee.operationId,quoteDigest:quote.digest,
  authorizationDigest:reservation.authorizationDigest,userOperationHash:proof.userOperationHash,
  signedEnvelopeDigest:proof.signedEnvelopeDigest,relayer,relayerNonce,entryPoint:proof.entryPoint,
  bundleCalldataSha256:sha(Buffer.from(data.slice(2),'hex')),validAfter:proof.validAfter,validUntil:proof.validUntil,
  unsignedType2:tx.unsignedSerialized,signingDigest:tx.unsignedHash};
 return {...binding,preparationDigest:gasDigest(['ORIO-COMPANY-BASE-BUNDLE-DRAFT/v1',binding]),
  status:'UNSIGNED_COMPANY_BASE_BUNDLE_DRAFT',broadcastAuthorized:false,submitted:false};
}

/** Verify that the relayer signed the exact staged native transaction. Never
 * exports the signed transaction or grants signing or broadcast authority. */
export function verifySignedCompanyBaseBundleSubmission(input,clock=Date.now){
 const draft=archive(input.draftBytes,input.expectedDraftSha256,maxBytes*2+8192);
 const submission=archive(input.archiveBytes,input.expectedArchiveSha256,maxBytes*2+8192);
 const {status,preparationDigest,broadcastAuthorized,submitted,...binding}=draft;
 const {signedTransaction}=submission;
 if(status!=='UNSIGNED_COMPANY_BASE_BUNDLE_DRAFT'||broadcastAuthorized!==false||submitted!==false||
  gasDigest(['ORIO-COMPANY-BASE-BUNDLE-DRAFT/v1',binding])!==preparationDigest||
  submission.schemaVersion!==1||Object.keys(submission).length!==3||submission.preparationDigest!==preparationDigest||
  typeof signedTransaction!=='string'||signedTransaction.length>maxBytes*2+256||!rawTransaction.test(signedTransaction))
  throw Error('Company bundle submission archive differs from the trusted draft');
 const now=clock();
 if(!Number.isSafeInteger(now)||BigInt(Math.floor(now/1000))<=gasUnits(binding.validAfter)||
  BigInt(Math.floor(now/1000))>=gasUnits(binding.validUntil))
  throw Error('Signed company bundle is outside its submission window');
 const tx=Transaction.from(signedTransaction);
 if(tx.serialized!==signedTransaction||tx.type!==2||tx.chainId!==8453n||tx.from?.toLowerCase()!==binding.relayer||
  tx.to?.toLowerCase()!==binding.entryPoint||tx.value!==0n||String(tx.nonce)!==binding.relayerNonce||
  tx.unsignedSerialized!==binding.unsignedType2||tx.unsignedHash!==binding.signingDigest||!hash.test(tx.hash)||
  sha(Buffer.from(tx.data.slice(2),'hex'))!==binding.bundleCalldataSha256)
  throw Error('Relayer signature or signed transaction differs from the company draft');
 const {unsignedType2:_private,...publicBinding}=binding;
 const result={...publicBinding,preparationDigest,draftSha256:input.expectedDraftSha256,
  submissionArchiveSha256:input.expectedArchiveSha256,transactionHash:tx.hash,
  signedNativePayloadSha256:sha(Buffer.from(signedTransaction.slice(2),'hex'))};
 return {...result,bindingDigest:gasDigest(['ORIO-COMPANY-BASE-BUNDLE-SUBMISSION/v1',result]),
  status:'VERIFIED_COMPANY_BASE_BUNDLE_SUBMISSION',recorded:false,broadcastAuthorized:false,submitted:false,financialExecutionEnabled:false};
}
