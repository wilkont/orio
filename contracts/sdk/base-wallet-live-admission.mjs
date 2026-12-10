import {createHash} from 'node:crypto';
import {S3Client} from '@aws-sdk/client-s3';
import {Interface,keccak256,sha256} from 'ethers';
import {HttpsReserveReader} from '../../services/control-foundation/src/chain-rpc.ts';
import {chainHash,chainObject,chainQuantity} from '../../services/control-foundation/src/chain-evidence.ts';
import {gasDigest} from '../../services/control-foundation/src/gas-policy.ts';
import {verifySignedBaseWalletOperation} from './base-wallet-signed-operation.mjs';
import {quoteBaseWalletAction} from './base-wallet-quote.mjs';
import {simulateReservedBaseWalletCalls} from './base-wallet-call-simulation.mjs';
import {readExactPrivateArchiveVersion,writeExactPrivateArchiveVersion} from './base-company-bundle-archive-store.mjs';

const views=new Interface([
 'function owner() view returns (address)', 'function ownerRevision() view returns (uint256)',
 'function ownerUsesERC1271() view returns (bool)', 'function reservationSignerUsesERC1271() view returns (bool)',
 'function pendingRecovery() view returns (address,uint48,bytes32)', 'function entryPoint() view returns (address)',
 'function paymaster() view returns (address)', 'function revision() view returns (uint64)',
 'function reservationSigner() view returns (address)', 'function executionEnabled() view returns (bool)',
 'function usedReservations(bytes32) view returns (bool)', 'function getNonce(address,uint192) view returns (uint256)',
 'function balanceOf(address) view returns (uint256)',
]);
const zero='0x'+'0'.repeat(40);
const zeroHash='0x'+'0'.repeat(64);
const ceilings=bytes=>[BigInt(bytes.slice(0,34)),BigInt('0x'+bytes.slice(34))];

/** Observe already-verified scope at the simulation's exact canonical block.
 * This checks state prerequisites, not mempool or EntryPoint validation. */
async function observeBaseWalletAdmission(input,simulation,proof,readers){
 const {operation:op,quoteInput,authorization}=input;
 const roles=new Map(quoteInput.verified.runtime.contracts.map(row=>[row.role,row]));
 const entry=roles.get('entry-point'),paymaster=roles.get('paymaster');
 if(!entry||!paymaster||entry.address!==proof.entryPoint||op.paymasterAndData.slice(0,42)!==paymaster.address||
    !entry.runtimeSha256||!paymaster.runtimeSha256||readers.length!==2||readers[0]===readers[1]||
    readers[0].sourceId===readers[1].sourceId||
    simulation.status!=='BASE_WALLET_CALLS_SIMULATED_ONLY'||simulation.chainId!=='8453'||
    simulation.quoteDigest!==proof.quoteDigest||simulation.operationDigest!==proof.operationDigest||
    simulation.callDigest!==proof.callDigest||simulation.sender!==proof.sender||
    simulation.walletRuntimeHash!==input.expectedWalletRuntimeHash)
  throw Error('Base wallet admission evidence scope differs');
 const {blockHash,blockNumber,blockTimestamp}=simulation;
 const asOf=BigInt(blockTimestamp);
 // The pinned v0.8 EntryPoint rejects timestamp <= validAfter. The
 // application additionally stops at its own exclusive quote expiry.
 if(asOf<=BigInt(proof.validAfter)||asOf>=BigInt(proof.validUntil))
  throw Error('Base wallet permit is outside its validity at the canonical simulation anchor');
 const nonce=BigInt(op.nonce),[verifyGas,callGas]=ceilings(op.accountGasLimits),[,fee]=ceilings(op.gasFees);
 const [pmVerify,postOp]=ceilings('0x'+op.paymasterAndData.slice(42,106));
 const requiredPrefund=(verifyGas+callGas+BigInt(op.preVerificationGas)+pmVerify+postOp)*fee;
 if(requiredPrefund===0n||callGas!==BigInt(simulation.callGasLimit))throw Error('Base wallet admission gas envelope differs');
 const pin={blockHash,requireCanonical:true};
 const block='0x'+BigInt(blockNumber).toString(16);
 const read=async(reader)=>{
  const anchor=async()=>{
   const v=chainObject(await reader.request('eth_getBlockByNumber',[block,false]));
   if(chainHash(v.hash)!==blockHash||String(chainQuantity(v.number))!==blockNumber||String(chainQuantity(v.timestamp))!==blockTimestamp)
    throw Error('Base wallet admission anchor changed');
  };
  if(await reader.request('eth_chainId',[])!=='0x2105')throw Error('Base wallet admission chain differs');
  await anchor();
  const code=async(address,expected,hash=sha256)=>{
   const actual=await reader.request('eth_getCode',[address,pin]);
   if(typeof actual!=='string'||actual.length>49154||!/^0x(?:[0-9a-f]{2})*(?![\s\S])/.test(actual)||
     (expected===null?actual!=='0x':actual==='0x'||hash(actual)!==expected))
    throw Error('Base wallet admission runtime or signer type differs');
  };
  const call=async(to,name,args=[])=>{
   const value=await reader.request('eth_call',[{to,data:views.encodeFunctionData(name,args)},pin]);
   const decoded=views.decodeFunctionResult(name,value);
   if(views.encodeFunctionResult(name,decoded)!==value)throw Error('Noncanonical Base wallet admission readback');
   return decoded;
  };
  const one=async(...args)=>(await call(...args))[0];
  const sender=proof.sender,pm=paymaster.address,ep=entry.address;
  const [owner,ownerRevision,recovery,walletEntry,walletPaymaster,signer,revision,enabled,used,
    currentNonce,deposit,paymasterEntry,ownerUsesERC1271,signerUsesERC1271]=await Promise.all([
   one(sender,'owner'),one(sender,'ownerRevision'),call(sender,'pendingRecovery'),one(sender,'entryPoint'),one(sender,'paymaster'),
   one(pm,'reservationSigner'),one(pm,'revision'),one(pm,'executionEnabled'),one(pm,'usedReservations',[proof.reservationId]),
   one(ep,'getNonce',[sender,nonce>>64n]),one(ep,'balanceOf',[pm]),one(pm,'entryPoint'),
   one(sender,'ownerUsesERC1271'),one(pm,'reservationSignerUsesERC1271'),
   code(sender,input.expectedWalletRuntimeHash,keccak256),code(pm,'0x'+paymaster.runtimeSha256),code(ep,'0x'+entry.runtimeSha256),
   code(authorization.owner,null),code(authorization.treasurySigner,null),
  ]);
  if(ownerUsesERC1271||signerUsesERC1271)throw Error('Base wallet admission enrolled signer type differs');
  if(owner.toLowerCase()!==authorization.owner||String(ownerRevision)!==proof.ownerRevision||
    recovery[0]!==zero||recovery[1]!==0n||recovery[2]!==zeroHash)throw Error('Base wallet owner, revision or recovery has changed');
  if(signer.toLowerCase()!==authorization.treasurySigner||String(revision)!==proof.paymasterRevision||
    !enabled||used||walletEntry.toLowerCase()!==ep||paymasterEntry.toLowerCase()!==ep||walletPaymaster.toLowerCase()!==pm)
   throw Error('Base wallet paymaster binding, revision or reservation has changed');
  if(currentNonce!==nonce||deposit<requiredPrefund)throw Error('Base wallet nonce or paymaster prefund is insufficient');
  await anchor();
  return String(deposit);
 };
 const [first,second]=await Promise.all(readers.map(read));
 const now=(input.clock??Date.now)();
 if(!Number.isSafeInteger(now)||first!==second||now>=Date.parse(input.reservation.quote.expiresAt)||
    BigInt(Math.floor(now/1000))<asOf||BigInt(Math.floor(now/1000))-asOf>15n)
  throw Error('Base wallet admission became stale or providers disagree');
 const facts={chainId:'8453',transactionId:input.reservation.quote.transactionId,
  operationId:input.reservation.quote.operations[0].operationId,sender:proof.sender,quoteDigest:proof.quoteDigest,
  authorizationDigest:input.reservation.authorizationDigest,callDigest:proof.callDigest,
  permitDigest:proof.permitDigest,reservationId:proof.reservationId,simulationDigest:simulation.digest,
  signedEnvelopeDigest:proof.signedEnvelopeDigest,userOperationHash:proof.userOperationHash,
  blockHash,blockNumber,blockTimestamp,requiredPrefundWei:String(requiredPrefund),depositWei:first};
 return {...facts,digest:gasDigest(facts),status:'BASE_SIGNED_WALLET_STATE_PREREQUISITES_MET',
  entryPointValidationVerified:false,bundlerAdmissionVerified:false,submitted:false};
}

/** Run the offline, exact-call and canonical readback checks as one handoff. */
export async function verifyBaseWalletReadyForBundlerCheck(input,transports={}){
 const snapshot=structuredClone({...input,clock:undefined});
 const bound={...snapshot,clock:input.clock};
 if(typeof bound.reservation.authorizationDigest!=='string'||!/^[a-f0-9]{64}(?![\s\S])/.test(bound.reservation.authorizationDigest))
  throw Error('Base wallet handoff requires committed gas authorization evidence');
 const proof=verifySignedBaseWalletOperation(bound,bound.clock);
 const headerOnly={...bound.operation,paymasterAndData:bound.operation.paymasterAndData.slice(0,106)};
 const simulation=await simulateReservedBaseWalletCalls({...bound,userOperation:headerOnly,
  revision:bound.authorization.paymasterRevision},transports.makeSimulationReader);
 const reader=transports.makeStateReader??(config=>new HttpsReserveReader(config));
 return observeBaseWalletAdmission(bound,simulation,proof,[reader(bound.first),reader(bound.second)]);
}

const archiveBucket='orio-base-wallet-admission-720232346199-useast1';
const sha=value=>createHash('sha256').update(value).digest('hex');
const digestPattern=/^[a-f0-9]{64}(?![\s\S])/;
const versionPattern=/^[a-zA-Z0-9._~+/=-]{1,1024}(?![\s\S])/;
const kmsPattern=/^arn:aws:kms:us-east-1:720232346199:key\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?![\s\S])/;
function archiveTarget(reference,scope){
 if(scope?.bucket!==archiveBucket||typeof scope.encryptionKeyArn!=='string'||!kmsPattern.test(scope.encryptionKeyArn)||
    typeof reference?.sha256!=='string'||!digestPattern.test(reference.sha256)||
    !Number.isSafeInteger(reference.bytes)||reference.bytes<1||reference.bytes>16_384)
  throw Error('Invalid private wallet proof archive scope');
 return {scope:{bucket:archiveBucket,encryptionKeyArn:scope.encryptionKeyArn},key:'proof/'+reference.sha256+'.json'};
}

/** Verify the wallet state and build an archive containing no signature or executable operation. */
export async function prepareHostedBaseWalletAdmission(input,transports={}){
 const bound={...structuredClone({...input,clock:undefined}),clock:input.clock};
 const {contractSetDigest,sources}=bound.quoteInput.verified.runtime;
 const [firstProvider,secondProvider]=[bound.first.sourceId,bound.second.sourceId];
 if(typeof contractSetDigest!=='string'||!digestPattern.test(contractSetDigest)||
    !Array.isArray(sources)||sources.length!==2||sources[0]!==firstProvider||sources[1]!==secondProvider)
   throw Error('Hosted wallet admission requires the release-bound Base readers');
 const report=await verifyBaseWalletReadyForBundlerCheck(bound,transports);
 const {quote,walletActionDigest,feeBasisDigest}=quoteBaseWalletAction(bound.quoteInput);
 if(quote.digest!==report.quoteDigest)throw Error('Archived wallet pricing differs from the committed quote');
 const operation={nonce:bound.operation.nonce,paymaster:bound.operation.paymasterAndData.slice(0,42)};
 const pricing={walletActionDigest,feeBasisDigest};
 const bytes=Buffer.from(JSON.stringify({schemaVersion:1,contractSetDigest,firstProvider,secondProvider,operation,report,pricing})+'\n');
 return {bytes,reference:{sha256:sha(bytes),bytes:bytes.length}};
}

/** Conditional, single-attempt archival. A caller must reconcile the exact object key after an ambiguous write. */
export async function retainHostedBaseWalletAdmission(prepared,approvedScope,options={}){
 const {bytes,reference}=structuredClone(prepared);
 const archive=archiveTarget(reference,approvedScope);
 if(!(bytes instanceof Uint8Array)||bytes.length!==reference.bytes||sha(bytes)!==reference.sha256)
  throw Error('Wallet proof bytes differ from their prepared digest');
 const client=options.client??new S3Client({region:'us-east-1',maxAttempts:1,ignoreConfiguredEndpointUrls:true});
 try{return await writeExactPrivateArchiveVersion(client,archive.scope,archive.key,bytes,reference);}
 finally{if(!options.client)client.destroy();}
}

/** Read only the specified immutable proof version from the private archive. */
export async function readHostedBaseWalletAdmissionArchive(reference,approvedScope,options={}){
 reference=structuredClone(reference);
 const archive=archiveTarget(reference,approvedScope);
 if(typeof reference.versionId!=='string'||reference.versionId==='null'||!versionPattern.test(reference.versionId))
  throw Error('Hosted wallet admission requires a retained proof version');
 const storage=options.client??new S3Client({region:'us-east-1',maxAttempts:2,ignoreConfiguredEndpointUrls:true});
 try{return await readExactPrivateArchiveVersion(storage,archive.scope,archive.key,reference);}
 finally{if(!options.client)storage.destroy();}
}

/** Trusted private stager. Reads and authenticates the exact retained version
 * before opening a scoped database connection. No bundler endpoint is used. */
export async function bindHostedBaseWalletAdmission(reference,approvedScope,connect,options={}){
 reference=structuredClone(reference);
 approvedScope=structuredClone(approvedScope);
 const proofFile=await readHostedBaseWalletAdmissionArchive(reference,approvedScope,options);
 let envelope;
 try{envelope=chainObject(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(proofFile)));}
 finally{proofFile.fill(0);}
 const {schemaVersion,contractSetDigest,firstProvider,secondProvider,report}=envelope;
 const {status,entryPointValidationVerified,bundlerAdmissionVerified,submitted,...facts}=chainObject(report);
 const {digest,...hashedFacts}=facts;
 if(schemaVersion!==1||status!=='BASE_SIGNED_WALLET_STATE_PREREQUISITES_MET'||
    [entryPointValidationVerified,bundlerAdmissionVerified,submitted].some(value=>value!==false)||
    facts.chainId!=='8453'||typeof digest!=='string'||digest!==gasDigest(hashedFacts)||
    contractSetDigest!==approvedScope.contractSetDigest||firstProvider!==approvedScope.firstProvider||
    secondProvider!==approvedScope.secondProvider||firstProvider===secondProvider)
  throw Error('Retained wallet proof differs from the approved Base deployment');
 const reportSha256=reference.sha256,archiveVersion=reference.versionId;
 const {transactionId,operationId,sender,quoteDigest,authorizationDigest,callDigest,permitDigest,reservationId,
  userOperationHash,signedEnvelopeDigest,blockTimestamp,requiredPrefundWei}=facts;
 const command={transactionId,operationId,sender,quoteDigest,authorizationDigest,callDigest,permitDigest,reservationId,
  userOperationHash,signedEnvelopeDigest,reportSha256,admissionDigest:digest,blockTimestamp,requiredPrefundWei,
  contractSetDigest,firstProvider,secondProvider,archiveVersion};
 const client=await connect();
 try{
  await client.query('BEGIN');
  const identity=(await client.query(`SELECT current_database() AS db,session_user AS login,current_user AS effective,
    coalesce((SELECT ssl FROM pg_catalog.pg_stat_ssl WHERE pid=pg_backend_pid()),false) AS tls,
    NOT pg_is_in_recovery() AS primary`)).rows[0];
  if(identity?.db!=='orio_base_ledger'||identity.tls!==true||identity.primary!==true||
     identity.login!=='orio_base_wallet_admission_worker'||identity.effective!==identity.login)
   throw Error('Unexpected private hosted wallet admission session');
  const {rows}=await client.query('SELECT orio_gas.bind_hosted_base_wallet_admission($1::jsonb) AS receipt',[JSON.stringify(command)]);
  const expected={status:'HOSTED_BASE_WALLET_BINDING_RECORDED',executionRef:'eip155:8453:userop:'+userOperationHash.slice(2),
   admissionDigest:digest,reportSha256,archiveVersion,broadcastAuthorized:false,financialExecutionEnabled:false};
  if(rows.length!==1||gasDigest(rows[0]?.receipt)!==gasDigest(expected))throw Error('Wallet binding receipt differs from the exact report');
  if((await client.query('COMMIT')).command!=='COMMIT')throw Error('Hosted wallet admission commit must be reconciled');
  return {receipt:expected};
 }catch(error){
  try{await client.query('ROLLBACK');}catch{/* Inspect the immutable binding if commit was ambiguous. */}
  throw error;
 }finally{client.release();}
}
