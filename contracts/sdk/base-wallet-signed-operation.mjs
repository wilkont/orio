import {AbiCoder,TypedDataEncoder,getAddress,recoverAddress,sha256} from 'ethers';
import {gasDigest,gasUnits} from '../../services/control-foundation/src/gas-policy.ts';
import {attachGasConsents,gasPermitAbi} from './gas-permit.mjs';
import {prepareReservedBaseWalletPermit} from './base-wallet-quote.mjs';

const coder=AbiCoder.defaultAbiCoder();
const baseEntryPoint='0x4337084d9e255ff0702461cf8895ce9e3b5ff108';
const bytes=/^0x(?:[0-9a-f]{2})*(?![\s\S])/;
const address=/^0x[0-9a-f]{40}(?![\s\S])/;
const packedTypes={PackedUserOperation:[
 ['sender','address'],['nonce','uint256'],['initCode','bytes'],['callData','bytes'],
 ['accountGasLimits','bytes32'],['preVerificationGas','uint256'],['gasFees','bytes32'],['paymasterAndData','bytes'],
].map(([name,type])=>({name,type}))};
const authorizationTypes={AccountAuthorization:[{name:'digest',type:'bytes32'},{name:'ownerRevision',type:'uint256'}]};
const compactSignature=(signature,digest,signer)=>{
 if(typeof signature!=='string'||!/^0x[0-9a-f]{128}(?:1b|1c)(?![\s\S])/.test(signature)||
    recoverAddress(digest,signature).toLowerCase()!==signer)throw Error('Signed Base UserOperation authority differs');
};

// EntryPoint v0.8, no factory or EIP-7702 path.
export function basePackedUserOperationHash(operation,entryPoint=baseEntryPoint){
 if(operation.initCode!=='0x')throw Error('Base verified UserOperation requires a deployed account');
 return TypedDataEncoder.hash({name:'ERC4337',version:'1',chainId:8453,verifyingContract:entryPoint},packedTypes,operation);
}

export function baseAccountAuthorizationHash(sender,ownerRevision,digest){
 return TypedDataEncoder.hash({name:'ORIO Recoverable Account',version:'1',chainId:8453,verifyingContract:sender},
  authorizationTypes,{digest,ownerRevision});
}

/** Verify the full exact signed envelope for the EOA-owned deployed-account
 * path. The trusted service loads the live owner and paymaster binding; no
 * authorization fields or signatures are trusted merely because a customer supplied them. */
export function verifySignedBaseWalletOperation({quoteInput,reservation,operation,authorization},clock=Date.now){
 const now=clock();
 if(!Number.isSafeInteger(now)||now<0||now>=Date.parse(reservation.quote.expiresAt))
  throw Error('Cannot verify an expired Base UserOperation quote');
 const scoped=['sender','nonce','initCode','callData','accountGasLimits','preVerificationGas','gasFees','paymasterAndData','signature'];
 if(!operation||Array.isArray(operation)||Object.keys(operation).length!==scoped.length||!scoped.every(key=>Object.hasOwn(operation,key))||
    typeof operation.sender!=='string'||!address.test(operation.sender)||
    ![operation.callData,operation.accountGasLimits,operation.gasFees,operation.paymasterAndData,operation.signature]
      .every(value=>typeof value==='string'&&value.length<=65538&&bytes.test(value))||
    operation.paymasterAndData.length<=106||operation.paymasterAndData.length>4098)
  throw Error('Invalid canonical signed Base UserOperation fields');
 const sender=getAddress(operation.sender).toLowerCase();
 const {wallet,owner,ownerRevision,ownerKind,treasurySigner,treasurySignerKind,paymasterRevision,recoveryPending}=authorization;
 if(wallet!==sender||ownerKind!=='EOA'||treasurySignerKind!=='EOA'||recoveryPending!==false||
    ![owner,treasurySigner].every(v=>typeof v==='string'&&address.test(v)&&BigInt(v)>0n)||
    new Set([sender,owner,treasurySigner]).size!==3||gasUnits(ownerRevision)>=1n<<256n)
  throw Error('Base signed verification requires the authenticated EOA authorities and no pending recovery');
 const header=operation.paymasterAndData.slice(0,106);
 const material=prepareReservedBaseWalletPermit({...quoteInput,now:new Date(now).toISOString()},reservation,
  {...operation,paymasterAndData:header},paymasterRevision);
 const [,user,treasury]=coder.decode([gasPermitAbi,'bytes','bytes'],'0x'+operation.paymasterAndData.slice(106));
 if(attachGasConsents(material,user,treasury)!==operation.paymasterAndData)
  throw Error('Signed paymaster permit bytes differ from the exact gas reservation');
 compactSignature(user,baseAccountAuthorizationHash(sender,ownerRevision,material.digest),owner);
 compactSignature(treasury,material.digest,treasurySigner);
 const userOperationHash=basePackedUserOperationHash(operation);
 compactSignature(operation.signature,baseAccountAuthorizationHash(sender,ownerRevision,userOperationHash),owner);
 const facts={chainId:'8453',entryPoint:baseEntryPoint,sender,quoteDigest:reservation.quote.digest,
  operationDigest:material.value.operationDigest,userOperationHash,ownerRevision,paymasterRevision,
  reservationId:material.permit.reservationId,permitDigest:material.digest,
  validAfter:material.permit.validAfter,validUntil:material.permit.validUntil,
  signedEnvelopeDigest:gasDigest(scoped.map(key=>operation[key])),callDigest:sha256(operation.callData).slice(2)};
 return {...facts,status:'EXACT_BASE_USER_OPERATION_SIGNATURES_VERIFIED_OFFLINE',
  entryPointValidationVerified:false,bundlerAdmissionVerified:false,submitted:false};
}
