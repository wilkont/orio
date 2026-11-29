import {AbiCoder,id,keccak256,sha256} from 'ethers';

const coder=AbiCoder.defaultAbiCoder();
const domainType=id('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)');
const hex=/^(?:[0-9a-f]{2})+(?![\s\S])/;
const hash=bytes=>sha256(bytes).slice(2);

/** Independently reconstruct every immutable from deployment scope and canonical state. */
export function verifyBaseRotationControllerRuntime(h,runtime,origin,replacementDecimals){
 const expected=h.controllerRuntime,children=h.children,replacement=h.replacement;
 if(typeof runtime!=='string'||runtime.length!==2+expected?.byteLength*2||!runtime.startsWith('0x')||
    !hex.test(runtime.slice(2))||!Number.isSafeInteger(expected.byteLength)||expected.byteLength<1||expected.byteLength>24_576||
    typeof origin!=='bigint'||origin<=0n||origin>=(1n<<48n)||
    typeof replacementDecimals!=='bigint'||replacementDecimals<0n||replacementDecimals>18n)
  throw Error('Malformed rotation controller runtime or immutable context');
 const word=value=>Buffer.from(BigInt(value).toString(16).padStart(64,'0'),'hex');
 const domain=keccak256(coder.encode(['bytes32','bytes32','bytes32','uint256','address'],[
  domainType,id('ORIO Autonomous Withdrawal'),id('2'),8453n,h.controller]));
 const values={domain,currency:children.currency,locks:children.locks,vault:children.reserveVault,
  companyRecipient:h.companyRecipient,launchAuthority:h.launchAuthority,replacementMaster:replacement.asset,
  replacementOracle:children.replacementOracle,originalClaims:children.originalClaims,replacementRoute:children.replacementRoute,
  maximumReplacementLossBps:replacement.maximumLossBps,replacementScale:10n**(18n-replacementDecimals),
  origin,admissionSeconds:h.admissionSeconds};
 const {slots,templateSha256}=expected,buffer=Buffer.from(runtime.slice(2),'hex'),normalized=Buffer.from(buffer),occupied=new Set();
 if(!slots||Object.keys(slots).length!==Object.keys(values).length)throw Error('Wrong rotation controller immutable scope');
 for(const [name,value] of Object.entries(values)){
  if(!Array.isArray(slots[name])||!slots[name].length)throw Error('Missing rotation controller immutable: '+name);
  const bytes=word(value);
  for(const start of slots[name]){
   if(!Number.isSafeInteger(start)||start<0||start+32>buffer.length||bytes.length!==32)
    throw Error('Invalid rotation controller immutable slot');
   for(let i=start;i<start+32;i++){
    if(occupied.has(i))throw Error('Overlapping rotation controller immutable slot');
    occupied.add(i);
   }
   if(!buffer.subarray(start,start+32).equals(bytes))throw Error('Unexpected rotation controller immutable: '+name);
   if(name==='origin')normalized.fill(0,start,start+32);
   buffer.fill(0,start,start+32);
  }
 }
 if(hash(buffer)!==templateSha256)throw Error('Rotation controller runtime differs from compiler template');
 return {runtimeSha256:hash(runtime),originIndependentRuntimeSha256:hash(normalized)};
}
