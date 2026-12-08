import { createHash,createPublicKey,verify } from 'node:crypto';
import type { Pool } from 'pg';
import { gasDigest } from './gas-policy.ts';
import type { GasCost } from './gas-policy.ts';
import { previewFinalizedBaseGas } from './base-gas-reconciliation.ts';
import { baseGasCloserScope as scope } from './base-gas-close-runtime.ts';

const account='720232346199';
const digest=/^[a-f0-9]{64}(?![\s\S])/;
const reference=/^[a-zA-Z0-9:_.\/-]{1,180}(?![\s\S])/;
const maximumApprovalAge=900_000;
const sha=(data:Buffer)=>createHash('sha256').update(data).digest('hex');
export interface BaseGasQualificationApproval {
 transactionId:string;operationId:string;executionRef:string;quoteDigest:string;evidenceDigest:string;
 signedPayloadDigest:string;policyDigest:string;codeSha256:string;issuedAt:number;expiresAt:number;signature:string;
}

/** Offline/detached signature material; the scope is fixed to one qualification worker. */
export function baseGasQualificationApprovalBytes(a:Omit<BaseGasQualificationApproval,'signature'>){
 return Buffer.from(JSON.stringify(['ORIO-BASE-GAS-CLOSURE-QUALIFICATION/v1',account,scope.region,scope.functionName,
  scope.database,scope.user,a.transactionId,a.operationId,a.executionRef,a.quoteDigest,a.evidenceDigest,
  a.signedPayloadDigest,a.policyDigest,a.codeSha256,a.issuedAt,a.expiresAt]));
}

function approve(a:BaseGasQualificationApproval,trust:{publicKeyPem:Buffer;expectedTrustSha256:string;expectedCodeSha256:string},now:number){
 const fields=['transactionId','operationId','executionRef','quoteDigest','evidenceDigest','signedPayloadDigest',
  'policyDigest','codeSha256','issuedAt','expiresAt','signature'];
 if(!a||typeof a!=='object'||Object.keys(a).length!==fields.length||!fields.every(key=>Object.hasOwn(a,key))||
  ![a.transactionId,a.operationId].every(x=>typeof x==='string'&&reference.test(x))||
  !/^eip155:8453:userop:[a-f0-9]{64}(?![\s\S])/.test(a.executionRef)||
  ![a.quoteDigest,a.evidenceDigest,a.signedPayloadDigest,a.policyDigest,a.codeSha256].every(x=>typeof x==='string'&&digest.test(x))||
  !Number.isSafeInteger(now)||now<0||!Number.isSafeInteger(a.issuedAt)||!Number.isSafeInteger(a.expiresAt)||
  a.issuedAt<0||a.issuedAt>now||now>=a.expiresAt||a.expiresAt-a.issuedAt>maximumApprovalAge||
  a.codeSha256!==trust.expectedCodeSha256||!Buffer.isBuffer(trust.publicKeyPem)||trust.publicKeyPem.length>8192||
  sha(trust.publicKeyPem)!==trust.expectedTrustSha256||typeof a.signature!=='string')
  throw Error('Untrusted or expired Base gas qualification approval');
 const key=createPublicKey(trust.publicKeyPem),signature=Buffer.from(a.signature,'base64');
 const bytes=baseGasQualificationApprovalBytes(a);
 if(key.asymmetricKeyType!=='ed25519'||signature.length!==64||signature.toString('base64')!==a.signature||
  !verify(null,bytes,key,signature))throw Error('Invalid Base gas qualification signature');
 return sha(Buffer.concat([bytes,signature]));
}

type FeeInputs=Parameters<typeof previewFinalizedBaseGas>;
type Command={login:string;transactionId:string;quoteDigest:string;signedPayloadDigest:string;policyDigest:string;
 cost:GasCost;expiresAt:number;approvalDigest:string};

export async function prepareBaseGasQualificationCommand(first:FeeInputs[0],second:FeeInputs[1],input:FeeInputs[2],
 approval:BaseGasQualificationApproval,trust:Parameters<typeof approve>[1],clock=Date.now){
 const a=structuredClone(approval),context=structuredClone(input);
 const pinned={...trust,publicKeyPem:Buffer.from(trust.publicKeyPem)};
 const approvalDigest=approve(a,pinned,clock());
 if(a.transactionId!==context.quote.transactionId||a.operationId!==context.operationId||a.quoteDigest!==context.quote.digest)
  throw Error('Base gas approval is for another quote');
 const proof=await previewFinalizedBaseGas(first,second,context);
 if(proof.projection.status!=='PROJECTED'||proof.cost.executionRef!==a.executionRef||proof.cost.evidenceDigest!==a.evidenceDigest)
  throw Error('Base gas approval does not match eligible finalized evidence');
 const finished=clock();
 if(!Number.isSafeInteger(finished)||finished<a.issuedAt||finished>=a.expiresAt)
  throw Error('Base gas qualification approval expired during observation');
 return {login:scope.user,transactionId:a.transactionId,quoteDigest:a.quoteDigest,signedPayloadDigest:a.signedPayloadDigest,
  policyDigest:a.policyDigest,cost:proof.cost,expiresAt:a.expiresAt,approvalDigest} satisfies Command;
}

/** Fixture-only restricted boundary. Preparing cannot close an expense or refund. */
export async function stageLocalBaseGasQualificationCommand(pool:Pool,first:FeeInputs[0],second:FeeInputs[1],input:FeeInputs[2],
 approval:BaseGasQualificationApproval,trust:Parameters<typeof approve>[1]){
 const url=new URL(pool.options.connectionString??'about:blank');
 if(url.protocol!=='postgresql:'||!['127.0.0.1','localhost'].includes(url.hostname)||url.username!=='postgres'||
  url.pathname!=='/'+scope.database||url.search||url.hash)throw Error('Base gas preparation requires the disposable local database');
 const context=structuredClone(input);
 const command=await prepareBaseGasQualificationCommand(first,second,context,approval,trust);
 const client=await pool.connect();
 try{
  await client.query('BEGIN');
  const db=(await client.query<{name:string;login:string}>('SELECT current_database() AS name,session_user AS login')).rows[0];
  if(db?.name!==scope.database||db.login!=='postgres')throw Error('Unexpected Base gas preparer database identity');
  const quote=(await client.query<{quote:unknown}>('SELECT quote FROM orio_gas.reservations WHERE transaction_id=$1 FOR UPDATE',
   [command.transactionId])).rows[0]?.quote;
  if(gasDigest(quote??null)!==gasDigest(context.quote))throw Error('Stored Base gas reservation does not match the approval');
  const binding=(await client.query<{execution_ref:string;signed_payload_digest:string}>(`
   SELECT b.execution_ref,b.signed_payload_digest FROM orio_gas.execution_bindings b
   JOIN orio_gas.submissions s USING(transaction_id,operation_id)
   JOIN orio_gas.signing_preparations p ON p.transaction_id=b.transaction_id AND p.operation_id=b.operation_id
    AND p.prepared_ref=s.execution_ref WHERE b.transaction_id=$1 AND b.operation_id=$2`,
  [command.transactionId,context.operationId])).rows[0];
  if(binding?.execution_ref!==command.cost.executionRef||binding.signed_payload_digest!==command.signedPayloadDigest||
    Date.now()>=command.expiresAt)throw Error('Base gas command binding missing or expired');
  const result=await client.query(`INSERT INTO orio_gas.base_close_commands
   (login_role,transaction_id,quote_digest,signed_payload_digest,policy_digest,cost,expires_at,approval_digest)
   VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,$8) ON CONFLICT DO NOTHING`,
  [command.login,command.transactionId,command.quoteDigest,command.signedPayloadDigest,command.policyDigest,
   JSON.stringify(command.cost),new Date(command.expiresAt),command.approvalDigest]);
  if(result.rowCount===0){
   const prior=await client.query(`SELECT 1 FROM orio_gas.base_close_commands WHERE login_role=$1 AND transaction_id=$2
    AND quote_digest=$3 AND signed_payload_digest=$4 AND policy_digest=$5 AND cost=$6::jsonb AND expires_at=$7 AND approval_digest=$8`,
    [command.login,command.transactionId,command.quoteDigest,command.signedPayloadDigest,command.policyDigest,
      JSON.stringify(command.cost),new Date(command.expiresAt),command.approvalDigest]);
   if(prior.rowCount!==1)throw Error('Conflicting previously staged Base gas command');
  }
  await client.query('COMMIT');
  return {status:'BASE_GAS_QUALIFICATION_COMMAND_STAGED' as const,approvalDigest:command.approvalDigest,financialExecutionEnabled:false};
 }catch(error){try{await client.query('ROLLBACK');}catch{}throw error;}finally{client.release();}
}
