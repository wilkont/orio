import {createHash,generateKeyPairSync,randomBytes,sign} from 'node:crypto';
import {Transaction,Wallet,id} from 'ethers';
import {gasDigest} from '../../services/control-foundation/src/gas-policy.ts';
import {attachGasConsents} from '../sdk/gas-permit.mjs';
import {prepareBaseWalletAction,prepareReservedBaseWalletPermit,quoteBaseWalletAction} from '../sdk/base-wallet-quote.mjs';
import {baseAccountAuthorizationHash,basePackedUserOperationHash} from '../sdk/base-wallet-signed-operation.mjs';
import {prepareUnsignedCompanyBaseBundle} from '../sdk/base-company-bundle-submission.mjs';
import {
 companyBundleArchiveAuthorizationBytes,companyBundleArchiveWriteAuthorizationBytes,
 storeVersionedCompanyBaseBundleArchive,verifyVersionedCompanyBaseBundleSubmission,
} from '../sdk/base-company-bundle-archive-store.mjs';

const entryPoint='0x4337084d9e255ff0702461cf8895ce9e3b5ff108';
const master='0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const nonce='9007199254740000';
const sha=data=>createHash('sha256').update(data).digest('hex');
const wallet=()=>new Wallet('0x'+randomBytes(32).toString('hex'));
const address=()=>wallet().address.toLowerCase();
const decimalTime=seconds=>new Date(seconds*1000).toISOString();
const pack=(a,b)=>a.toString(16).padStart(32,'0')+b.toString(16).padStart(32,'0');

/** Build a synthetic wallet operation against the caller's disposable reservation. */
export async function prepareSyntheticCompanyBundle({qualificationId,keys,loadReservation,localVm},clock=Date.now){
 if(typeof qualificationId!=='string'||!/^[a-f0-9]{32}(?![\s\S])/.test(qualificationId))
  throw Error('Use the qualification ID pinned for the archive stack');
 const issued=clock();
 if(!Number.isSafeInteger(issued)||issued<5000)throw Error('Invalid fixture clock');
 const seconds=Math.floor(issued/1000),estimatedAt=decimalTime(seconds-5),expiresAt=decimalTime(seconds+55);
 const transactionId='archive-qualification:'+qualificationId;
 const sender=localVm?.sender??address();
 const roles={controller:address(),currency:localVm?.currency??address(),'reserve-vault':address(),master,'withdrawal-claims':address(),
  'entry-point':entryPoint,paymaster:localVm?.paymaster??address(),'wallet-factory':localVm?.factory??address()};
 const snapshot=id('synthetic archive checkpoint '+qualificationId),runtimeDigest=sha(Buffer.from('synthetic fixture'));
 const verified={configuration:{chainId:'8453',controller:roles.controller,currency:roles.currency,vault:roles['reserve-vault'],
  master,claims:roles['withdrawal-claims']},runtime:{status:'VERIFIED_LISTED_RUNTIME_ONLY',chainId:'8453',
  contractSetDigest:sha(Buffer.from(qualificationId)),blockHash:snapshot,blockNumber:'1',blockTimestamp:String(seconds-5),
  contracts:Object.entries(roles).map(([role,address])=>({role,address,runtimeSha256:sha(Buffer.from('6000','hex'))}))},
 approvalSetDigest:id('synthetic qualification '+qualificationId),openingEvidenceDigest:id('synthetic issuance opening '+qualificationId)};
 const phase='TRANSFER',input={recipient:address(),atoms:'1'};
 const action=prepareBaseWalletAction(verified,sender,phase,input);
 const quoteInput={verified,account:sender,phase,input,companyRelayer:keys.relayer.address.toLowerCase(),now:new Date(issued).toISOString(),
  estimate:{...action,operationId:'synthetic-transfer',estimatedAt,expiresAt,
   feeObservation:{status:'UNFINALIZED_PRICE_ESTIMATE_ONLY',chainId:'8453',oracle:'0x420000000000000000000000000000000000000f',
    blockNumber:'1',blockHash:snapshot,blockTimestamp:String(seconds-5),baseFeeWei:'100000',l1FeeWei:'20000000000',
    operatorFeeWei:'0',unsignedBundleBytes:'2048',outerGasLimit:'1200000',sources:['synthetic-one','synthetic-two']},
   feePolicy:{bundleOperationCount:1,executionGasLimit:'1200000',preVerificationGas:'50000',maxFeePerGasWei:'1000000',
    maxPriorityFeePerGasWei:'100000',bufferBps:10000,policyDigest:runtimeDigest,coverageDigest:runtimeDigest,attribution:{mode:'SEPARATE'}}},
  charge:{transactionId,paymentAsset:'erc20:8453:'+master,paymentKind:'STABLECOIN',paymentMethod:'PREPAID',
   rate:{unitsNumerator:'3',weiDenominator:'1000000000',evidenceDigest:runtimeDigest}}};
 const {quote}=quoteBaseWalletAction(quoteInput);
 const reservation=await loadReservation(quote);
 const authorization={wallet:sender,owner:keys.owner.address.toLowerCase(),ownerRevision:localVm?.ownerRevision??'1',ownerKind:'EOA',
  treasurySigner:keys.reservation.address.toLowerCase(),treasurySignerKind:'EOA',paymasterRevision:localVm?.paymasterRevision??'1',recoveryPending:false};
 const operation={sender,nonce:'0',initCode:'0x',callData:action.callData,accountGasLimits:'0x'+pack(400000,300000),
  preVerificationGas:'50000',gasFees:'0x'+pack(100000,1000000),
  paymasterAndData:roles.paymaster+pack(100000,50000),signature:'0x'};
 const permit=prepareReservedBaseWalletPermit(quoteInput,reservation,operation,authorization.paymasterRevision);
 operation.paymasterAndData=attachGasConsents(permit,
  keys.owner.signingKey.sign(baseAccountAuthorizationHash(sender,authorization.ownerRevision,permit.digest)).serialized,
  keys.reservation.signingKey.sign(permit.digest).serialized);
 operation.signature=keys.owner.signingKey.sign(baseAccountAuthorizationHash(sender,authorization.ownerRevision,basePackedUserOperationHash(operation))).serialized;
 return {input:{quoteInput,reservation,operation,authorization,relayerNonce:nonce},permit,issued,expiresAt,transactionId,quote};
}

/** Synthetic-only fixture for the approved AWS archive scope. This closure
 * retains no real company signing material and exposes no transaction bytes. */
export async function prepareCompanyArchiveQualificationFixture({qualificationId,bucket,encryptionKeyArn},clock=Date.now){
 if(typeof bucket!=='string'||!/^orio-base-archive-q-[a-z0-9]{8,30}(?![\s\S])/.test(bucket))
  throw Error('Use a dedicated qualification archive bucket');
 const keys={owner:wallet(),reservation:wallet(),relayer:wallet()};
 const evidence=sha(Buffer.from('synthetic fixture'));
 const {input,issued,expiresAt,transactionId,quote}=await prepareSyntheticCompanyBundle({qualificationId,keys,
  loadReservation:async quote=>({quote,reserveReceipt:{sequence:'1',requestHash:evidence,eventHash:evidence},authorizationDigest:evidence})},clock);
 const draft=prepareUnsignedCompanyBaseBundle(input,()=>issued);
 const native=Transaction.from(draft.unsignedType2);
 native.signature=keys.relayer.signingKey.sign(native.unsignedHash);
 const draftBytes=Buffer.from(JSON.stringify(draft));
 const archiveBytes=Buffer.from(JSON.stringify({schemaVersion:1,preparationDigest:draft.preparationDigest,signedTransaction:native.serialized}));
 const auth=generateKeyPairSync('ed25519');
 const publicKeyPem=Buffer.from(auth.publicKey.export({format:'pem',type:'spki'}));
 const trust={publicKeyPem,expectedPublicKeySha256:sha(publicKeyPem)};
 const scope={bucket,encryptionKeyArn};
 const reference=bytes=>({sha256:sha(bytes),bytes:bytes.length});
 const approvedScope={...scope,transactionId,quoteDigest:quote.digest,preparationDigest:draft.preparationDigest};
 const signed=(body,encode)=>({...body,signature:sign(null,encode(body),auth.privateKey).toString('base64')});

 // The exact confirmed S3 response stays inside this process between the two independent role sessions.
 let stored,writeStarted=false,closed=false;
 const requireClient=client=>{
  if(closed||!client||typeof client.send!=='function')throw Error('The fixture needs an active scoped archive client');
 };
 return {
  reservationDigest:gasDigest(transactionId),
  async write(client){
   requireClient(client);
   if(writeStarted)throw Error('The fixture write was already attempted');
   writeStarted=true;
   const approval=signed({...approvedScope,draft:reference(draftBytes),submission:reference(archiveBytes),
    issuedAt:issued,expiresAt:Date.parse(expiresAt)},companyBundleArchiveWriteAuthorizationBytes);
   stored=await storeVersionedCompanyBaseBundleArchive({scope,trust,approval,draftBytes,archiveBytes},{client,clock});
   return structuredClone(stored);
  },
  async read(client){
   requireClient(client);
   if(stored?.status!=='VERSIONED_COMPANY_BUNDLE_ARCHIVE_STORED')throw Error('No exact stored fixture version pair to verify');
   const issuedAt=clock();
   const approval=signed({...approvedScope,...stored.versions,submissionVerifiedAt:stored.submissionVerifiedAt,
    issuedAt,expiresAt:issuedAt+60_000},companyBundleArchiveAuthorizationBytes);
   return verifyVersionedCompanyBaseBundleSubmission({scope,trust,approval},{client,clock});
  },
  close(){closed=true;draftBytes.fill(0);archiveBytes.fill(0);},
 };
}
