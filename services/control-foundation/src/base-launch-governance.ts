import { chainObject } from './chain-evidence.ts';

const zero='0'.repeat(64);
const word=(n:bigint)=>n.toString(16).padStart(64,'0');
const roles={
 proposers:'b09aa5aeb3702cfd50b6b62bc4532604938f21248a27a1d5ca736082b6819cc1',
 executors:'d8aa0f3194971a2a116679f7c2090f6939c8d4e01a2a8d7e41d55e5351469e63',
 cancellers:'fd643c72710c63c0180259aba6b2d05451e3591a24e58b62239378085726f783',
} as const;
type Role = keyof typeof roles;
const roleNames=Object.keys(roles) as Role[];

/** Parse only the governance scope committed by the signed operations evidence. */
export function readBaseLaunchGovernancePolicy(operations:Buffer){
 const failure=()=>Error('Signed operations evidence lacks exact Base launch governance');
 let document,policy;
 try{
  document=chainObject(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(operations)));
  policy=chainObject(document.baseGovernance);
 }catch{throw failure();}
 const {delaySeconds,minimumDelayFloorSeconds}=policy;
 const validDelay=(value:unknown):value is string=>typeof value==='string'&&
  /^[1-9][0-9]{0,14}(?![\s\S])/.test(value)&&BigInt(value)<1n<<48n;
 if(document.schemaVersion!==1||Object.keys(policy).length!==5||!validDelay(delaySeconds)||
    !validDelay(minimumDelayFloorSeconds)||BigInt(delaySeconds)<BigInt(minimumDelayFloorSeconds))throw failure();
 const members=(role:Role):string[]=>{
  const value=policy[role];
  if(!Array.isArray(value)||value.length===0||value.length>8||value.some((v,i)=>typeof v!=='string'||
   !/^0x[0-9a-f]{40}(?![\s\S])/.test(v)||BigInt(v)===0n||i>0&&value[i-1]>=v))throw failure();
  return value;
 };
 return {delaySeconds,minimumDelayFloorSeconds,proposers:members('proposers'),
  executors:members('executors'),cancellers:members('cancellers')};
}

/** Every answer must be a byte-identical, two-provider read from the same block.
 * The signed runtime manifest must pin the separately built enumerable timelock. */
export async function verifyBaseLaunchGovernance(authority:string,
 policy:ReturnType<typeof readBaseLaunchGovernancePolicy>, call:(to:string,data:string)=>Promise<string>){
 const read=(data:string)=>call(authority,data);
 const [delay,floor]=await Promise.all([read('0xf27a0c92'),read('0x69258297')]);
 if(delay!==word(BigInt(policy.delaySeconds))||floor!==word(BigInt(policy.minimumDelayFloorSeconds)))
  throw Error('Base launch timelock delay or floor differs from signed operations');
 const groups=[['admin',zero,[authority]],...roleNames.map(name=>[name,roles[name],policy[name]] as const)] as const;
 for(const [label,role,expected] of groups){
  const [count,admin,open]=await Promise.all([read('0xca15c873'+role),
   read('0x248a9ca3'+role),read('0x91d14854'+role+zero)]);
  if(count!==word(BigInt(expected.length))||admin!==zero||open!==zero)
   throw Error('Base launch governance role count, administration or open access differs: '+label);
  const observed=await Promise.all(expected.map((_,i)=>read('0x9010d07c'+role+word(BigInt(i)))));
  const exact=expected.map(address=>word(BigInt(address)));
  if(observed.sort().some((member,i)=>member!==exact[i]))throw Error('Base launch governance role members differ: '+label);
  const memberships=await Promise.all(exact.map(member=>read('0x91d14854'+role+member)));
  if(memberships.some(member=>member!==word(1n)))throw Error('Base launch governance membership is inconsistent: '+label);
 }
 return {delayWord:delay,policy};
}
