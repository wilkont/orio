import test from 'node:test';
import assert from 'node:assert/strict';
import {AbiCoder,Interface,Wallet,id,keccak256,sha256} from 'ethers';
import {preparePausedBaseRotationGas,rotationGasSignerChallenge} from '../scripts/prepare-base-rotation-paused-gas.mjs';
import {HttpsBaseReserveCustodyReader} from '../../services/control-foundation/src/chain-rpc.ts';

const entry='0x4337084d9e255ff0702461cf8895ce9e3b5ff108',address=n=>'0x'+String(n).padStart(40,'0');
const [controller,paymaster,authority,factory]=[1,2,3,4].map(address);
const bytes=d=>Buffer.from(JSON.stringify(d)),sha=x=>sha256(x).slice(2);
const now=1_800_000_000_000,block=id('rotation paused gas finalized'),funded=id('company deposit'),fundingHead=id('funded opening');
const releaseDigest='a'.repeat(64),code=new Map([[controller,'0x6001'],[paymaster,'0x6002'],[authority,'0x6003'],[factory,'0x6004'],[entry,'0x6005']]);
const runtimeManifest=bytes({schemaVersion:1,chainId:'8453',contracts:[['rotation-controller',controller],['paymaster',paymaster],
 ['launch-authority',authority],['wallet-factory',factory],['entry-point',entry]].map(([role,address])=>({role,address,runtimeSha256:sha(code.get(address))}))});
const contractSetDigest=sha(runtimeManifest),entryPointCodeHash=keccak256(code.get(entry)),paymasterCodeHash=keccak256(code.get(paymaster));
const openingBytes=bytes({status:'BASE_ROTATION_OPENING_EVIDENCE_ONLY',chainId:'8453',releaseDigest,contractSetDigest,controller,
 financialExecutionEnabled:false,launchApprovalsVerified:false,treasuryFunded:false});
const fundingBytes=bytes({status:'UNSTAGED_COMPANY_GAS_ACCOUNTING_EVIDENCE',ledgerPosted:false,financialExecutionEnabled:false,
 command:{depositBeforeWei:'0',depositAfterWei:'1000',depositWei:'1000'},observation:{status:'FINALIZED_BASE_COMPANY_GAS_DEPOSIT_OBSERVED',
  paymaster,blockNumber:'1',blockHash:funded,includedAtMs:String(now-40_000),ledgerPosted:false,financialExecutionEnabled:false,
  entryPointDepositWei:'1000',depositWei:'1000',rotationGasOpening:{contractSetDigest,openingSha256:sha(openingBytes),controller,
   walletFactory:factory,paymasterPaused:true,controllerInactive:true,entryPoint:entry,entryPointCodeHash,paymasterCodeHash,
   depositWei:'1000',checkpoint:{blockNumber:'2',blockHash:fundingHead}}}});
const key=Wallet.createRandom(),signer=key.address.toLowerCase(),challengeId=id('one isolated authorization challenge');
const p={schemaVersion:1,chainId:'8453',releaseDigest,contractSetDigest,openingSha256:sha(openingBytes),fundingSha256:sha(fundingBytes),
 signer,challengeId,minimumDepositWei:'1000',entryPointCodeHash,paymasterCodeHash};
const policyBytes=bytes(p),policySha256=sha(policyBytes),window={challengeId,issuedAtMs:now-1000,expiresAtMs:now+1000};
const abi=new Interface(['function configure(address,bool,uint64)','function launchApprovalDigest() returns(bytes32)',
 'function masterGeneration() returns(uint256)','function launchAuthority() returns(address)','function owner() returns(address)',
 'function executionEnabled() returns(bool)','function revision() returns(uint64)','function reservationSigner() returns(address)',
 'function entryPoint() returns(address)','function entryPointCodeHash() returns(bytes32)','function paymaster() returns(address)',
 'function paymasterCodeHash() returns(bytes32)','function getDeposit() returns(uint256)','function balanceOf(address) returns(uint256)']);
const zero='0x'+'0'.repeat(64),members=new Map([[zero,authority],[id('PROPOSER_ROLE'),address(20)],
 [id('EXECUTOR_ROLE'),address(21)],[id('CANCELLER_ROLE'),address(22)]]);
const timelock=new Interface(['function getMinDelay() returns(uint256)','function minimumDelayFloor() returns(uint256)',
 'function getRoleMemberCount(bytes32) returns(uint256)','function getRoleAdmin(bytes32) returns(bytes32)',
 'function hasRole(bytes32,address) returns(bool)','function getRoleMember(bytes32,uint256) returns(address)',
 'function getTimestamp(bytes32) returns(uint256)','function getOperationState(bytes32) returns(uint8)',
 'function schedule(address,uint256,bytes,bytes32,bytes32,uint256)']);
const val=(method,obj)=>{
 const answers={launchApprovalDigest:'0x'+'0'.repeat(64),masterGeneration:0n,launchAuthority:authority,owner:authority,
  executionEnabled:false,revision:0n,reservationSigner:address(0),entryPoint:entry,entryPointCodeHash,paymaster,paymasterCodeHash,
  getDeposit:1000n,balanceOf:1000n};
 return Object.hasOwn(obj,method)?obj[method]:answers[method];
};
const reader=(sourceId,changes={})=>new HttpsBaseReserveCustodyReader({sourceId,endpoint:'https://qualification.invalid'},async (_url,options)=>{
 const {method,params}=JSON.parse(options.body),q=(n)=>'0x'+n.toString(16);
 const body=result=>Response.json({jsonrpc:'2.0',id:1,result});
 if(method==='eth_chainId')return body('0x2105');
 if(method==='eth_getBlockByNumber'){
  const num=params[0]==='0x1'?1:params[0]==='0x2'?2:3;
  return body({number:q(num),hash:[null,changes.reorg?'0x'+'c'.repeat(64):funded,fundingHead,block][num],
   timestamp:q(now/1000-[0,40,30,20][num])});
 }
 assert.deepEqual(params[1],{blockHash:block,requireCanonical:true});
 if(method==='eth_getCode')return body(params[0]===signer?changes.delegation?'0x01':'0x':code.get(params[0]));
 assert.equal(method,'eth_call');
 const {to,data}=params[0];
 if(to===authority){
  const fn=timelock.getFunction(data.slice(0,10)),[role,member]=timelock.decodeFunctionData(fn,data);
  const value={getMinDelay:changes.delay??600n,minimumDelayFloor:60n,getRoleMemberCount:changes.extraMember?2n:1n,
   getRoleAdmin:zero,hasRole:typeof member==='string'&&member.toLowerCase()===members.get(role),getRoleMember:members.get(role),
   getTimestamp:changes.known?BigInt(now/1000+600):0n,getOperationState:changes.known?1n:0n}[fn.name];
  return body(timelock.encodeFunctionResult(fn,[value]));
 }
 const fn=abi.getFunction(data.slice(0,10));
 assert.notEqual(fn.name,'configure');
 return body(abi.encodeFunctionResult(fn,[val(fn.name,changes)]));
});

test('schedule preview checks exact timelock roles and identifies only one paused operation',async()=>{
 const gov=bytes({schemaVersion:1,contractSetDigest,baseGovernance:{delaySeconds:'600',minimumDelayFloorSeconds:'60',
  proposers:[address(20)],executors:[address(21)],cancellers:[address(22)]}});
 const chall=rotationGasSignerChallenge(policySha256,paymaster,signer,window);
 const proof={...window,signature:await key.signTypedData(chall.domain,chall.types,chall.value)};
 const run=(drift={},overrides={})=>preparePausedBaseRotationGas({policyBytes,policySha256,openingBytes,fundingBytes,runtimeManifest,
  proof,first:reader('first',drift),second:reader('second',drift),clock:()=>now,governance:{bytes:gov,sha256:sha(gov)},...overrides});
 const result=await run(),preview=result.schedulePreview;
 const args=timelock.decodeFunctionData('schedule',preview.data);
 assert.equal(preview.to,authority);assert.equal(preview.executionDrafted,false);assert.equal(preview.onchainChallengeExpiryEnforced,false);
 assert.equal(args[0].toLowerCase(),paymaster);assert.equal(args[1],0n);assert.equal(args[2],result.proposedCall.data);
 assert.equal(args[3],zero);assert.equal(args[4],preview.salt);assert.equal(args[5],600n);
 assert.equal(preview.operationId,keccak256(AbiCoder.defaultAbiCoder().encode(['address','uint256','bytes','bytes32','bytes32'],args.slice(0,5))));
 const refresh={...window,expiresAtMs:now+2000},ref=rotationGasSignerChallenge(policySha256,paymaster,signer,refresh);
 const newer=await run({}, {proof:{...refresh,signature:await key.signTypedData(ref.domain,ref.types,ref.value)}});
 assert.equal(newer.schedulePreview.operationId,preview.operationId);
 assert.equal(result.governanceApproved,false);assert.equal(result.financialExecutionEnabled,false);
 await assert.rejects(run({known:true}),/already known/);
 await assert.rejects(run({delay:601n}),/delay or floor differs/);
 await assert.rejects(run({extraMember:true}),/role count/);
 await assert.rejects(run({}, {governance:{bytes:gov,sha256:'b'.repeat(64)}}),/independent pin/);
});

test('rotation can draft only a paused signer configuration from pinned funding and a fresh release-bound proof',async()=>{
 const {domain,types,value}=rotationGasSignerChallenge(policySha256,paymaster,signer,window);
 const proof={...window,signature:await key.signTypedData(domain,types,value)};
 const run=(drift,overrides={})=>preparePausedBaseRotationGas({policyBytes,policySha256,openingBytes,fundingBytes,runtimeManifest,proof,
  first:reader('first'),second:reader('second',drift),clock:()=>now,...overrides});
 const draft=await run();
 assert.equal(draft.status,'UNSIGNED_ROTATION_PAUSED_GAS_CONFIG_DRAFT');
 assert.equal(draft.depositWei,'1000');assert.equal(draft.governanceApproved,false);assert.equal(draft.financialExecutionEnabled,false);
 const [actual,enabled,revision]=abi.decodeFunctionData('configure',draft.proposedCall.data);
 assert.equal(actual.toLowerCase(),signer);assert.equal(enabled,false);assert.equal(revision,0n);
 await assert.rejects(run({executionEnabled:true}),/paused gas state differs: executionEnabled/);
 await assert.rejects(run({revision:1n}),/paused gas state differs: revision/);
 await assert.rejects(run({getDeposit:1001n}),/paused gas state differs: getDeposit/);
 await assert.rejects(run({delegation:true}),/EOA reservation signer changed/);
 await assert.rejects(run({reorg:true}),/evidence anchor changed/);
 await assert.rejects(run({}, {clock:()=>window.expiresAtMs}),/expired rotation signer challenge/);
 const wrongDomain={...domain,verifyingContract:controller};
 const wrongProof={...proof,signature:await key.signTypedData(wrongDomain,types,value)};
 await assert.rejects(run({}, {proof:wrongProof}),/challenge signer does not match policy/);
 const updated=bytes({...p,minimumDepositWei:'1001'});
 await assert.rejects(run({}, {policyBytes:updated,policySha256:sha(updated)}),/match the independently pinned empty opening and minimum deposit/);
});
