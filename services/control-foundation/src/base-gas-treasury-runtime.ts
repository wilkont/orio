import { createHash } from 'node:crypto';
import type { HostedBaseTreasuryTarget } from './base-gas-treasury-hosted.ts';
import { privateBaseLedgerConnection, verifyPrivateBaseLedgerDatabase } from './base-ledger-private-connection.ts';

export const treasuryStageLogin='orio_base_treasury_stage_worker';
export const treasuryCreditLogin='orio_base_treasury_credit_worker';
const digest=/^[a-f0-9]{64}(?![\s\S])/;
const sha=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');

export function readPinnedTreasuryArtifact(bytes:Uint8Array,expected:string):unknown {
 if(!digest.test(expected)||sha(bytes)!==expected)throw Error('Untrusted private treasury artifact');
 return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
}

export function readHostedTreasuryTarget(bytes:Uint8Array,expected:string):HostedBaseTreasuryTarget {
 const value=readPinnedTreasuryArtifact(bytes,expected) as HostedBaseTreasuryTarget;
 if(!value||Object.keys(value).sort().join(',')!=='account,contractSetDigest,databaseHost,databaseResourceId,firstProvider,region,releaseDigest,secondProvider'||
    value.account!=='720232346199'||value.region!=='us-east-1'||
    !/^orio-base-ledger-prod\.[a-z0-9]+\.us-east-1\.rds\.amazonaws\.com(?![\s\S])/.test(value.databaseHost)||
    !/^db-[A-Z0-9]{8,64}(?![\s\S])/.test(value.databaseResourceId)||
    ![value.contractSetDigest,value.releaseDigest].every(d=>typeof d==='string'&&digest.test(d)&&d!=='0'.repeat(64))||
    ![value.firstProvider,value.secondProvider].every(p=>typeof p==='string'&&/^[a-z0-9][a-z0-9.-]+(?![\s\S])/.test(p))||
    value.firstProvider===value.secondProvider)throw Error('Invalid hosted Treasury target');
 return Object.freeze(value);
}

type AwsQuery=Parameters<typeof verifyPrivateBaseLedgerDatabase>[2];
type TreasuryLogin=typeof treasuryStageLogin|typeof treasuryCreditLogin;
export function verifyHostedTreasuryDatabase(target:HostedBaseTreasuryTarget,login:TreasuryLogin,aws:AwsQuery){
 return verifyPrivateBaseLedgerDatabase(target,login,aws);
}

export function hostedTreasuryConnection(target:HostedBaseTreasuryTarget,login:TreasuryLogin,
 ca:Uint8Array,env:Readonly<Record<string,string|undefined>>=process.env){
 if(login!==treasuryStageLogin&&login!==treasuryCreditLogin)throw Error('Invalid private Treasury transport');
 return privateBaseLedgerConnection(target,login,ca,env);
}
