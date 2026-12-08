import {Interface,keccak256,sha256} from 'ethers';
import {HttpsReserveReader} from '../../services/control-foundation/src/chain-rpc.ts';
import {chainHash,chainObject,chainQuantity} from '../../services/control-foundation/src/chain-evidence.ts';
import {gasDigest} from '../../services/control-foundation/src/gas-policy.ts';
import {verifySignedBaseWalletOperation} from './base-wallet-signed-operation.mjs';
import {simulateReservedBaseWalletCalls} from './base-wallet-call-simulation.mjs';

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
