import { createHash } from 'node:crypto';
import { chainAddress, chainHash, chainObject, chainQuantity } from './chain-evidence.ts';
import type { ReserveReader } from './chain-rpc.ts';
import type { Deployment } from './release.ts';

const sha256=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const exact=(o:Record<string,unknown>,keys:string[])=>Object.keys(o).length===keys.length && keys.every(key=>Object.hasOwn(o,key));
const digest=/^[a-f0-9]{64}(?![\s\S])/;
const role=/^[a-z][a-z0-9-]{0,63}(?![\s\S])/;
export const maximumRuntimeManifestBytes=65_536;

/** Whole-file SHA-256 is the contract-set digest signed in release approvals.
 * This attests listed runtime bytes only, never legal, deployment or activation authority. */
export async function verifyRuntimeContractEvidence(
  deployment: Pick<Deployment,'chainId'|'contractSetDigest'>, manifestBytes:Buffer,
  first:ReserveReader, second:ReserveReader, nowSeconds=Math.floor(Date.now()/1000),
) {
  if (!['8453','84532'].includes(deployment.chainId) || !digest.test(deployment.contractSetDigest) ||
      !Buffer.isBuffer(manifestBytes) || manifestBytes.length===0 || manifestBytes.length>maximumRuntimeManifestBytes ||
      sha256(manifestBytes)!==deployment.contractSetDigest || !Number.isSafeInteger(nowSeconds) || nowSeconds<0)
    throw Error('Invalid or unbound runtime contract manifest');
  const input=chainObject(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(manifestBytes)));
  if (!exact(input,['schemaVersion','chainId','contracts']) || input.schemaVersion!==1 || input.chainId!==deployment.chainId ||
      !Array.isArray(input.contracts) || input.contracts.length===0 || input.contracts.length>64)
    throw Error('Invalid runtime contract manifest shape');
  const roles=new Set<string>(), addresses=new Set<string>();
  const contracts=input.contracts.map((entry:unknown)=>{
    const item=chainObject(entry);
    if (!exact(item,['role','address','runtimeSha256']) || typeof item.role!=='string' || !role.test(item.role) ||
        roles.has(item.role) || typeof item.runtimeSha256!=='string' || !digest.test(item.runtimeSha256))
      throw Error('Invalid or duplicate runtime contract entry');
    const address=chainAddress(item.address);
    if (address!==item.address || address==='0x'+'0'.repeat(40) || addresses.has(address)) throw Error('Invalid or duplicate runtime contract address');
    roles.add(item.role); addresses.add(address);
    return {role:item.role,address,runtimeSha256:item.runtimeSha256};
  });
  if ([first,second].some(r=>!r.sourceId || r.sourceId.trim()!==r.sourceId || r.sourceId.length>128) ||
      first.sourceId===second.sourceId || first===second) throw Error('Distinct configured chain sources are required');
  const heads=await Promise.all([first,second].map(async reader=>{
    if (chainQuantity(await reader.request('eth_chainId',[])).toString()!==deployment.chainId) throw Error('Chain identity mismatch');
    const block=chainObject(await reader.request('eth_getBlockByNumber',['finalized',false]));
    return {height:chainQuantity(block.number),hash:chainHash(block.hash),time:chainQuantity(block.timestamp)};
  }));
  const height=heads[0]!.height<heads[1]!.height?heads[0]!.height:heads[1]!.height;
  if (height===0n) throw Error('Invalid common finalized height');
  const blocks=await Promise.all([first,second].map(async reader=>{
    const block=chainObject(await reader.request('eth_getBlockByNumber',['0x'+height.toString(16),false]));
    if (chainQuantity(block.number)!==height) throw Error('Canonical block height mismatch');
    return {hash:chainHash(block.hash),time:chainQuantity(block.timestamp)};
  }));
  if (blocks[0]!.hash!==blocks[1]!.hash || blocks[0]!.time!==blocks[1]!.time ||
      heads.some(head=>head.height===height && (head.hash!==blocks[0]!.hash || head.time!==blocks[0]!.time)))
    throw Error('Providers disagree on the common finalized block');
  const block=blocks[0]!;
  if (block.time>BigInt(nowSeconds) || BigInt(nowSeconds)-block.time>3600n)
    throw Error('Common finalized checkpoint is stale or in the future');
  const pin={blockHash:block.hash,requireCanonical:true};
  for (const contract of contracts) {
    const observed=await Promise.all([first,second].map(async reader=>{
      const code=await reader.request('eth_getCode',[contract.address,pin]);
      if (typeof code!=='string' || code.length>49_154 || !/^0x(?:[0-9a-f]{2})+(?![\s\S])/.test(code))
        throw Error('Missing or malformed deployed contract runtime');
      return sha256(Buffer.from(code.slice(2),'hex'));
    }));
    if (observed.some(value=>value!==contract.runtimeSha256)) throw Error(`Deployed runtime mismatch: ${contract.role}`);
  }
  return {status:'VERIFIED_LISTED_RUNTIME_ONLY' as const,chainId:deployment.chainId,
    contractSetDigest:deployment.contractSetDigest,blockHash:block.hash,blockNumber:String(height),
    blockTimestamp:String(block.time),sources:[first.sourceId,second.sourceId],contracts};
}
