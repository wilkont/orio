import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareBaseActivation } from '../src/base-launch-preflight.ts';
import type { ReserveReader } from '../src/chain-rpc.ts';
import { approvalBytes,gates } from '../src/release.ts';
import type { Deployment } from '../src/release.ts';

const sha=(data:Buffer)=>createHash('sha256').update(data).digest('hex');
const now=1_800_000_000_000,time=BigInt(Math.floor(now/1000));
const blockHash='0x'+'a'.repeat(64);
const address=(n:number)=>'0x'+n.toString(16).padStart(40,'0');
const master='0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const roles=['controller','launch-authority','master','currency','reserve-vault','reserve-oracle','withdrawal-claims',
 'settlement-locks','price-feed-first','price-feed-second','entry-point','paymaster','wallet-factory'];
const expected=new Map(roles.map((role,i)=>[role,role==='master'?master:address(i+1)]));
const word=(n:bigint)=>n.toString(16).padStart(64,'0');
const key=generateKeyPairSync('ed25519');
const issuer={id:'test-owner',principalId:'test-owner',roles:[...gates],publicKeyPem:key.publicKey.export({type:'spki',format:'pem'}).toString(),revoked:false};

function fixture(opts:{mode?:Deployment['mode']; window?:number; missing?:string; change?:string; split?:string}={}){
 const contracts=roles.filter(role=>role!==opts.missing).map(role=>({role,address:expected.get(role),runtimeSha256:sha(Buffer.from('60','hex'))}));
 const runtimeManifest=Buffer.from(JSON.stringify({schemaVersion:1,chainId:'8453',contracts}));
 const deployment:Deployment={mode:opts.mode??'public-live',chainId:'8453',projectId:'orio-spc-3-prod',
  contractSetDigest:sha(runtimeManifest),releaseDigest:'a'.repeat(64)};
 const gateEvidence=Object.fromEntries(gates.map(g=>[g,Buffer.from('disconnected fixture '+g)]));
 const approvals=gates.map((gate,i)=>{
  const data={...deployment,gate,evidenceDigest:sha(gateEvidence[gate]!),signerId:issuer.id,issuedAt:now-1,
   expiresAt:now+(opts.window??80000)+i*1000};
  return {...data,signature:sign(null,approvalBytes(data),key.privateKey).toString('base64')};
 });
 const trustRegistryBytes=Buffer.from(JSON.stringify([issuer]));
 const selectors=new Map([
  ['0x4b178bd3','launch-authority'],['0xee97f7f3','master'],['0xe5a6b10f','currency'],
  ['0xfbfa77cf','reserve-vault'],['0x7dc0d1d0','reserve-oracle'],['0xa247bc32','withdrawal-claims'],
  ['0xf557ab03','settlement-locks'],['0x3df4ddf4','price-feed-first'],['0x5a8ac02d','price-feed-second'],
 ]);
 const reader=(sourceId:string):ReserveReader=>({sourceId,async request(method,params){
  if(method==='eth_chainId')return '0x2105';
  if(method==='eth_getBlockByNumber')return {number:'0x2',hash:blockHash,timestamp:'0x'+(time-60n).toString(16)};
  assert.deepEqual(params[1],{blockHash,requireCanonical:true});
  if(method==='eth_getCode')return '0x60';
  const {data}=params[0] as {data:string};
  const role=selectors.get(data);
  if((opts.change===data)||(opts.split===data&&sourceId==='second'))return '0x'+word(9n);
  if(role)return '0x'+word(BigInt(expected.get(role)!));
  if(data==='0x57de26a4')return '0x'+word(10n**36n)+word(1n);
  if(data==='0xf27a0c92')return '0x'+word(60n);
  assert.ok(['0x3c2b3f54','0x1219a4e4','0x18160ddd','0x87313898','0xe7fa9f7d'].includes(data)||data.startsWith('0x70a08231'));
  return '0x'+word(0n);
 }});
 return {deployment,approvals,gateEvidence,runtimeManifest,trustRegistryBytes,expectedTrustDigest:sha(trustRegistryBytes),
  first:reader('first'),second:reader('second'),clock:()=>now};
}

test('draft pins the approval set, controller, chain and earliest expiry without enabling finance',async()=>{
 const f=fixture(),result=await prepareBaseActivation(f);
 assert.equal(result.target,expected.get('controller'));
 assert.equal(result.authority,expected.get('launch-authority'));
 assert.equal(result.financialExecutionEnabled,false);
 assert.equal(result.authorizationExpiresAt,String(time+80n));
 assert.equal(result.calldata,'0xf5a8fbfb'+result.approvalSetDigest.slice(2)+word(time+80n));
 assert.deepEqual(await prepareBaseActivation({...f,approvals:f.approvals.reverse()}),result);
});
test('preflight denies weaker approval scope, tampering, incomplete bindings and unsafe time/state',async()=>{
 await assert.rejects(prepareBaseActivation(fixture({mode:'controlled-live'})),/scope/);
 const f=fixture();
 await assert.rejects(prepareBaseActivation({...f,expectedTrustDigest:'0'.repeat(64)}),/trust/);
 await assert.rejects(prepareBaseActivation({...f,approvals:f.approvals.slice(1)}),/approvals/);
 await assert.rejects(prepareBaseActivation({...f,gateEvidence:{...f.gateEvidence,operations:Buffer.from('wrong')}}),/approvals/);
 await assert.rejects(prepareBaseActivation(fixture({missing:'paymaster'})),/required runtime role/);
 await assert.rejects(prepareBaseActivation(fixture({change:'0x4b178bd3'})),/binding/);
 await assert.rejects(prepareBaseActivation(fixture({change:'0x3c2b3f54'})),/fresh inactive/);
 await assert.rejects(prepareBaseActivation(fixture({split:'0x18160ddd'})),/inconsistent/);
 await assert.rejects(prepareBaseActivation(fixture({window:60000})),/timelock window/);
 let reads=0;
 await assert.rejects(prepareBaseActivation({...f,clock:()=>reads++===0?now:now+30000}),/timelock window/);
});
