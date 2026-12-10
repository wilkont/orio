import {createHash} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {boundedFile,readBaseDeploymentScope} from './prepare-base-wallet-factory.mjs';
import {chainObject} from '../../services/control-foundation/src/chain-evidence.ts';
import {verifyChronicleDelivery} from '../../services/control-foundation/src/base-launch-providers.ts';

const decode=bytes=>JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
function number(value){
 if(typeof value!=='string'||!/^(0|[1-9][0-9]{0,15})(?![\s\S])/.test(value)||!Number.isSafeInteger(Number(value)))
  throw Error('Expected an exact integer from the finalized oracle report');
 return Number(value);
}

export function prepareBaseChroniclePriceDelivery(input){
 const {p,expected,chronicle}=readBaseDeploymentScope(input.planBytes,input.expectedPlanDigest);
 const {manifestBytes,contractSetDigest,observations}=input;
 if(!chronicle||!Buffer.isBuffer(manifestBytes)||!manifestBytes.length||manifestBytes.length>65_536||
    digest(manifestBytes)!==contractSetDigest||!Array.isArray(observations)||observations.length<2||observations.length>128)
  throw Error('Expected the exact Chronicle plan, runtime manifest and finalized reports');
 const manifest=chainObject(decode(manifestBytes));
 const params=chainObject(p.oracleParameters),external=chainObject(p.externalDependencies);
 const firstGuard=expected.get('price-feed-first'),secondGuard=expected.get('price-feed-second');
 const bindings=[['price-feed-first',firstGuard],['price-feed-second',secondGuard],
  ['chronicle-source-adapter',expected.get('chronicle-source-adapter')],['streams-source-adapter',expected.get('streams-source-adapter')],
  ['chronicle-source',external['chronicle-source']]];
 if(manifest.chainId!=='8453'||manifest.schemaVersion!==1||!Array.isArray(manifest.contracts)||
    bindings.some(([role,address])=>{
     const matches=manifest.contracts.map(chainObject).filter(contract=>contract.role===role);
     return !address||matches.length!==1||matches[0].address!==address;
    }))throw Error('Oracle dependencies differ from the pinned runtime manifest');
 const sources=[{product:'CHRONICLE_SCRIBE',feedId:params.chronicleFeedId,guard:firstGuard,source:external['chronicle-source'],
  sourceCodeHash:params.chronicleSourceCodeHash,precision:number(params.chroniclePrecision)},
 {product:'CHAINLINK_DATA_STREAMS',feedId:params.streamsFeedId,guard:secondGuard}];
 const samples=observations.map(inputReport=>{
  const sample=chainObject(inputReport),block=chainObject(sample.checkpoint);
  if(sample.status!=='FINALIZED_BASE_ORACLE_ROUNDS_MATCHED'||sample.chainId!=='8453'||
     sample.originalPlanSha256!==input.expectedPlanDigest||sample.contractSetDigest!==contractSetDigest||
     sample.financialExecutionEnabled!==false||!Array.isArray(sample.feeds)||sample.feeds.length!==2)
   throw Error('Expected finalized reports from the exact plan and contract set');
  const updatedAt=sample.feeds.map((item,i)=>{
   const feed=chainObject(item),source=sources[i];
   if(feed.source!==(i===0?'CHRONICLE_SCRIBE':'CHAINLINK_STREAMS')||feed.feedId!==source.feedId)
    throw Error('Finalized report feed differs from the plan');
   return number(feed.updatedAt);
  });
  return {blockNumber:number(block.blockNumber),blockHash:block.blockHash,timestamp:number(block.timestamp),updatedAt};
 });
 const attachment={status:'FINALIZED_SIGNED_PRICE_DELIVERY_QUALIFIED',chainId:'8453',contractSetDigest,observations:samples,sources};
 verifyChronicleDelivery(attachment,input.nowMs??Date.now());
 return attachment;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{
  const [plan,expectedPlanDigest,manifest,contractSetDigest,reports,output]=process.argv.slice(2);
  if(process.argv.length!==8||!output?.endsWith('.json'))throw Error('Invalid input count');
  const [planBytes,manifestBytes,reportBytes]=await Promise.all([boundedFile(plan,1_048_576),boundedFile(manifest,65_536),
   boundedFile(reports,524_288)]);
  const attachment=prepareBaseChroniclePriceDelivery({planBytes,expectedPlanDigest,manifestBytes,contractSetDigest,
   observations:decode(reportBytes)});
  await writeFile(output,JSON.stringify(attachment,null,2)+'\n',{flag:'wx',mode:0o600});
  console.log('Wrote Chronicle delivery evidence for owner review.');
 }catch{
  console.error('No Chronicle delivery attachment written. Verify the exact plan, runtime manifest and ordered finalized oracle reports.');
  process.exitCode=1;
 }
}
