import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {boundedFile} from './prepare-base-wallet-factory.mjs';
import {baseDeploymentProviderConfig} from './verify-base-deployment-preflight.mjs';
import {HttpsBaseTreasuryReader} from '../../services/control-foundation/src/chain-rpc.ts';
import {baseWalletEnrollmentReceiptScope,verifyFinalizedBaseWalletEnrollment,verifyFinalizedBaseWalletEnrollmentFailure}
 from '../sdk/base-wallet-enrollment-receipt.mjs';
import {baseWalletRecoveryReceiptScope,verifyFinalizedBaseRecoveryRelay,verifyFinalizedBaseRecoveryFailure}
 from '../sdk/base-wallet-recovery-receipt.mjs';

const gasPriceOracle='0x420000000000000000000000000000000000000f';
const commands={
 enrollment:{scope:baseWalletEnrollmentReceiptScope,success:verifyFinalizedBaseWalletEnrollment,revert:verifyFinalizedBaseWalletEnrollmentFailure},
 recovery:{scope:baseWalletRecoveryReceiptScope,success:verifyFinalizedBaseRecoveryRelay,revert:verifyFinalizedBaseRecoveryFailure},
};

function receiptReader(configuration,scope,fetchImplementation){
 const transport=new HttpsBaseTreasuryReader(configuration,scope,fetchImplementation);
 return {sourceId:transport.sourceId,request(method,params){
  if(method==='eth_getCode'){
   if(!scope.runtimeAddresses.includes(params[0]))throw Error('Wallet runtime read is outside the retained archive');
  }else if(method==='eth_call'){
   const {to,data}=params[0]??{};
   if(to!==gasPriceOracle||typeof data!=='string'||!/^0x275aedd2[0-9a-f]{64}(?![\s\S])/.test(data)||
     BigInt('0x'+data.slice(10))>100_000_000n)throw Error('Unsupported wallet receipt fee call');
  }else if(!['eth_chainId','eth_getBlockByNumber','eth_getTransactionByHash','eth_getTransactionReceipt'].includes(method)){
   throw Error('Unsupported wallet receipt RPC method');
  }
  return transport.request(method,params);
 }};
}

/** The private operator supplies hash-pinned archives and trusted provider configurations. No posting or transaction delivery. */
export async function observeBaseWalletReceipt(mode,outcome,input,firstConfig,secondConfig,fetchImplementation){
 if(!Object.hasOwn(commands,mode)||!['success','revert'].includes(outcome))throw Error('Unsupported wallet receipt observation');
 const command=commands[mode],scope=command.scope(input);
 if(new URL(firstConfig.endpoint).hostname===new URL(secondConfig.endpoint).hostname||firstConfig.sourceId===secondConfig.sourceId)
  throw Error('Two distinct wallet receipt provider origins are required');
 return command[outcome]({...input,first:receiptReader(firstConfig,scope,fetchImplementation),
  second:receiptReader(secondConfig,scope,fetchImplementation)});
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{
  const [mode,outcome,archive,expectedArchiveDigest,...extra]=process.argv.slice(2);
  if(!Object.hasOwn(commands,mode)||!['success','revert'].includes(outcome)||
    extra.length!==(mode==='enrollment'?1:3)||!extra.at(-1)?.endsWith('.json'))throw Error('Required private inputs are missing');
  const archiveBytes=await boundedFile(archive,32_768);
  const input={archiveBytes,expectedArchiveDigest};
  try{
   if(mode==='recovery'){
    input.enrollmentBytes=await boundedFile(extra[0],8192);
    input.expectedEnrollmentDigest=extra[1];
   }
   const report=await observeBaseWalletReceipt(mode,outcome,input,baseDeploymentProviderConfig('FIRST'),baseDeploymentProviderConfig('SECOND'));
   await writeFile(extra.at(-1),JSON.stringify(report)+'\n',{flag:'wx',mode:0o600});
   console.log('Wrote a private finalized wallet receipt report.');
  }finally{
   archiveBytes.fill(0);
   input.enrollmentBytes?.fill(0);
  }
 }catch{
  console.error('Wallet receipt report unavailable. Verify the archived inputs, provider settings, finality and output path.');
  process.exitCode=1;
 }
}
