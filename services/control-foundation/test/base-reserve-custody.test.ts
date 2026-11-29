import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { baseNativeUsdc as usdc,circleImplementationSlot,HttpsBaseReserveCustodyReader } from '../src/chain-rpc.ts';
import type { BaseCustodyReader } from '../src/chain-rpc.ts';
import { observeBaseReserveCustody } from '../src/base-reserve-custody.ts';

const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
const account=(n:number)=>'0x'+n.toString(16).padStart(40,'0');
const word=(n:string|bigint)=>'0x'+BigInt(n).toString(16).padStart(64,'0');
const controller=account(1),vault=account(2),claims=account(3),currency=account(4),oracle=account(5),implementation=account(6);
const height='0x10',blockHash='0x'+'a'.repeat(64),at=1800000000;
function fixture(options:{vaultDelta?:bigint;claimsDelta?:bigint;paused?:boolean;blacklisted?:boolean;depeg?:boolean;pointerChanged?:boolean;split?:boolean}={}){
 const contracts=Object.entries({master:usdc,'master-implementation':implementation,controller,'reserve-vault':vault,
  'withdrawal-claims':claims,currency,'reserve-oracle':oracle}).map(([role,address])=>({role,address,runtimeSha256:sha(Buffer.from([96]))}));
 const runtimeManifest=Buffer.from(JSON.stringify({schemaVersion:1,chainId:'8453',contracts}));
 const read=(sourceId:string):BaseCustodyReader=>({sourceId,async request(method,params){
  if(method==='eth_chainId')return '0x2105';
  if(method==='eth_getBlockByNumber')return {number:height,hash:blockHash,timestamp:'0x'+(at-10).toString(16)};
  if(method==='eth_getCode')return '0x60';
  if(method==='eth_getStorageAt'){
   assert.deepEqual(params,[usdc,circleImplementationSlot,{blockHash,requireCanonical:true}]);
   return word(options.pointerChanged?account(99):implementation);
  }
  assert.equal(method,'eth_call');
  assert.deepEqual(params[1],{blockHash,requireCanonical:true});
  const {to,data}=params[0] as {to:string;data:string};
  const bindings:Record<string,string>={'0xee97f7f3':usdc,'0xfbfa77cf':vault,'0xa247bc32':claims,'0xe5a6b10f':currency,
   '0x7dc0d1d0':oracle,'0xf77c4791':controller,'0xd2541e44':usdc,'0x38d52e0f':usdc};
  if(bindings[data])return word(bindings[data]);
  const values:Record<string,bigint>={
   '0x87313898':100000000n,'0xe7fa9f7d':20000000n,'0x18160ddd':90n*10n**18n,'0xd479ad24':10n**36n,
   '0x78f2605c':0n,'0x1219a4e4':2n,'0x313ce567':6n,'0x5c975abb':options.paused?1n:0n,
  };
  if(values[data]!==undefined)return word(values[data]);
  if(data==='0x57de26a4'){assert.equal(to,oracle);return word(options.depeg?8n*10n**35n:10n**36n)+word(options.depeg?0n:1n).slice(2);}
  if(data==='0x26210df7'+word(usdc).slice(2)){assert.equal(to,vault);return word(5000000n);}
  if(data==='0x70a08231'+word(vault).slice(2))return word(105000000n+(options.vaultDelta??0n)+(sourceId==='second'&&options.split?1n:0n));
  if(data==='0x70a08231'+word(claims).slice(2))return word(20000000n+(options.claimsDelta??0n));
  if(data==='0xfe575a87'+word(vault).slice(2))return word(options.blacklisted?1n:0n);
  if(data==='0xfe575a87'+word(claims).slice(2))return word(0n);
  throw Error('Unexpected fixture read');
 }});
 return {runtimeManifest,contractSetDigest:sha(runtimeManifest),first:read('first'),second:read('second'),nowSeconds:at};
}
test('reserve evidence separates backing, company fees and funded claims while conservatively valuing liabilities',async()=>{
 const proof=await observeBaseReserveCustody(fixture());
 assert.equal(proof.status,'ONCHAIN_RESERVE_ARITHMETIC_MATCHED');
 assert.deepEqual(proof.units,{customerBacking:'100000000',companyFees:'5000000',fundedClaims:'20000000',
  vaultBalance:'105000000',claimsBalance:'20000000',vaultVariance:'0',claimsVariance:'0'});
 assert.equal(proof.valuation.bookedBackingUsd54,String(100n*10n**54n));
 assert.equal(proof.valuation.redemptionLiabilityUsd54,String(90n*10n**54n));
 assert.equal(proof.legalCustodyVerified,false);
 assert.equal(proof.controlLedgerReconciled,false);
 assert.equal(proof.financialExecutionEnabled,false);
});
test('issuer restrictions, custody shortfall, unassigned excess and depeg are independent findings',async()=>{
 const proof=await observeBaseReserveCustody(fixture({paused:true,blacklisted:true,vaultDelta:1n,claimsDelta:-1n,depeg:true}));
 assert.deepEqual(proof.findings,['ISSUER_RESTRICTED','CUSTODY_SHORTFALL','UNASSIGNED_EXCESS','VALUATION_SHORTFALL','ORACLE_RESTRICTED']);
 assert.equal(proof.units.customerBacking,'100000000');
 await assert.rejects(observeBaseReserveCustody(fixture({pointerChanged:true})),/implementation differs/);
 await assert.rejects(observeBaseReserveCustody(fixture({split:true})),/providers disagree/);
});
test('USDC storage read cannot inspect other slots, other tokens, latest state, or submit calls',async()=>{
 let requests=0;
 const r=new HttpsBaseReserveCustodyReader({sourceId:'fixture',endpoint:'https://rpc.example.invalid'},
  async()=>{requests++;return Response.json({jsonrpc:'2.0',id:1,result:word(implementation)});});
 const pin={blockHash,requireCanonical:true};
 assert.equal(await r.request('eth_getStorageAt',[usdc,circleImplementationSlot,pin]),word(implementation));
 for(const params of [[vault,circleImplementationSlot,pin],[usdc,word(1n),pin],[usdc,circleImplementationSlot,'latest']])
  await assert.rejects(r.request('eth_getStorageAt',params),/Unsupported/);
 await assert.rejects(r.request('eth_sendRawTransaction' as never,['0x01']),/Unsupported/);
 assert.equal(requests,1);
});
