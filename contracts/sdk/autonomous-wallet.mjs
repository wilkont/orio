import {Interface,TypedDataEncoder,getAddress,keccak256,AbiCoder} from 'ethers';
const requestType='tuple(bytes32 requestId,uint256 epochId,address owner,address recipient,uint256 atoms,uint256 minimumPayout,uint256 nonce,uint48 deadline)';
const controller=new Interface([
 'function purchase(bytes32,uint256,uint256,uint256)',`function enqueue(${requestType},bytes)`,
 'function settleEpoch()','function cancel(bytes32)','function releaseExpired(bytes32)',
]);
const rotationController=new Interface([
 `function enqueue(${requestType.slice(0,-1)},address payoutAsset),bytes)`,
]);
const claims=new Interface(['function claimFor(address)']),token=new Interface(['function approve(address,uint256)','function transfer(address,uint256)']);
export const autonomousWithdrawalTypes={Withdrawal:[['requestId','bytes32'],['epochId','uint256'],['owner','address'],['recipient','address'],['atoms','uint256'],['minimumPayout','uint256'],['nonce','uint256'],['deadline','uint48']].map(([name,type])=>({name,type}))};
export const rotationWithdrawalTypes={Withdrawal:[...autonomousWithdrawalTypes.Withdrawal,{name:'payoutAsset',type:'address'}]};
const uint=(n,positive=false)=>{
 if(typeof n!=='string'||!/^(0|[1-9][0-9]*)$/.test(n)||BigInt(n)>=2n**256n||positive&&BigInt(n)===0n)throw Error('Use canonical integer monetary strings');return n;
};
const address=a=>{const v=getAddress(a);if(v==='0x'+'0'.repeat(40))throw Error('Zero wallet address');return v;};
const hash=h=>{if(typeof h!=='string'||!/^0x[0-9a-fA-F]{64}$/.test(h)||BigInt(h)===0n)throw Error('Invalid wallet request ID');return h;};
function configuration(input,mainnet=false){
 const c=structuredClone(input);
 if(mainnet?c.chainId!=='8453':!['84532','31337'].includes(c.chainId))throw Error('Wrong autonomous wallet network');
 for(const k of ['controller','currency','vault','master','claims'])c[k]=address(c[k]);
 if(new Set(['controller','currency','vault','master','claims'].map(k=>c[k])).size!==5)throw Error('Conflicting wallet identities');return c;
}
const call=(target,data)=>({target,value:'0',data});
const plan=(phase,calls)=>({phase,calls,actionDigest:keccak256(AbiCoder.defaultAbiCoder().encode(['string','tuple(address target,uint256 value,bytes data)[]'],[phase,calls]))});
/** Browser-compatible calldata/consent builder. No signing, RPC, custody or gas sponsorship.
 * Deployment and snapshot must come from admitted chain readers, never a website form.
 * Each returned phase needs a separately authorized full network-cost quote.
 */
function buildWallet(c,rotation){
 const types=rotation?rotationWithdrawalTypes:autonomousWithdrawalTypes,versionTag=rotation?'2':'1';
 const validateAsset=req=>{
  if(rotation&&(address(req.payoutAsset)!==c.master||rotation.books.some(book=>address(book.address)===address(req.recipient))))
   throw Error('Withdrawal must name the current payout asset and a separate recipient');
 };
 return {
  purchase({requestId,version,grossMasterUnits,minimumAtoms}){
   hash(requestId);uint(version);uint(grossMasterUnits,true);uint(minimumAtoms,true);
   if(rotation&&version!==rotation.stateVersion)throw Error('Rotation purchase state changed');
   return plan('PURCHASE',[call(c.master,token.encodeFunctionData('approve',[c.vault,grossMasterUnits])),call(c.controller,controller.encodeFunctionData('purchase',[requestId,version,grossMasterUnits,minimumAtoms]))]);
  },
  withdrawal(request,snapshot){
   const r=structuredClone(request),s=structuredClone(snapshot);
   for(const k of ['epochId','atoms','minimumPayout','nonce','deadline'])uint(r[k],['epochId','atoms','minimumPayout'].includes(k));
   hash(r.requestId);r.owner=address(r.owner);r.recipient=address(r.recipient);
   validateAsset(r);
   if(rotation&&(s.origin!==rotation.origin||s.period!==rotation.period))throw Error('Wrong rotation epoch parameters');
   for(const k of ['origin','period','now'])uint(s[k]);
   const period=BigInt(s.period),now=BigInt(s.now),origin=BigInt(s.origin);
   if(period<1n||period>300n||now<origin)throw Error('Invalid epoch snapshot');
   const epoch=(now-origin)/period+1n,close=origin+epoch*period;
   if(BigInt(r.epochId)!==epoch||BigInt(r.deadline)!==close+120n||BigInt(r.deadline)>=2n**48n||[c.vault,c.claims].includes(r.recipient))throw Error('Wrong epoch, recipient or common expiry');
   const typedData={domain:{name:'ORIO Autonomous Withdrawal',version:versionTag,chainId:c.chainId,verifyingContract:c.controller},types:structuredClone(types),message:r};
   return {...typedData,digest:TypedDataEncoder.hash(typedData.domain,typedData.types,r)};
  },
  admission(consent,signature){
   if(consent.domain?.verifyingContract!==c.controller||String(consent.domain?.chainId)!==c.chainId||
    consent.domain.name!=='ORIO Autonomous Withdrawal'||consent.domain.version!==versionTag||
    TypedDataEncoder.hash(consent.domain,types,consent.message)!==consent.digest)throw Error('Changed wallet consent');
   validateAsset(consent.message);
   if(typeof signature!=='string'||!/^0x(?:[a-fA-F0-9]{2})+$/.test(signature))throw Error('Missing customer signature');
   return plan('REDEMPTION_ADMISSION',[call(c.controller,(rotation?rotationController:controller).encodeFunctionData('enqueue',[consent.message,signature]))]);
  },
  settlement:()=>plan('REDEMPTION_SETTLEMENT',[call(c.controller,controller.encodeFunctionData('settleEpoch'))]),
  claim(recipient){
   if(!rotation)return plan('REDEMPTION_CLAIM',[call(c.claims,claims.encodeFunctionData('claimFor',[address(recipient)]))]);
   const book=rotation.books.find(book=>book.generation===recipient?.generation);
   if(!book||address(recipient.asset)!==address(book.asset))throw Error('Choose the exact funded-claim generation and asset');
   return plan('REDEMPTION_CLAIM',[call(address(book.address),claims.encodeFunctionData('claimFor',[address(recipient.recipient)]))]);
  },
  cancel:requestId=>plan('REDEMPTION_CANCEL',[call(c.controller,controller.encodeFunctionData('cancel',[hash(requestId)]))]),
  release:requestId=>plan('REDEMPTION_RELEASE',[call(c.controller,controller.encodeFunctionData('releaseExpired',[hash(requestId)]))]),
  transfer:({recipient,atoms})=>plan('TRANSFER',[call(c.currency,token.encodeFunctionData('transfer',[address(recipient),uint(atoms,true)]))]),
 };
}

export function autonomousWallet(input){
 return buildWallet(configuration(input));
}

/** Unsigned candidate only. Pass the private, checked Base rotation state. */
export function baseRotationWallet(observed){
 const value=structuredClone(observed);
 if(value.status!=='BASE_ROTATION_STATE_OBSERVED_ONLY'||value.financialExecutionEnabled!==false||value.chainId!=='8453'||
    !['0','1'].includes(value.generation)||value.books?.length!==Number(value.generation)+1||
    value.books.some((book,i)=>book.generation!==String(i))||
    value.books.at(-1).address!==value.activeClaims||value.books.at(-1).asset!==value.activeMaster||
    value.runtime?.status!=='VERIFIED_LISTED_RUNTIME_ONLY'||value.runtime.chainId!=='8453')
  throw Error('Verified Base rotation state required');
 const c=configuration({chainId:value.chainId,controller:value.controller,currency:value.currency,vault:value.vault,
  master:value.activeMaster,claims:value.activeClaims},true);
 return buildWallet(c,value);
}

/** Mainnet calldata only. Pass a deployment whose opening is observed by the
 * read-only finalized verifier. This does not attest gas readiness or broadcast. */
export function baseAutonomousWallet(verified){
 const c=configuration(verified.configuration,true);
 if(c.master.toLowerCase()!=='0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'||
  verified.runtime?.status!=='VERIFIED_LISTED_RUNTIME_ONLY'||verified.runtime.chainId!=='8453'||
  !/^[a-f0-9]{64}(?![\s\S])/.test(verified.runtime.contractSetDigest)||
  !/^0x[0-9a-f]{64}(?![\s\S])/.test(verified.approvalSetDigest)||BigInt(verified.approvalSetDigest)===0n||
  !/^0x[0-9a-f]{64}(?![\s\S])/.test(verified.openingEvidenceDigest)||BigInt(verified.openingEvidenceDigest)===0n)
  throw Error('Verified Base launch required');
 const listed=new Map(verified.runtime.contracts.map(contract=>[contract.role,contract.address]));
 for(const [role,value] of [['controller',c.controller],['currency',c.currency],['reserve-vault',c.vault],['master',c.master],['withdrawal-claims',c.claims]])
  if(listed.get(role)!==value.toLowerCase())throw Error('Wallet runtime binding mismatch');
 return buildWallet(c);
}
