import { createHash } from 'node:crypto';
import { mkdtemp,mkdir,readFile,writeFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename,dirname,join,resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root=fileURLToPath(new URL('../../',import.meta.url));
const [mode,outputPath,configurationPath,expectedSha256,...extra]=process.argv.slice(2);
if(!['issuer','stager'].includes(mode)||!outputPath?.endsWith('.zip')||extra.length||
   Boolean(configurationPath)!==Boolean(expectedSha256)||
   configurationPath&&!/^(?!0{64}$)[a-f0-9]{64}(?![\s\S])/.test(expectedSha256))
 throw Error('Supply issuer or stager, a new ZIP path, and optionally a private configuration path with its reviewed SHA-256');
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const configuration=configurationPath?await readFile(resolve(configurationPath)):null;
if(configuration&&(configuration.length>9_000_000||sha(configuration)!==expectedSha256))
 throw Error('Unreviewed wallet gas runtime configuration');
const output=resolve(outputPath),build=await mkdtemp(join(tmpdir(),'orio-wallet-gas-build-'));
if(dirname(build)!==resolve(tmpdir())||!basename(build).startsWith('orio-wallet-gas-build-'))
 throw Error('Unexpected wallet gas temporary workspace');

try{
 const stage=join(build,'package'),service=join(root,'services/control-foundation');
 await mkdir(join(stage,'config'),{recursive:true});
 const response=await fetch('https://truststore.pki.rds.amazonaws.com/us-east-1/us-east-1-bundle.pem',
  {redirect:'error',signal:AbortSignal.timeout(30000)});
 if(!response.ok)throw Error('RDS public CA unavailable');
 const ca=Buffer.from(await response.arrayBuffer());
 if(sha(ca)!=='b1711d12bae51838581281e23b6cb97b1074016873b4dafc80ed14002462dd77')throw Error('RDS public CA digest changed');
 await writeFile(join(stage,'config/rds-ca.pem'),ca);
 const tsconfig=join(build,'tsconfig.json');
 await writeFile(tsconfig,JSON.stringify({extends:join(service,'tsconfig.json'),compilerOptions:{
  noEmit:false,allowJs:true,newLine:'lf',rewriteRelativeImportExtensions:true,rootDir:root,outDir:stage,
 },include:[join(root,'contracts/sdk/base-wallet-gas-lambda-bootstrap.mjs')]}));
 execFileSync(process.execPath,[join(service,'node_modules/typescript/bin/tsc'),'--project',tsconfig],{stdio:'inherit'});
 for(const name of ['package.json','package-lock.json']){
  const input=await readFile(join(root,'packages/wallet-gas-worker',name),'utf8');
  await writeFile(join(stage,name),input.replaceAll('\r\n','\n'));
 }
 const userConfig=join(build,'empty-user-config'),globalConfig=join(build,'empty-global-config');
 await writeFile(userConfig,'');
 await writeFile(globalConfig,'');
 const npmCli=process.platform==='win32'?join(dirname(process.execPath),'node_modules/npm/bin/npm-cli.js'):
  resolve(dirname(process.execPath),'../lib/node_modules/npm/bin/npm-cli.js');
 execFileSync(process.execPath,[npmCli,'ci','--ignore-scripts','--omit=dev','--no-audit','--no-fund',
  '--registry=https://registry.npmjs.org/','--userconfig='+userConfig,'--globalconfig='+globalConfig],{cwd:stage,stdio:'inherit'});
 if(configuration)await writeFile(join(stage,'config/release.json'),configuration);
 const entry=`import { readFileSync } from 'node:fs';
import { createWalletGasLambda } from './contracts/sdk/base-wallet-gas-lambda-bootstrap.mjs';
export const handler=createWalletGasLambda('${mode}',process.env,
 ()=>readFileSync(new URL('./config/release.json',import.meta.url)),
 ()=>readFileSync(new URL('./config/rds-ca.pem',import.meta.url)));
`;
 await writeFile(join(stage,'index.mjs'),entry);
 execFileSync(process.execPath,['--no-experimental-strip-types','--input-type=module','-e',
  "import assert from 'node:assert/strict';const {handler}=await import('./index.mjs');assert.deepEqual(await handler({action:'stage-wallet-gas-approval'}),{ok:false,error:'WALLET_GAS_RUNTIME_PAUSED'});console.log('Packaged handler rejected work while paused');"],
  {cwd:stage,stdio:'inherit',env:{ORIO_WALLET_GAS_MODE:'PAUSED'}});

 await mkdir(dirname(output),{recursive:true});
 const zip=`import os,sys,zipfile
root,out=sys.argv[1:]
with zipfile.ZipFile(out,'x',compression=zipfile.ZIP_DEFLATED,compresslevel=9) as z:
 for base,dirs,files in os.walk(root):
  dirs.sort()
  for name in sorted(files):
   path=os.path.join(base,name)
   if os.path.islink(path): raise RuntimeError('Symlink in artifact')
   info=zipfile.ZipInfo(os.path.relpath(path,root).replace(os.sep,'/'),(2026,1,1,0,0,0))
   info.compress_type=zipfile.ZIP_DEFLATED
   info.external_attr=0o100644<<16
   with open(path,'rb') as f:z.writestr(info,f.read())
`;
 execFileSync(process.platform==='win32'?'python':'python3',['-c',zip,stage,output],{stdio:'inherit'});
 const bytes=await readFile(output);
 const receipt={kind:'ORIO_BASE_WALLET_GAS_LAMBDA_BUILD',mode,handler:'index.handler',runtime:'nodejs24.x',bytes:bytes.length,
  sha256:sha(bytes),codeSha256Base64:createHash('sha256').update(bytes).digest('base64'),
  lockSha256:sha(await readFile(join(stage,'package-lock.json'))),configurationSha256:expectedSha256??null,
  financialExecutionEnabled:false};
 await writeFile(output+'.json',JSON.stringify(receipt,null,2)+'\n',{flag:'wx'});
 console.log(JSON.stringify(receipt));
}finally{await rm(build,{recursive:true,force:true});}
