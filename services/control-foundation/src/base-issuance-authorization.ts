import { createHash, createPublicKey, verify } from 'node:crypto';
import { chainObject } from './chain-evidence.ts';
import { gasDigest } from './gas-policy.ts';
import { verifyRunningBaseLedgerTarget } from './base-ledger-admission.ts';
import type { observeHostedBaseLedgerOpening } from './base-ledger-opening.ts';

type CaptureInput=Parameters<typeof observeHostedBaseLedgerOpening>[0];
type Reconciliation=Awaited<ReturnType<typeof observeHostedBaseLedgerOpening>>;
type Admission=CaptureInput['admission'];
const hash=/^[a-f0-9]{64}(?![\s\S])/;
const chainWord=/^0x[0-9a-f]{64}(?![\s\S])/;
const chainAddress=/^0x[0-9a-f]{40}(?![\s\S])/;
const identifier=/^[A-Za-z0-9:_-]{1,100}(?![\s\S])/;
const decimal=/^(0|[1-9][0-9]{0,77})(?![\s\S])/;
const empty='0'.repeat(64);
const completeBlock=((1n<<256n)-1n).toString();
const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const naturalTime=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>0;
const matches=(value:unknown,pattern:RegExp):value is string=>typeof value==='string'&&pattern.test(value);
const exact=(value:Record<string,unknown>,keys:readonly string[])=>Object.keys(value).length===keys.length&&keys.every(k=>Object.hasOwn(value,k));
function read(bytes:Buffer){
 if(!Buffer.isBuffer(bytes)||!bytes.length||bytes.length>1_048_576)throw Error('Expected bounded private opening evidence');
 return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)) as unknown;
}

const immutableFields=['chainId','projectDeploymentId','releaseDigest','contractSetDigest','approvalSetDigest','commitmentDigest',
 'authorizationId','installationReceiptDigest','databaseResourceId','writerVersionArn','writerCodeSha256Base64'] as const;
function checkEvidence(value:unknown,admission:Admission,approvalSetDigest:string){
 const evidence=chainObject(value);
 const cursor=chainObject(evidence.cursor),head=chainObject(evidence.ledgerHead);
 const gas=chainObject(evidence.gasTreasury);
 if(!exact(evidence,['status',...immutableFields,'runningAwsReadbackDigest','cursor','reserveDigest','ledgerHead','gasTreasury','verifiedAtMs','financialExecutionEnabled'])||
  evidence.status!=='HOSTED_BASE_LEDGER_OPENING_RECONCILED'||evidence.financialExecutionEnabled!==false||
  evidence.chainId!=='8453'||evidence.projectDeploymentId!==admission.configuration.id||evidence.releaseDigest!==admission.releaseDigest||
  evidence.contractSetDigest!==admission.contractSetDigest||evidence.approvalSetDigest!==approvalSetDigest||
  !matches(approvalSetDigest,chainWord)||approvalSetDigest==='0x'+empty||evidence.commitmentDigest!==admission.activationDigest||
  evidence.authorizationId!==admission.authorizationId||evidence.databaseResourceId!==admission.scope.databaseResourceId||
  evidence.writerVersionArn!==admission.scope.functionVersionArn||evidence.writerCodeSha256Base64!==admission.scope.codeSha256Base64||
  ![evidence.installationReceiptDigest,evidence.runningAwsReadbackDigest,evidence.reserveDigest].every(x=>matches(x,hash)&&x!==empty)||
  !naturalTime(evidence.verifiedAtMs)||evidence.verifiedAtMs<admission.issuedAt||evidence.verifiedAtMs>=admission.expiresAt||
  !exact(cursor,['blockNumber','blockHash','timestamp','logIndex'])||!matches(cursor.blockNumber,decimal)||
  BigInt(cursor.blockNumber)<BigInt(admission.cursor.blockNumber)||!matches(cursor.blockHash,chainWord)||cursor.blockHash==='0x'+empty||
  !matches(cursor.timestamp,decimal)||BigInt(cursor.timestamp)===0n||BigInt(cursor.timestamp)*1000n>BigInt(evidence.verifiedAtMs)||
  cursor.logIndex!==completeBlock||!exact(head,['sequence','eventHash'])||!matches(head.sequence,decimal)||!matches(head.eventHash,hash)||
  !exact(gas,['paymaster','depositWei','authorizationId','fundingEvidenceDigest','journalSequence','journalEventHash'])||
  !matches(gas.paymaster,chainAddress)||BigInt(gas.paymaster)===0n||!matches(gas.depositWei,decimal)||
  BigInt(gas.depositWei)===0n||BigInt(gas.depositWei)>BigInt(completeBlock)||
  ![gas.authorizationId,gas.fundingEvidenceDigest,gas.journalEventHash].every(d=>matches(d,hash)&&d!==empty)||
  !matches(gas.journalSequence,decimal)||BigInt(gas.journalSequence)===0n||BigInt(gas.journalSequence)>BigInt(head.sequence)||
  gas.journalSequence===head.sequence&&gas.journalEventHash!==head.eventHash)
  throw Error('Opening reconciliation differs from the approved release and production writer');
 return evidence as unknown as Reconciliation;
}

const payloadKeys=['schemaVersion','purpose','chainId','releaseDigest','contractSetDigest','approvalSetDigest',
 'commitmentDigest','installationAuthorizationId','reconciliationSha256','trustDigest','signerId','issuedAt','expiresAt'] as const;
type OpeningPayload={schemaVersion:1;purpose:'BASE_ISSUANCE_OPENING';chainId:'8453';releaseDigest:string;contractSetDigest:string;
 approvalSetDigest:string;commitmentDigest:string;installationAuthorizationId:string;reconciliationSha256:string;
 trustDigest:string;signerId:string;issuedAt:number;expiresAt:number};
type RequestInput={admission:Admission;approvalSetDigest:string;reconciliationBytes:Buffer;trustBytes:Buffer;expectedTrustDigest:string;
 signerId:string;issuedAt:number;expiresAt:number};
const signingBytes=(payload:OpeningPayload)=>Buffer.from(JSON.stringify(['ORIO-BASE-ISSUANCE-OPENING/v1',...payloadKeys.map(k=>payload[k])]));

export function readBaseIssuanceReconciliation(bytes:Buffer,admission:Admission,approvalSetDigest:string){
 const openingFile=chainObject(read(bytes));
 const evidence=checkEvidence(openingFile.evidence,admission,approvalSetDigest);
 if(!exact(openingFile,['evidence','runningAwsReadback'])||gasDigest(openingFile.runningAwsReadback)!==evidence.runningAwsReadbackDigest)
  throw Error('Opening evidence and AWS readback differ');
 verifyRunningBaseLedgerTarget({...admission.scope,authorizationId:admission.authorizationId},openingFile.runningAwsReadback,evidence.verifiedAtMs);
 return evidence;
}

function prepare(input:RequestInput){
 const {admission,approvalSetDigest,trustBytes,expectedTrustDigest,signerId,issuedAt,expiresAt}=input;
 const evidence=readBaseIssuanceReconciliation(input.reconciliationBytes,admission,approvalSetDigest);
 if(!matches(signerId,identifier)||!naturalTime(issuedAt)||!naturalTime(expiresAt)||expiresAt<=issuedAt||
   expiresAt>admission.expiresAt||issuedAt<evidence.verifiedAtMs||issuedAt-evidence.verifiedAtMs>300_000||
   !matches(expectedTrustDigest,hash)||sha(trustBytes)!==expectedTrustDigest)
  throw Error('Invalid opening signing window, trust pin or reconciliation attachment');
 const registry=read(trustBytes);
 if(!Array.isArray(registry)||!registry.length||registry.length>100)throw Error('Invalid opening approval registry');
 const entries=registry.map(chainObject);
 if(new Set(entries.map(entry=>entry.id)).size!==entries.length)throw Error('Duplicate opening approval signer');
 const signer=entries.find(entry=>entry.id===signerId);
 if(!signer||signer.revoked!==false||!matches(signer.principalId,identifier)||!Array.isArray(signer.roles)||
    !signer.roles.includes('financial')||!signer.roles.includes('operations')||
    typeof signer.publicKeyPem!=='string'||!signer.publicKeyPem.startsWith('-----BEGIN PUBLIC KEY-----'))
  throw Error('Opening signer must hold financial and operations authority');
 const key=createPublicKey(signer.publicKeyPem);
 if(key.asymmetricKeyType!=='ed25519')throw Error('Opening signer must use Ed25519');
 const payload:OpeningPayload={schemaVersion:1,purpose:'BASE_ISSUANCE_OPENING',chainId:'8453',releaseDigest:admission.releaseDigest,
  contractSetDigest:admission.contractSetDigest,approvalSetDigest,commitmentDigest:admission.activationDigest,
  installationAuthorizationId:admission.authorizationId,reconciliationSha256:sha(input.reconciliationBytes),
  trustDigest:expectedTrustDigest,signerId,issuedAt,expiresAt};
 return {payload,key,evidence};
}

/** Public-key-only detached signing request for the exact private reconciliation bytes. */
export function prepareBaseIssuanceOpeningRequest(input:RequestInput){
 const {payload}=prepare(input),bytes=signingBytes(payload);
 return {status:'UNSIGNED_BASE_ISSUANCE_OPENING_REQUEST' as const,payload,signingBytesBase64:bytes.toString('base64'),
  signingBytesSha256:sha(bytes),financialExecutionEnabled:false as const};
}

/** Validate the signed baseline and a fresh independent reconciliation before creating calldata. */
export function verifyBaseIssuanceOpeningAuthorization(input:Omit<RequestInput,'issuedAt'|'expiresAt'|'signerId'>&{
 permit:unknown;fresh:Reconciliation;nowMs:number}){
 const envelope=chainObject(input.permit),p=chainObject(envelope.payload);
 const {nowMs}=input;
 if(!exact(envelope,['payload','signature'])||!exact(p,payloadKeys)||!matches(p.signerId,identifier)||
  !matches(envelope.signature,/^[A-Za-z0-9+/]{86}==(?![\s\S])/)||!naturalTime(nowMs)||
  !naturalTime(p.issuedAt)||!naturalTime(p.expiresAt)||p.issuedAt>nowMs||nowMs>=p.expiresAt)
  throw Error('Malformed or expired issuance opening authorization');
 const {payload,key,evidence}=prepare({...input,signerId:p.signerId,issuedAt:p.issuedAt,expiresAt:p.expiresAt});
 if(gasDigest(p)!==gasDigest(payload))throw Error('Signed opening payload differs from the exact release evidence');
 const signature=Buffer.from(envelope.signature,'base64');
 if(signature.toString('base64')!==envelope.signature||!verify(null,signingBytes(payload),key,signature))
  throw Error('Invalid issuance opening signature');
 const fresh=checkEvidence(input.fresh,input.admission,payload.approvalSetDigest);
 if(immutableFields.some(field=>fresh[field]!==evidence[field])||gasDigest(fresh.gasTreasury)!==gasDigest(evidence.gasTreasury)||
    fresh.verifiedAtMs<evidence.verifiedAtMs||
    fresh.verifiedAtMs>nowMs||nowMs-fresh.verifiedAtMs>300_000||BigInt(fresh.cursor.blockNumber)<BigInt(evidence.cursor.blockNumber)||
    BigInt(fresh.ledgerHead.sequence)<BigInt(evidence.ledgerHead.sequence)||
    fresh.ledgerHead.sequence===evidence.ledgerHead.sequence&&fresh.ledgerHead.eventHash!==evidence.ledgerHead.eventHash||
    fresh.cursor.blockNumber===evidence.cursor.blockNumber&&fresh.cursor.blockHash!==evidence.cursor.blockHash)
  throw Error('Fresh opening reconciliation is stale or differs from the signed installation');
 const expiry=Math.floor(payload.expiresAt/1000);
 if(expiry<=Math.floor(nowMs/1000)||BigInt(expiry)>=1n<<48n)throw Error('Invalid on-chain opening expiry');
 const openingEvidenceDigest='0x'+payload.reconciliationSha256;
 return {openingEvidenceDigest,authorizationExpiresAt:String(expiry),
  calldata:'0x0174d2af'+payload.approvalSetDigest.slice(2)+openingEvidenceDigest.slice(2)+expiry.toString(16).padStart(64,'0'),
  payload,financialExecutionEnabled:false as const};
}
