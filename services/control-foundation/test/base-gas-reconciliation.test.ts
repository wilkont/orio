import assert from 'node:assert/strict';
import test from 'node:test';
import { observeFinalizedBaseBundleFees,previewFinalizedBaseGas } from '../src/base-gas-reconciliation.ts';

import {address,fixture,source,time} from './fixtures/base-final-fee.ts';

test('a finalized EntryPoint debit above total network cost is observable but cannot be billed',async()=>{
 const input=fixture();
 const readers=[source('one',{debit:1201}),source('two',{debit:1201})] as const;
 const observation=await observeFinalizedBaseBundleFees(...readers,input.operation,input.relayerAddress);
 assert.equal(observation.totalWei,'1120');
 assert.equal(observation.debit.entryPointDebitWei,'1201');
 assert.equal(observation.entryPointDebitMinusOuterWei,'81');
 await assert.rejects(previewFinalizedBaseGas(...readers,input),/exceeds the observed network cost/);
 await assert.rejects(previewFinalizedBaseGas(...readers,fixture('ENTRYPOINT_INCLUSIVE')),/exceeds the observed network cost/);
});

test('separate and EntryPoint-inclusive dedicated receipts preview fees and refunds without duplication',async()=>{
 const separate=await previewFinalizedBaseGas(source('one'),source('two'),fixture());
 assert.equal(separate.projection.status,'PROJECTED');
 assert.equal(separate.projection.actualNetworkWei,'820');
 assert.equal(separate.projection.chargeUnits,'820');
 assert.equal(separate.projection.refundUnits,'1520');
 assert.equal(separate.ledgerPosted,false);
 assert.equal(separate.chargeAuthorized,false);
 const inclusive=await previewFinalizedBaseGas(source('one'),source('two'),fixture('ENTRYPOINT_INCLUSIVE'));
 assert.equal(inclusive.projection.actualNetworkWei,'700');
 assert.equal(inclusive.cost.l1DataWei,'0');
 assert.equal(inclusive.cost.otherNetworkWei,'0');
 assert.equal(inclusive.projection.refundUnits,'1300');
 assert.deepEqual(separate,await previewFinalizedBaseGas(source('one'),source('two'),fixture()));
});
test('shared bundle, stale approval, changed relayer or basis, overlap and provider discrepancies reject',async()=>{
 const f=fixture();
 for(const [a,b,expected] of [
  [{shared:true},{shared:true},/Shared bundle/],
  [{time:time+60},{time:time+60},/validity window/],
  [{from:address(99)},{from:address(99)},/relayer/],
  [{debit:1001},{debit:1001},/overlaps/],
  [{},{l1:101},/disagree/],[{},{operator:21},/disagree/],
 ] as const)await assert.rejects(previewFinalizedBaseGas(source('one',a),source('two',b),f),expected);
 await assert.rejects(previewFinalizedBaseGas(source('one'),source('two'),{...f,feeBasisDigest:'8'.repeat(64)}),/quote/);
});
test('rejects a finalized block whose timestamp precedes a fractional quote start',async()=>{
 const quote=fixture('SEPARATE','300',time*1000+1);
 await assert.rejects(previewFinalizedBaseGas(source('one',{time}),source('two',{time}),quote),/validity window/);
 assert.equal((await previewFinalizedBaseGas(source('one',{time:time+1}),source('two',{time:time+1}),quote)).projection.status,'PROJECTED');
});
test('failed operations and above-cap costs never project a user debit or refund',async()=>{
 const reverted=await previewFinalizedBaseGas(source('one',{reverted:true}),source('two',{reverted:true}),fixture());
 assert.equal(reverted.projection.chargeUnits,null);
 assert.ok(reverted.projection.reasons.includes('FAILURE_POLICY_REQUIRES_APPROVAL'));
 const exceeded=await previewFinalizedBaseGas(source('one'),source('two'),fixture('SEPARATE','99'));
 assert.equal(exceeded.projection.refundUnits,null);
 assert.ok(exceeded.projection.reasons.includes('COMPONENT_CAP_EXCEEDED'));
});
