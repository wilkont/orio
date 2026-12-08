import { createHash } from 'node:crypto';
import { chainObject } from './chain-evidence.ts';
import { gasDigest,gasReference,gasUnits } from './gas-policy.ts';

const digest=/^[0-9a-f]{64}(?![\s\S])/;
const hash=/^0x[0-9a-f]{64}(?![\s\S])/;
const address=/^0x[0-9a-f]{40}(?![\s\S])/;
const entryPoint='0x4337084d9e255ff0702461cf8895ce9e3b5ff108';
const fields=['transactionId','operationId','quoteDigest','authorizationDigest','userOperationHash','signedEnvelopeDigest',
 'relayer','relayerNonce','entryPoint','bundleCalldataSha256','validAfter','validUntil','signingDigest'] as const;
const sha=(data:Buffer)=>createHash('sha256').update(data).digest('hex');

function read(bytes:Buffer,expected:string,maximum:number){
 if(!Buffer.isBuffer(bytes)||bytes.length===0||bytes.length>maximum||!digest.test(expected)||sha(bytes)!==expected)
  throw Error('Untrusted company bundle archive bytes');
 return chainObject(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)));
}

function identifier(value:unknown,pattern:RegExp){
 if(typeof value!=='string'||!pattern.test(value))throw Error('Invalid company bundle archive identifier');
 return value;
}

function common(raw:Record<string,unknown>){
 if(Object.keys(raw).length!==fields.length||!fields.every(key=>Object.hasOwn(raw,key)))
  throw Error('Unexpected company bundle archive fields');
 const result=Object.fromEntries(fields.map(key=>[key,identifier(raw[key],/^[\x21-\x7e]{1,180}$/)])) as Record<typeof fields[number],string>;
 gasReference(result.transactionId);gasReference(result.operationId);
 for(const key of ['quoteDigest','authorizationDigest','signedEnvelopeDigest','bundleCalldataSha256'] as const)
  identifier(result[key],digest);
 for(const key of ['userOperationHash','signingDigest'] as const)identifier(result[key],hash);
 if(identifier(result.relayer,address)==='0x'+'0'.repeat(40)||result.entryPoint!==entryPoint||result.relayer===entryPoint||
  gasUnits(result.relayerNonce)>BigInt(Number.MAX_SAFE_INTEGER)||gasUnits(result.validAfter)>=gasUnits(result.validUntil)||
  gasUnits(result.validUntil)>=(1n<<48n))throw Error('Invalid company bundle archive scope');
 return result;
}

export function readCompanyBundleDraft(bytes:Buffer,expected:string){
 const {status,broadcastAuthorized,submitted,preparationDigest,unsignedType2,...raw}=read(bytes,expected,152_192);
 const binding=common(raw),payload=identifier(unsignedType2,/^0x02(?:[a-f0-9]{2})+(?![\s\S])/);
 if(status!=='UNSIGNED_COMPANY_BASE_BUNDLE_DRAFT'||broadcastAuthorized!==false||submitted!==false||
  gasDigest(['ORIO-COMPANY-BASE-BUNDLE-DRAFT/v1',{...binding,unsignedType2:payload}])!==preparationDigest)
  throw Error('Invalid company bundle preparation digest');
 return {binding,preparationDigest,draftSha256:expected,unsignedBytes:(payload.length-2)/2};
}

export function readCompanyBundleLiquidity(bytes:Buffer,expected:string){
 const {status,evidenceDigest,onChainNonceLocked,signingAuthorized,broadcastAuthorized,submitted,...facts}=read(bytes,expected,8192);
 const {transactionId,quoteDigest,preparationDigest,signingDigest,relayer,relayerNonce,requiredNativeWei,observedNativeWei,
  fee:feeInput,observedAt,expiresAt}=facts;
 const fee=chainObject(feeInput);
 const {chainId,oracle,sources,blockHash,blockNumber,blockTimestamp,baseFeeWei,l1FeeWei,operatorFeeWei,
  unsignedBundleBytes,outerGasLimit}=fee;
 const text=(v:unknown)=>identifier(v,/^[\x21-\x7e]{1,180}$/);
 const number=(v:unknown)=>{
  if(typeof v!=='number'||!Number.isSafeInteger(v)||v<=0)throw Error('Invalid company liquidity observation timestamp');
  return v;
 };
 gasReference(text(transactionId));
 if(status!=='COMPANY_BUNDLE_RELAYER_LIQUIDITY_OBSERVED'||[onChainNonceLocked,signingAuthorized,broadcastAuthorized,submitted]
  .some(v=>v!==false)||Object.keys(facts).length!==11||
  gasDigest(['ORIO-COMPANY-BUNDLE-LIQUIDITY/v1',facts])!==evidenceDigest||
  fee.status!=='UNFINALIZED_PRICE_ESTIMATE_ONLY'||chainId!=='8453'||oracle!=='0x420000000000000000000000000000000000000f'||
  !Array.isArray(sources)||sources.length!==2||sources[0]===sources[1]||
  !sources.every(v=>typeof v==='string'&&v.trim().length>0&&v.length<=180))
  throw Error('Invalid company liquidity observation');
 identifier(blockHash,hash);
 gasUnits(text(blockNumber),true);
 const start=number(observedAt),end=number(expiresAt),checkpoint=gasUnits(text(blockTimestamp),true)*1000n;
 const required=gasUnits(text(requiredNativeWei),true),available=gasUnits(text(observedNativeWei),true);
 if(required>available||BigInt(start)<checkpoint||end<=start||BigInt(end)>checkpoint+15_000n)
  throw Error('Company liquidity evidence is insufficient or expired');
 return {transactionId:text(transactionId),quoteDigest:identifier(quoteDigest,digest),
  preparationDigest:identifier(preparationDigest,digest),signingDigest:identifier(signingDigest,hash),
  relayer:identifier(relayer,address),relayerNonce:text(relayerNonce),required,available,
  baseFee:gasUnits(text(baseFeeWei)),l1Fee:gasUnits(text(l1FeeWei),true),operatorFee:gasUnits(text(operatorFeeWei)),
  unsignedBytes:gasUnits(text(unsignedBundleBytes),true),outerGasLimit:gasUnits(text(outerGasLimit),true),
  observedAt:start,expiresAt:end,evidenceDigest:identifier(evidenceDigest,digest),reportSha256:expected};
}

export function readCompanyBundleSubmission(bytes:Buffer,expected:string,expectedArchiveSha256:string){
 const {status,recorded,broadcastAuthorized,submitted,financialExecutionEnabled,bindingDigest,preparationDigest,
  draftSha256,submissionArchiveSha256,transactionHash,signedNativePayloadSha256,...raw}=read(bytes,expected,8192);
 const binding=common(raw);
 const facts={...binding,preparationDigest:identifier(preparationDigest,digest),draftSha256:identifier(draftSha256,digest),
  submissionArchiveSha256:identifier(submissionArchiveSha256,digest),transactionHash:identifier(transactionHash,hash),
  signedNativePayloadSha256:identifier(signedNativePayloadSha256,digest)};
 if(status!=='VERIFIED_COMPANY_BASE_BUNDLE_SUBMISSION'||[recorded,broadcastAuthorized,submitted,financialExecutionEnabled].some(v=>v!==false)||
  facts.submissionArchiveSha256!==expectedArchiveSha256||gasDigest(['ORIO-COMPANY-BASE-BUNDLE-SUBMISSION/v1',facts])!==bindingDigest)
  throw Error('Invalid company bundle verified submission digest');
 return {binding,...facts,bindingDigest,reportSha256:expected};
}

interface CompanyBundleCompletion {
 transactionId:string;approvalDigest:string;signingDigest:string;archiveSha256:string;
 signedNativePayloadSha256:string;transactionHash:string;completedAt:number;
}

export function companyBundleCompletionDigest(facts:CompanyBundleCompletion){
 return gasDigest(['ORIO-LOCAL-COMPANY-BUNDLE-SIGNING-COMPLETION/v1',facts]);
}

export function readCompanyBundleSigningCompletion(bytes:Buffer,expected:string){
 const {status,completionDigest,broadcastAuthorized,submitted,financialExecutionEnabled,...raw}=read(bytes,expected,4096);
 const facts={transactionId:identifier(raw.transactionId,/^[\x21-\x7e]{1,180}$/),
  approvalDigest:identifier(raw.approvalDigest,digest),signingDigest:identifier(raw.signingDigest,hash),
  archiveSha256:identifier(raw.archiveSha256,digest),signedNativePayloadSha256:identifier(raw.signedNativePayloadSha256,digest),
  transactionHash:identifier(raw.transactionHash,hash),completedAt:raw.completedAt};
 gasReference(facts.transactionId);
 if(status!=='LOCAL_COMPANY_BUNDLE_SIGNING_COMPLETION_PROVEN'||Object.keys(raw).length!==7||
  [broadcastAuthorized,submitted,financialExecutionEnabled].some(value=>value!==false)||
  typeof facts.completedAt!=='number'||!Number.isSafeInteger(facts.completedAt)||facts.completedAt<=0)
  throw Error('Invalid pinned company signing completion');
 const parsed={...facts,completedAt:facts.completedAt};
 if(companyBundleCompletionDigest(parsed)!==completionDigest)throw Error('Invalid company signing completion digest');
 return {...parsed,completionDigest,reportSha256:expected};
}
