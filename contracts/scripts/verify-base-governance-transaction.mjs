import {createHash} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {AbiCoder,Interface,Transaction,ZeroHash,keccak256} from 'ethers';
import {boundedFile} from './prepare-base-wallet-factory.mjs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const address=/^0x[0-9a-f]{40}(?![\s\S])/;
const digest=/^[0-9a-f]{64}(?![\s\S])/;
const hash=/^0x[0-9a-f]{64}(?![\s\S])/;
const hex=/^0x(?:[0-9a-f]{2})+(?![\s\S])/;
const timelock=new Interface([
 'function schedule(address,uint256,bytes,bytes32,bytes32,uint256)',
 'function execute(address,uint256,bytes,bytes32,bytes32) payable',
]);
const issuance=new Interface(['function commitLaunch(bytes32,uint48)','function openIssuance(bytes32,bytes32,uint48)']);
const matches=(pattern,value)=>typeof value==='string'&&pattern.test(value);
const pinned=(bytes,expected)=>Buffer.isBuffer(bytes)&&bytes.length>0&&bytes.length<=65536&&
 typeof expected==='string'&&digest.test(expected)&&sha(bytes)===expected;
const decode=bytes=>new TextDecoder('utf-8',{fatal:true}).decode(bytes);
const exact=(x,keys)=>x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===keys.length&&
 keys.every(key=>Object.hasOwn(x,key));

/** The trusted operator pins a fresh preflight and a separately approved fee
 * envelope. This offline verifier neither refreshes chain state nor broadcasts. */
export function verifyBaseGovernanceTransaction(input){
 const {draftBytes,expectedDraftDigest,envelopeBytes,expectedEnvelopeDigest,signedBytes,nowMs=Date.now()}=input;
 if(!pinned(draftBytes,expectedDraftDigest)||!pinned(envelopeBytes,expectedEnvelopeDigest))
  throw Error('Governance draft or fee envelope differs from trusted pins');
 const draft=JSON.parse(decode(draftBytes)), approved=JSON.parse(decode(envelopeBytes));
 const txDraft=draft?.timelock;
 const scheduling=txDraft?.status==='UNSIGNED_TIMELOCK_SCHEDULE';
 if(!exact(approved,['schemaVersion','draftDigest','operationId','stage','signer','unsignedType2','expiresAtMs','maximumL1FeeWei','maximumOperatorFeeWei'])||
    approved.schemaVersion!==1||approved.draftDigest!==expectedDraftDigest||!matches(hash,approved.operationId)||
    approved.operationId!==txDraft?.operationId||approved.stage!==(scheduling?'schedule':'execute')||
    (!scheduling&&txDraft?.status!=='UNSIGNED_TIMELOCK_EXECUTION')||
    !['UNSIGNED_ACTIVATION_DRAFT','UNSIGNED_ISSUANCE_OPENING_DRAFT'].includes(draft.status)||draft.financialExecutionEnabled!==false||draft.chainId!=='8453'||
    !matches(address,approved.signer)||!matches(address,txDraft.to)||txDraft.to!==draft.authority||txDraft.value!=='0'||
    !matches(hex,txDraft.data)||!matches(/^[1-9][0-9]{0,14}(?![\s\S])/,draft.authorizationExpiresAt)||
    !Number.isSafeInteger(nowMs)||nowMs<0||!Number.isSafeInteger(approved.expiresAtMs)||
    approved.expiresAtMs<=nowMs||BigInt(approved.expiresAtMs)>BigInt(draft.authorizationExpiresAt)*1000n||
    ![approved.maximumL1FeeWei,approved.maximumOperatorFeeWei].every(x=>typeof x==='string'&&
      /^(0|[1-9][0-9]{0,32})(?![\s\S])/.test(x))||approved.maximumL1FeeWei==='0'||
    !Array.isArray(draft.governance?.[scheduling?'proposers':'executors'])||
    !draft.governance[scheduling?'proposers':'executors'].includes(approved.signer))
  throw Error('Governance approval scope, role or expiry is invalid');
 const opening=draft.status==='UNSIGNED_ISSUANCE_OPENING_DRAFT';
 if(!matches(hash,draft.approvalSetDigest)||draft.approvalSetDigest===ZeroHash||
    opening&&(!matches(hash,draft.openingEvidenceDigest)||draft.openingEvidenceDigest===ZeroHash))
  throw Error('Missing exact governance commitment digest');
 const expiry=BigInt(draft.authorizationExpiresAt);
 const required=opening?issuance.encodeFunctionData('openIssuance',[draft.approvalSetDigest,draft.openingEvidenceDigest,expiry]):
   issuance.encodeFunctionData('commitLaunch',[draft.approvalSetDigest,expiry]);
 const args=[...timelock.decodeFunctionData(approved.stage,txDraft.data)];
 const [target,value,action,predecessor,salt,delay]=args;
 const actualId=keccak256(AbiCoder.defaultAbiCoder().encode(['address','uint256','bytes','bytes32','bytes32'],args.slice(0,5)));
 if(timelock.encodeFunctionData(approved.stage,args)!==txDraft.data||target.toLowerCase()!==draft.target||value!==0n||
    action!==required||action!==draft.calldata||predecessor!==ZeroHash||txDraft.predecessor!==ZeroHash||salt!==txDraft.salt||
    actualId!==approved.operationId||scheduling&&String(delay)!==draft.minimumTimelockDelay)
  throw Error('Timelock action differs from the exact activation commitment');
 if(typeof approved.unsignedType2!=='string'||!hex.test(approved.unsignedType2)||
    !Buffer.isBuffer(signedBytes)||!signedBytes.length||signedBytes.length>65536)throw Error('Invalid type-2 encoding');
 const raw=decode(signedBytes);
 if(!hex.test(raw))throw Error('Invalid canonical signed transaction bytes');
 const unsigned=Transaction.from(approved.unsignedType2),signed=Transaction.from(raw);
 if(unsigned.type!==2||unsigned.isSigned()||unsigned.unsignedSerialized!==approved.unsignedType2||
    unsigned.chainId!==8453n||unsigned.to?.toLowerCase()!==txDraft.to||unsigned.value!==0n||
    unsigned.data!==txDraft.data||unsigned.accessList?.length!==0||
    unsigned.gasLimit<21000n||unsigned.gasLimit>100000000n||
    unsigned.maxFeePerGas===null||unsigned.maxFeePerGas<=0n||
    unsigned.maxPriorityFeePerGas===null||unsigned.maxPriorityFeePerGas>unsigned.maxFeePerGas)
  throw Error('Approved type-2 envelope differs from the exact zero-value timelock call');
 if(!signed.isSigned()||signed.serialized!==raw||signed.unsignedSerialized!==unsigned.unsignedSerialized||
    signed.from?.toLowerCase()!==approved.signer)
  throw Error('Signed governance envelope differs from the approved transaction or signer');
 return {status:'VERIFIED_SIGNED_GOVERNANCE_TRANSACTION_OFFLINE',chainId:'8453',stage:approved.stage,
  operationId:approved.operationId,signingDigest:unsigned.unsignedHash,transactionHash:signed.hash,signedArchiveDigest:sha(signedBytes),
  draftDigest:expectedDraftDigest,envelopeDigest:expectedEnvelopeDigest,expiresAtMs:approved.expiresAtMs,
  feePlanningCeilingWei:String(unsigned.gasLimit*unsigned.maxFeePerGas+BigInt(approved.maximumL1FeeWei)+BigInt(approved.maximumOperatorFeeWei)),
  freshChainStateVerified:false,onchainAllInFeeCap:false,submitted:false};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const [draft,expectedDraftDigest,envelope,expectedEnvelopeDigest,signed,output]=process.argv.slice(2);
 try{
  if(process.argv.length!==8||!output?.endsWith('.json'))throw Error();
  const [draftBytes,envelopeBytes,signedBytes]=await Promise.all([draft,envelope,signed].map(path=>boundedFile(path,65536)));
  const result=verifyBaseGovernanceTransaction({draftBytes,expectedDraftDigest,envelopeBytes,expectedEnvelopeDigest,signedBytes});
  await writeFile(output,JSON.stringify(result,null,2)+'\n',{flag:'wx',mode:0o600});
  console.log('Verified exact signed bytes offline. No transaction submitted.');
 }catch{console.error('No verification report created. Check canonical evidence, independent pins, expiry, actor and transaction bytes.');process.exitCode=1;}
}
