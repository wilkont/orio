import { createHash,createPublicKey,verify } from 'node:crypto';
import { dispatchIdentityQuery } from '../../services/control-foundation/src/base-wallet-dispatch-access.ts';
import { gasDigest } from '../../services/control-foundation/src/gas-policy.ts';
import { previewRecoveredHostedWalletGas } from './base-wallet-dispatch-gas.mjs';

const database='orio_base_ledger';
const login='orio_base_wallet_gas_stager';
const scopeKeys=['databaseHost','databaseResourceId','functionVersionArn','codeSha256'];
const approvalKeys=['evidenceDigest','issuedAt','expiresAt','signature'];
const digest=/^(?!0{64}$)[a-f0-9]{64}(?![\s\S])/;
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const approvalKeyArn=/^arn:aws:kms:us-east-1:720232346199:key\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![\s\S])/;
const signingAlgorithm='ED25519_SHA_512';
const postingWindowMs=300_000;

export function walletGasClosureApprovalBytes(target,{evidenceDigest,issuedAt,expiresAt}){
 return Buffer.from(JSON.stringify(['ORIO-BASE-HOSTED-WALLET-GAS-CLOSURE/v1','8453',database,login,
  ...scopeKeys.map(key=>target[key]),evidenceDigest,issuedAt,expiresAt]));
}

function verifiedApprovalKey(target,trustKey,trustKeySha256){
 if(!target||Object.keys(target).length!==scopeKeys.length||!scopeKeys.every(key=>Object.hasOwn(target,key)&&typeof target[key]==='string')||
    !digest.test(target.codeSha256)||
    !/^db-[A-Z0-9]{8,64}(?![\s\S])/.test(target.databaseResourceId)||
    !/^orio-base-ledger-prod\.[a-z0-9]+\.us-east-1\.rds\.amazonaws\.com(?![\s\S])/.test(target.databaseHost)||
    !/^arn:aws:lambda:us-east-1:720232346199:function:orio-base-wallet-gas-stage-prod:[1-9][0-9]{0,11}(?![\s\S])/.test(target.functionVersionArn)||
    !Buffer.isBuffer(trustKey)||!trustKey.length||trustKey.length>8192||sha(trustKey)!==trustKeySha256)
  throw Error('Untrusted hosted wallet gas approval scope');
 const key=createPublicKey(trustKey);
 if(key.asymmetricKeyType!=='ed25519')throw Error('Hosted wallet gas approval key must use Ed25519');
 return key;
}

function verifyApproval(approval,target,trustKey,trustKeySha256,now){
 if(!approval||Object.keys(approval).length!==approvalKeys.length||!approvalKeys.every(key=>Object.hasOwn(approval,key))||
    !digest.test(approval.evidenceDigest)||
    ![now,approval.issuedAt,approval.expiresAt].every(Number.isSafeInteger)||approval.issuedAt<=0||
    approval.issuedAt>now||approval.expiresAt<=now||approval.expiresAt-approval.issuedAt>900_000||
    typeof approval.signature!=='string'||approval.signature.length!==88)
  throw Error('Untrusted or expired hosted wallet gas approval');
 const signature=Buffer.from(approval.signature,'base64'),message=walletGasClosureApprovalBytes(target,approval);
 const key=verifiedApprovalKey(target,trustKey,trustKeySha256);
 if(signature.length!==64||signature.toString('base64')!==approval.signature||
    !verify(null,message,key,signature))throw Error('Invalid hosted wallet gas approval signature');
 return sha(Buffer.concat([message,signature]));
}

/** Private issuer. The KMS request is constructed from the independently
 * recovered evidence. Callers cannot supply the message or an expiry. */
export async function issueHostedWalletGasClosureApproval(input,{
 target,trustKey,trustKeySha256,keyArn,transport,approvalIssuanceEnabled=false,connectRead,fetchImplementation,clock=Date.now,
}){
 if(approvalIssuanceEnabled!==true||typeof keyArn!=='string'||!approvalKeyArn.test(keyArn)||typeof transport?.request!=='function')
  throw Error('Hosted wallet gas approval issuance is disabled or unbound');
 const scope=structuredClone(target),key=verifiedApprovalKey(scope,trustKey,trustKeySha256);
 const projected=await previewRecoveredHostedWalletGas(input,{connect:connectRead,fetchImplementation});
 if(!projected.closureEvidence)throw Error('No eligible finalized wallet gas evidence for approval');
 const evidenceDigest=gasDigest(projected.closureEvidence);
 try{
  const metadata=await transport.request('GetPublicKey',{KeyId:keyArn});
  if(metadata?.KeyId!==keyArn||metadata.KeySpec!=='ECC_NIST_EDWARDS25519'||metadata.KeyUsage!=='SIGN_VERIFY'||
     !Array.isArray(metadata.SigningAlgorithms)||!metadata.SigningAlgorithms.includes(signingAlgorithm)||
     !(metadata.PublicKey instanceof Uint8Array)||!key.export({format:'der',type:'spki'}).equals(metadata.PublicKey))
   throw Error('Unexpected protected wallet gas approval key');
  const issuedAt=clock(),expiresAt=issuedAt+postingWindowMs;
  if(!Number.isSafeInteger(issuedAt)||issuedAt<=0||!Number.isSafeInteger(expiresAt))
   throw Error('Invalid wallet gas issuer clock');
  const approval={evidenceDigest,issuedAt,expiresAt},message=walletGasClosureApprovalBytes(scope,approval);
  const signed=await transport.request('Sign',{KeyId:keyArn,Message:Buffer.from(message),MessageType:'RAW',SigningAlgorithm:signingAlgorithm});
  const finished=clock();
  if(signed?.KeyId!==keyArn||signed.SigningAlgorithm!==signingAlgorithm||!(signed.Signature instanceof Uint8Array)||
     signed.Signature.length!==64||!verify(null,message,key,signed.Signature)||!Number.isSafeInteger(finished)||
     finished<issuedAt||finished>=expiresAt)
   throw Error('Invalid protected wallet gas approval signature');
  return {approval:{...approval,signature:Buffer.from(signed.Signature).toString('base64')},ledgerPosted:false};
 }catch{
  throw Error('Protected wallet gas approval unavailable');
 }
}

/** Host configuration supplies the two restricted database connectors, the
 * authenticated release and archive material and the pinned approval key. */
export async function stageHostedWalletGasClosure(input,{
 target,trustKey,trustKeySha256,connectRead,connectStage,fetchImplementation,clock=Date.now,
}){
 const approval=structuredClone(input.approval),started=clock();
 const approvalDigest=verifyApproval(approval,structuredClone(target),trustKey,trustKeySha256,started);
 const recovered=await previewRecoveredHostedWalletGas(input,{connect:connectRead,fetchImplementation});
 if(!recovered.closureEvidence||gasDigest(recovered.closureEvidence)!==approval.evidenceDigest)
  throw Error('Hosted wallet gas approval differs from the finalized projection');

 const client=await connectStage();
 try{
  await client.query('BEGIN');
  const {rows:[identity]}=await client.query(dispatchIdentityQuery);
  if(identity?.db!==database||identity.login!==login||identity.effective!==login||
    identity.tls!==true||identity.primary!==true)throw Error('Unexpected hosted wallet gas staging session');
  const observed=clock();
  if(!Number.isSafeInteger(observed)||observed<started||observed>=approval.expiresAt)
   throw Error('Hosted wallet gas approval expired during staging');
  const {command}=recovered.closureEvidence;
  const {rows}=await client.query('SELECT orio_gas.stage_hosted_wallet_close($1::jsonb) AS digest',[
   JSON.stringify({...command,approvalDigest,expiresAtMs:String(approval.expiresAt)}),
  ]);
  if(rows.length!==1||rows[0]?.digest!==approvalDigest)throw Error('Unexpected hosted wallet gas staging receipt');
  if((await client.query('COMMIT')).command!=='COMMIT')throw Error('Hosted wallet gas staging commit must be reconciled');
  return {status:'HOSTED_BASE_WALLET_GAS_COMMAND_STAGED',approvalDigest,ledgerPosted:false};
 }catch(error){
  try{await client.query('ROLLBACK');}catch{/* An exact, still-authorized retry can confirm an uncertain commit. */}
  throw error;
 }finally{client.release();}
}
