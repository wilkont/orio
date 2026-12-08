import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import solc from 'solc';
import { compileContracts } from './compile.mjs';

const [output]=process.argv.slice(2);
if (process.argv.length!==3 || !output?.endsWith('.json')) throw Error('Supply an explicit new Base gas artifact path');
const file='src/ORIOBaseGasContracts.sol';
const compiled=compileContracts(false,undefined,true)[file];
const sha=hex=>createHash('sha256').update(Buffer.from(hex,'hex')).digest('hex');
const contracts=['ORIOBaseTreasuryPaymaster','ORIOBaseRecoverableGasAccount','ORIOBaseRecoverableGasAccountFactory'].map(name=>{
 const artifact=compiled[name];
 return {file,name,creationSha256:sha(artifact.evm.bytecode.object),runtimeTemplateSha256:sha(artifact.evm.deployedBytecode.object),artifact};
});
await writeFile(output,JSON.stringify({schemaVersion:1,compiler:solc.version(),chainId:'8453',
 entryPoint:'0x4337084d9e255ff0702461cf8895ce9e3b5ff108',
 deploymentQualified:false,financialExecutionEnabled:false,contracts},null,2)+'\n',{flag:'wx'});
console.log('Wrote three inactive Base gas/recovery candidate artifacts; no deployment');
