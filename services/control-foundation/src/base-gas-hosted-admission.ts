import { createHash, createPublicKey, verify } from 'node:crypto';
import type { PoolClient } from 'pg';
import { chainAddress, chainHash, chainIdentifier } from './chain-evidence.ts';
import { observeFinalizedCompanyOuterRevert,previewFinalizedCompanyBaseGas } from './base-company-bundle-fees.ts';
import type { GasCost } from './gas-policy.ts';
import { hostedGasCloserScope } from './base-gas-close-runtime.ts';

const account='720232346199';
export const hostedGasStager='orio_base_gas_stage_worker';
const digest=/^[a-f0-9]{64}(?![\s\S])/;
const reference=/^[a-zA-Z0-9:_.\/-]{1,180}(?![\s\S])/;
const provider=/^[a-z0-9](?:[a-z0-9.-]{0,125}[a-z0-9])?(?![\s\S])/;
const versionArn=new RegExp(`^arn:aws:lambda:us-east-1:${account}:function:${hostedGasCloserScope.functionName}:[1-9][0-9]{0,11}(?![\\s\\S])`);
const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const validDigest=(value:unknown):value is string=>typeof value==='string'&&digest.test(value)&&value!=='0'.repeat(64);
const scopeKeys=['releaseDigest','contractSetDigest','databaseResourceId','databaseHost','functionVersionArn','codeSha256','policyDigest',
 'firstProvider','secondProvider','settlementKind'] as const;
const keys=[...scopeKeys,'transactionId','operationId','transactionHash','executionRef','quoteDigest',
 'evidenceDigest','signedPayloadDigest','issuedAt','expiresAt'] as const;

type ReceiptInputs=Parameters<typeof previewFinalizedCompanyBaseGas>;
type Reader=ReceiptInputs[0]&{request(method:'eth_getCode',params:unknown[]):Promise<unknown>};
type Target=Pick<HostedGasClosureApproval,typeof scopeKeys[number]>;

export interface HostedGasClosureApproval {
 releaseDigest:string; contractSetDigest:string; databaseResourceId:string; databaseHost:string; functionVersionArn:string; codeSha256:string;
 policyDigest:string; firstProvider:string; secondProvider:string; transactionId:string; operationId:string;
 settlementKind:'SUCCESS'|'COMPANY_PAID_OUTER_REVERT'|'COMPANY_PAID_USEROP_REVERT';
 transactionHash:string; executionRef:string; quoteDigest:string; evidenceDigest:string; signedPayloadDigest:string;
 issuedAt:number; expiresAt:number; signature:string;
}

export function hostedGasClosureApprovalBytes(approval:Omit<HostedGasClosureApproval,'signature'>){
 return Buffer.from(JSON.stringify(['ORIO-BASE-HOSTED-GAS-CLOSURE/v1',account,'8453',
  hostedGasCloserScope.database,hostedGasCloserScope.user,...keys.map(key=>approval[key])]));
}

/** Verify a company-funded outcome against the archived quote, receipt and signed production scope.
 * The result is an admission record for a separate transactional stager. No ledger, signer or AWS calls. */
export async function prepareHostedGasClosureCommand(input:{
 first:Reader;second:Reader;receipt:ReceiptInputs[2];approval:HostedGasClosureApproval;target:Target;
 publicKeyPem:Buffer;expectedTrustSha256:string;runtimeManifest:Buffer;clock?:()=>number
}){
 const {first,second}=input;
 const a=structuredClone(input.approval),target=structuredClone(input.target),receipt=structuredClone(input.receipt);
 const clock=input.clock??Date.now,now=clock();
 if(!a||Object.keys(a).length!==keys.length+1||!keys.every(key=>Object.hasOwn(a,key))||!Object.hasOwn(a,'signature')||
    ![a.releaseDigest,a.contractSetDigest,a.codeSha256,a.policyDigest,a.quoteDigest,a.evidenceDigest,
      a.signedPayloadDigest,input.expectedTrustSha256].every(validDigest)||
    !/^db-[A-Z0-9]{8,64}(?![\s\S])/.test(a.databaseResourceId)||
    !/^orio-base-ledger-prod\.[a-z0-9]+\.us-east-1\.rds\.amazonaws\.com(?![\s\S])/.test(a.databaseHost)||
    !versionArn.test(a.functionVersionArn)||
    !['SUCCESS','COMPANY_PAID_OUTER_REVERT','COMPANY_PAID_USEROP_REVERT'].includes(a.settlementKind)||
    ![a.firstProvider,a.secondProvider].every(id=>typeof id==='string'&&provider.test(id))||
    a.firstProvider===a.secondProvider||first.sourceId!==a.firstProvider||second.sourceId!==a.secondProvider||
    ![a.transactionId,a.operationId].every(id=>typeof id==='string'&&reference.test(id))||
    !/^0x[a-f0-9]{64}(?![\s\S])/.test(a.transactionHash)||!/^eip155:8453:userop:[a-f0-9]{64}(?![\s\S])/.test(a.executionRef)||
    !Number.isSafeInteger(now)||![a.issuedAt,a.expiresAt].every(Number.isSafeInteger)||
    a.issuedAt<=0||a.issuedAt>now||a.expiresAt<=now||a.expiresAt-a.issuedAt>900_000||
    Object.keys(target).length!==scopeKeys.length||!scopeKeys.every(key=>Object.hasOwn(target,key)&&a[key]===target[key])||
    a.transactionId!==receipt.quote.transactionId||a.operationId!==receipt.operationId||
    a.transactionHash!==chainHash(receipt.operation.transactionHash)||a.quoteDigest!==receipt.quote.digest||
    !Buffer.isBuffer(input.publicKeyPem)||!input.publicKeyPem.length||input.publicKeyPem.length>8192||
    sha(input.publicKeyPem)!==input.expectedTrustSha256||
    !Buffer.isBuffer(input.runtimeManifest)||!input.runtimeManifest.length||input.runtimeManifest.length>65_536||
    sha(input.runtimeManifest)!==a.contractSetDigest||typeof a.signature!=='string'||a.signature.length!==88)
   throw Error('Untrusted or expired hosted Base gas approval');
 const key=createPublicKey(input.publicKeyPem),signed=Buffer.from(a.signature,'base64');
 const message=hostedGasClosureApprovalBytes(a);
 if(key.asymmetricKeyType!=='ed25519'||signed.length!==64||signed.toString('base64')!==a.signature||!verify(null,message,key,signed))
   throw Error('Invalid hosted Base gas approval signature');

 const manifest=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(input.runtimeManifest)) as {
  schemaVersion?:number;chainId?:string;contracts?:{role:string;address:string;runtimeSha256:string}[]
 };
 if(manifest?.schemaVersion!==1||manifest.chainId!=='8453'||!Array.isArray(manifest.contracts)||manifest.contracts.length>64)
   throw Error('Invalid hosted Base runtime manifest');
 const contracts=manifest.contracts;
 const proofs=(['entry-point','paymaster'] as const).map(role=>{
  const rows=contracts.filter(row=>row?.role===role);
  const expected=role==='entry-point'?receipt.operation.entryPointAddress:receipt.operation.paymasterAddress;
  if(rows.length!==1||rows[0]?.address!==chainAddress(expected)||!validDigest(rows[0].runtimeSha256))
    throw Error('Hosted gas receipt is outside the approved EntryPoint or paymaster');
  return rows[0];
 });
 const result=await (async()=>{
  if(a.settlementKind!=='COMPANY_PAID_OUTER_REVERT'){
   const included=await previewFinalizedCompanyBaseGas(first,second,receipt);
   if(a.settlementKind==='SUCCESS'?included.projection.status!=='PROJECTED':included.cost.outcome!=='REVERT')
     throw Error('Hosted gas approval does not match eligible finalized evidence');
   return included;
  }
  const failure=await observeFinalizedCompanyOuterRevert(first,second,{...receipt,expectedPaymasterRuntimeSha256:proofs[1]!.runtimeSha256});
  if(failure.holdReleaseEvidence!=='NONCE_UNCHANGED_AFTER_EXPIRY')
    throw Error('Company-paid outer revert requires a finalized unchanged nonce after quote expiry');
  const cost:GasCost={operationId:receipt.operationId,executionRef:'eip155:8453:userop:'+failure.operationHash.slice(2),
    evidenceDigest:failure.evidenceDigest,outcome:'REVERT',executionWei:failure.outer.outerExecutionWei,
    l1DataWei:failure.outer.outerL1Wei,otherNetworkWei:failure.outer.outerOperatorWei};
  return {cost,finalizedBlockHash:failure.outerBlockHash,treasury:{entryPointDecreaseWei:'0',
    relayerReimbursementWei:'0',relayerNetworkExpenseWei:failure.actualNetworkWei,relayerNetChangeWei:failure.relayerNetChangeWei}};
 })();
 if(result.cost.executionRef!==a.executionRef||result.cost.evidenceDigest!==a.evidenceDigest)
   throw Error('Hosted gas approval does not match eligible finalized evidence');
 const block={blockHash:result.finalizedBlockHash,requireCanonical:true};
 await Promise.all([first,second].map(async reader=>{
  for(const item of proofs){
   const code=chainIdentifier(await reader.request('eth_getCode',[item.address,block]),/^0x(?:[a-f0-9]{2}){1,24576}(?![\s\S])/);
   if(sha(Buffer.from(code.slice(2),'hex'))!==item.runtimeSha256)
     throw Error('Hosted gas receipt runtime differs at the finalized block');
  }
 }));
 const finished=clock();
 if(!Number.isSafeInteger(finished)||finished<now||finished>=a.expiresAt)
   throw Error('Hosted Base gas approval expired during observation');
 return {status:'HOSTED_BASE_GAS_COMMAND_VERIFIED' as const,target,login:hostedGasCloserScope.user,transactionId:a.transactionId,
  quoteDigest:a.quoteDigest,signedPayloadDigest:a.signedPayloadDigest,cost:result.cost,treasury:result.treasury,
  finalizedBlockHash:result.finalizedBlockHash,nativeTransactionHash:a.transactionHash,
  relayer:chainAddress(receipt.relayerAddress),bundleCalldataSha256:receipt.bundleCalldataSha256,
  expiresAt:a.expiresAt,approvalDigest:sha(Buffer.concat([message,signed])),ledgerPosted:false as const};
}

/** Stage only from fresh, verified inputs. A report supplied by a caller is not staging authority. */
export async function stageHostedGasClosureCommand(input:Parameters<typeof prepareHostedGasClosureCommand>[0]&{
 connect:()=>Promise<Pick<PoolClient,'query'|'release'>>
}){
 const verified=await prepareHostedGasClosureCommand(input);
 const client=await input.connect();
 try{
  await client.query('BEGIN');
  const identity=(await client.query<{database:string;login:string;effective:string;tls:boolean;primary:boolean}>(`
    SELECT current_database() AS database,session_user AS login,current_user AS effective,
      coalesce((SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()),false) AS tls,
      NOT pg_is_in_recovery() AS primary`)).rows[0];
  if(identity?.database!==hostedGasCloserScope.database||identity.login!==hostedGasStager||identity.effective!==hostedGasStager||
    identity.tls!==true||identity.primary!==true)throw Error('Unexpected hosted gas staging session');
  const payload=JSON.stringify({
   transactionId:verified.transactionId,quoteDigest:verified.quoteDigest,signedPayloadDigest:verified.signedPayloadDigest,
   policyDigest:verified.target.policyDigest,cost:verified.cost,expiresAt:String(verified.expiresAt),
   approvalDigest:verified.approvalDigest,contractSetDigest:verified.target.contractSetDigest,
   firstProvider:verified.target.firstProvider,secondProvider:verified.target.secondProvider,
   nativeTransactionHash:verified.nativeTransactionHash,relayer:verified.relayer,
   entryPointDebitWei:verified.treasury.entryPointDecreaseWei,networkExpenseWei:verified.treasury.relayerNetworkExpenseWei,
   settlementKind:verified.target.settlementKind,
  });
  const result=await client.query<{digest:string}>('SELECT orio_gas.stage_hosted_company_close($1::jsonb) AS digest',[payload]);
  if(result.rows.length!==1||result.rows[0]?.digest!==verified.approvalDigest)throw Error('Unexpected hosted gas staging receipt');
  await client.query('COMMIT');
  return {status:'HOSTED_BASE_GAS_COMMAND_STAGED' as const,approvalDigest:verified.approvalDigest,ledgerPosted:false as const};
 }catch(error){
  try{await client.query('ROLLBACK');}catch{/* An exact retry can determine whether staging committed. */}
  throw error;
 }finally{client.release();}
}
