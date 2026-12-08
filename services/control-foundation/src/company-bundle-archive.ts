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
 return {binding,preparationDigest,draftSha256:expected};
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
