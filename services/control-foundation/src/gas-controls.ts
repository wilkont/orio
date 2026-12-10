import type { Pool, PoolClient } from 'pg';
import type { Posting, Receipt } from './ledger.ts';
import { gasDigest, gasReference, gasUnits, reconcileGas, validateGasCost, validateGasQuote } from './gas-policy.ts';
import type { GasCost, GasQuote } from './gas-policy.ts';
import { previewFinalizedBaseGas } from './base-gas-reconciliation.ts';
import { observeFinalizedCompanyOuterRevert,previewFinalizedCompanyBaseGas } from './base-company-bundle-fees.ts';
import { createHash } from 'node:crypto';
import { chainObject } from './chain-evidence.ts';
import { readCompanyBundleDraft,readCompanyBundleLiquidity,readCompanyBundleSigningCompletion,
  readCompanyBundleSubmission } from './company-bundle-archive.ts';
import { verifyCompanyBundleSigningApproval } from './company-bundle-signing-approval.ts';
import type { CompanyBundleSigningApproval,CompanyBundleSigningTrust } from './company-bundle-signing-approval.ts';
import { validateCompanyBundleBroadcastReadiness,verifyCompanyBundleBroadcastApproval } from './company-bundle-broadcast-approval.ts';
import type { CompanyBundleBroadcastApproval,CompanyBundleBroadcastReadiness,CompanyBundleBroadcastTrust } from './company-bundle-broadcast-approval.ts';
import type { CompanyBundleBroadcastRecoveryTarget } from './company-bundle-broadcast-recovery.ts';
import { verifyWalletEnrollmentSigningApproval } from './wallet-enrollment-signing-approval.ts';
import type { WalletEnrollmentSigningApproval,WalletEnrollmentSigningTrust } from './wallet-enrollment-signing-approval.ts';

export interface GasAuthorization {
  ownerRef: string;
  quoteDigest: string;
  actionDigest: string;
  maximumPaymentUnits: string;
  authorizationDigest: string;
}
export function gasAccounts(quote: Pick<GasQuote, 'ownerRef' | 'paymentAsset' | 'chainId' | 'transactionId'>) {
  const ownerAsset = gasDigest([quote.ownerRef, quote.paymentAsset]);
  const transaction = gasDigest(quote.transactionId);
  return {
    prepaid: 'gas_prepaid_' + ownerAsset, held: 'gas_held_' + transaction,
    reimbursement: 'gas_reimbursement_' + gasDigest(quote.paymentAsset),
    ethAvailable: 'gas_eth_available_' + quote.chainId, ethHeld: 'gas_eth_held_' + transaction,
    expense: 'gas_network_expense_' + quote.chainId,
    recoveryEthUnreconciled: 'gas_recovery_eth_unreconciled_' + transaction,
  };
}
interface Reservation { quote: GasQuote; authorization_digest: string; reserve_sequence: string }
type CompanyBundleRevertClosure = {status:'COMPANY_PAID_BUNDLE_REVERT';actualNetworkWei:string;chargeUnits:'0';refundUnits:string;customerCharged:false};
type WalletEnrollmentRevertClosure = {status:'COMPANY_PAID_WALLET_ENROLLMENT_REVERT';actualNetworkWei:string;chargeUnits:'0';refundUnits:string;customerCharged:false};
type RecoveryFailureClosure = {status:'FAILED_RECOVERY_COMPANY_EXPENSE';actualNetworkWei:string;chargeUnits:'0';
  refundUnits:string;customerCharged:false;unreconciledCompanyWei?:string};
type CompanyOuterRevertPolicy = {mode:'COMPANY_PAYS_OUTER_REVERT';expectedPaymasterRuntimeSha256:string;
  nonceCheckpoint:{blockNumber:string;blockHash:string}};
interface Closure { kind: 'SETTLED' | 'CANCELLED'; result: ReturnType<typeof reconcileGas> | { refundUnits: string } | CompanyBundleRevertClosure | WalletEnrollmentRevertClosure | RecoveryFailureClosure; policy_digest: string | null; journal_sequence: string }
function unbookedExpense(quote: GasQuote, item: { evidence: GasCost; expense_sequence: string | null }): boolean {
  return !item.expense_sequence && validateGasCost(quote, item.evidence) > 0n;
}
const postings = (items: Posting[]): Posting[] => items.filter(item => gasUnits(item.units) > 0n);

/** Owner-only local control writer, not a user API or relayer. Authentication, custody, finalized
 * receipts, monetary-policy approval and release qualification are independent prerequisites. */
export class GasControls {
  private readonly pool: Pool;
  constructor(pool: Pool) { this.pool = pool; }

  private async transaction<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try { await client.query('BEGIN'); const value = await run(client); await client.query('COMMIT'); return value; }
    catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }
  private async account(client: PoolClient, id: string, asset: string, side: 'debit' | 'credit') {
    await client.query('SELECT orio_ledger.create_account($1,$2,$3,false)', [id, asset, side]);
  }
  private async journal(client: PoolClient, id: string, description: string, entries: Posting[]): Promise<Receipt> {
    const result = await client.query<{ sequence: string; request_hash: string; event_hash: string }>(
      'SELECT sequence,request_hash,event_hash FROM orio_ledger.post_journal($1,$1,$2,$3::jsonb)',
      [id, description, JSON.stringify(postings(entries))]);
    const row = result.rows[0];
    if (!row) throw new Error('Missing gas journal');
    return { sequence: row.sequence, requestHash: row.request_hash, eventHash: row.event_hash };
  }
  private async locked(client: PoolClient, transactionId: string): Promise<Reservation> {
    gasReference(transactionId);
    const result = await client.query<Reservation>(
      'SELECT * FROM orio_gas.reservations WHERE transaction_id=$1 FOR UPDATE', [transactionId]);
    const row = result.rows[0];
    if (!row) throw new Error('Missing gas reservation');
    return row;
  }
  private async closure(client: PoolClient, transactionId: string): Promise<Closure | undefined> {
    return (await client.query<Closure>('SELECT * FROM orio_gas.closures WHERE transaction_id=$1', [transactionId])).rows[0];
  }
  private async now(client: PoolClient): Promise<string> {
    return (await client.query<{ time: Date }>('SELECT clock_timestamp() AS time')).rows[0]!.time.toISOString();
  }

  /** Both gas prepayment liability and company-owned ETH must already be independently funded.
   * No customer monetary-reserve account is accepted as a funding source. */
  async reserve(quote: GasQuote, authorization: GasAuthorization): Promise<string> {
    quote = structuredClone(quote); authorization = structuredClone(authorization);
    validateGasQuote(quote, quote.estimatedAt);
    if (quote.paymentMethod !== 'PREPAID') throw new Error('Gas collection adapter required for non-prepaid payment');
    if (authorization.ownerRef !== quote.ownerRef || authorization.quoteDigest !== quote.digest ||
        authorization.actionDigest !== quote.actionDigest || authorization.maximumPaymentUnits !== quote.maximumPaymentUnits ||
        typeof authorization.authorizationDigest !== 'string' || !/^[a-f0-9]{64}$/.test(authorization.authorizationDigest))
      throw new Error('Gas authorization does not bind the quote');
    return this.transaction(async client => {
      // Serialize same-ID creation even before a reservation row exists. Other transactions may
      // share a hash lock conservatively; they cannot share money or receipt identities.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['orio_gas:' + quote.transactionId]);
      const previous = await client.query<Reservation>('SELECT * FROM orio_gas.reservations WHERE transaction_id=$1', [quote.transactionId]);
      if (previous.rows[0]) {
        if (gasDigest(previous.rows[0].quote) !== gasDigest(quote) || previous.rows[0].authorization_digest !== authorization.authorizationDigest)
          throw new Error('Gas reservation idempotency conflict');
        return previous.rows[0].reserve_sequence;
      }
      validateGasQuote(quote, await this.now(client));
      const accounts = gasAccounts(quote), ethAsset = 'native:' + quote.chainId + ':ETH';
      await this.account(client, accounts.prepaid, quote.paymentAsset, 'credit');
      await this.account(client, accounts.held, quote.paymentAsset, 'credit');
      await this.account(client, accounts.ethAvailable, ethAsset, 'debit');
      await this.account(client, accounts.ethHeld, ethAsset, 'debit');
      const receipt = await this.journal(client, 'gas_reserve:' + gasDigest(quote.transactionId), 'Reserve user gas prepayment and company ETH', [
        { accountId: accounts.prepaid, side: 'debit', units: quote.maximumPaymentUnits },
        { accountId: accounts.held, side: 'credit', units: quote.maximumPaymentUnits },
        { accountId: accounts.ethAvailable, side: 'credit', units: quote.maximumNetworkWei },
        { accountId: accounts.ethHeld, side: 'debit', units: quote.maximumNetworkWei },
      ]);
      validateGasQuote(quote, await this.now(client));
      await client.query('INSERT INTO orio_gas.reservations VALUES($1,$2::jsonb,$3,$4)',
        [quote.transactionId, JSON.stringify(quote), authorization.authorizationDigest, receipt.sequence]);
      return receipt.sequence;
    });
  }

  /** Persist the deterministic signed-operation reference BEFORE any broadcast. A retry must
   * query the same reference; an uncertain broadcast cannot allocate another execution slot. */
  async prepare(transactionId: string, operationId: string, executionRef: string, callDigest: string): Promise<void> {
    gasReference(executionRef);
    await this.transaction(async client => {
      const { quote } = await this.locked(client, transactionId);
      const operation = quote.operations.find(item => item.operationId === operationId);
      if (!operation || operation.callDigest !== callDigest) throw new Error('Gas execution differs from authorized call');
      if(quote.chainId==='8453'&&operationId==='create-base-wallet')throw Error('Wallet enrollment requires its dedicated native submission binding');
      const prior = await client.query<{ execution_ref: string }>('SELECT execution_ref FROM orio_gas.submissions WHERE transaction_id=$1 AND operation_id=$2', [transactionId, operationId]);
      if (prior.rows[0]) {
        if (prior.rows[0].execution_ref !== executionRef) throw new Error('Uncertain gas execution cannot be resubmitted under another reference');
        return;
      }
      if (await this.closure(client, transactionId)) throw new Error('Gas reservation is closed');
      validateGasQuote(quote, await this.now(client));
      const costs = await this.costs(client, transactionId);
      const reconciliation = reconcileGas(quote, costs.map(item => item.evidence));
      if (costs.some(item => unbookedExpense(quote, item)) ||
          reconciliation.reasons.some(reason => reason !== 'INCOMPLETE_EXECUTION'))
        throw new Error('Gas execution requires review');
      await client.query('INSERT INTO orio_gas.submissions(transaction_id,operation_id,execution_ref) VALUES($1,$2,$3)', [transactionId, operationId, executionRef]);
    });
  }
  private async costs(client: PoolClient, transactionId: string) {
    return (await client.query<{ evidence: GasCost; expense_sequence: string | null }>(
      'SELECT evidence,expense_sequence FROM orio_gas.costs WHERE transaction_id=$1 ORDER BY operation_id', [transactionId])).rows;
  }

  /** Trusted signing coordinator only. Load committed monetary inputs; never accept
   * a caller-supplied quote or a fabricated journal receipt at the signer boundary. */
  async signingReservation(transactionId:string):Promise<{quote:GasQuote;reserveReceipt:Receipt;authorizationDigest:string}> {
    return this.transaction(async client=>{
      const reservation=await this.locked(client,transactionId);
      if(await this.closure(client,transactionId))throw new Error('Gas reservation is closed');
      validateGasQuote(reservation.quote,await this.now(client));
      const row=(await client.query<{sequence:string;request_hash:string;event_hash:string}>(
        'SELECT sequence::text,request_hash,event_hash FROM orio_ledger.journals WHERE sequence=$1',[reservation.reserve_sequence])).rows[0];
      if(!row)throw new Error('Missing committed gas reservation journal');
      return {quote:structuredClone(reservation.quote),authorizationDigest:reservation.authorization_digest,
        reserveReceipt:{sequence:row.sequence,requestHash:row.request_hash,eventHash:row.event_hash}};
    });
  }

  /** Commit the unique EIP-712 permit before a protected backend sees signing material.
   * A timeout may mean signing happened: retain the preparation and held funds. */
  async prepareProtectedSignature(transactionId:string,operationId:string,preparedRef:string,typedDigest:string):Promise<void> {
    gasReference(preparedRef);
    if(typeof typedDigest!=='string'||!/^0x[0-9a-f]{64}$/.test(typedDigest))throw new Error('Invalid protected signing digest');
    await this.transaction(async client=>{
      const {quote}=await this.locked(client,transactionId);
      if(await this.closure(client,transactionId))throw new Error('Gas reservation is closed');
      validateGasQuote(quote,await this.now(client));
      if(!new RegExp('^eip155:'+quote.chainId+':reservation:[a-f0-9]{64}$').test(preparedRef))throw new Error('Invalid protected signing reference');
      const submission=(await client.query<{execution_ref:string}>(
        'SELECT execution_ref FROM orio_gas.submissions WHERE transaction_id=$1 AND operation_id=$2',[transactionId,operationId])).rows[0];
      if(submission?.execution_ref!==preparedRef)throw new Error('Gas execution must be prepared before signing');
      const previous=(await client.query<{prepared_ref:string;typed_digest:string}>(
        'SELECT prepared_ref,typed_digest FROM orio_gas.signing_preparations WHERE transaction_id=$1 AND operation_id=$2',[transactionId,operationId])).rows[0];
      if(previous){
        if(previous.prepared_ref!==preparedRef||previous.typed_digest!==typedDigest)throw new Error('Protected signing payload conflict');
        return;
      }
      await client.query('INSERT INTO orio_gas.signing_preparations VALUES($1,$2,$3,$4)',[transactionId,operationId,preparedRef,typedDigest]);
    });
  }

  /** For account abstraction, prepare the deterministic reservation reference BEFORE obtaining
   * any treasury signature. Bind its final UserOperation hash once after signing, before broadcast.
   * A crash at either stage leaves a non-cancellable hold for reconciliation. */
  async bindExecution(transactionId: string, operationId: string, preparedRef: string,
    executionRef: string, signedPayloadDigest: string): Promise<void> {
    gasReference(preparedRef); gasReference(executionRef);
    if (typeof signedPayloadDigest !== 'string' || !/^[a-f0-9]{64}$/.test(signedPayloadDigest))
      throw new Error('Invalid signed execution digest');
    await this.transaction(async client => {
      const { quote } = await this.locked(client, transactionId);
      if (!new RegExp('^eip155:' + quote.chainId + ':reservation:[a-f0-9]{64}$').test(preparedRef) ||
          !new RegExp('^eip155:' + quote.chainId + ':userop:[a-f0-9]{64}$').test(executionRef))
        throw new Error('Invalid account-abstraction execution binding');
      const submission = (await client.query<{ execution_ref: string }>(
        'SELECT execution_ref FROM orio_gas.submissions WHERE transaction_id=$1 AND operation_id=$2', [transactionId, operationId])).rows[0];
      if (!submission || submission.execution_ref !== preparedRef) throw new Error('Execution was not prepared before signing');
      const prior = (await client.query<{ execution_ref: string; signed_payload_digest: string }>(
        'SELECT * FROM orio_gas.execution_bindings WHERE transaction_id=$1 AND operation_id=$2', [transactionId, operationId])).rows[0];
      if (prior) {
        if (prior.execution_ref !== executionRef || prior.signed_payload_digest !== signedPayloadDigest)
          throw new Error('Conflicting signed execution binding');
        return;
      }
      if (await this.closure(client, transactionId)) throw new Error('Gas reservation is closed');
      await client.query('INSERT INTO orio_gas.execution_bindings VALUES($1,$2,$3,$4)',
        [transactionId, operationId, executionRef, signedPayloadDigest]);
    });
  }

  /** Disposable DB only. The trusted stager independently pins the exact
   * private verifier output; hashes from requesters are not proof. */
  async bindBaseWalletExecutionRehearsal(bytes:Buffer,expectedReportDigest:string){
    const url=new URL(this.pool.options.connectionString??'about:blank'),db=url.pathname.slice(1);
    if(url.protocol!=='postgresql:'||!['127.0.0.1','localhost'].includes(url.hostname)||url.username!=='postgres'||
      url.search||url.hash||!/^orio_test_gas_[a-f0-9]{32}(?![\s\S])/.test(db))
      throw Error('Base wallet binding requires a disposable local PostgreSQL database');
    const is=(v:unknown,p:RegExp):v is string=>typeof v==='string'&&p.test(v);
    const sha=/^[a-f0-9]{64}(?![\s\S])/;
    const hash=/^0x[a-f0-9]{64}(?![\s\S])/;
    const positive=/^[1-9][0-9]{0,77}(?![\s\S])/;
    if(!Buffer.isBuffer(bytes)||bytes.length<1||bytes.length>16000||!is(expectedReportDigest,sha)||
      createHash('sha256').update(bytes).digest('hex')!==expectedReportDigest)throw Error('Untrusted Base wallet admission report');
    const {status,digest,entryPointValidationVerified,bundlerAdmissionVerified,submitted,...proof}=
      chainObject(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)));
    const {transactionId,operationId,chainId,sender,quoteDigest,authorizationDigest,callDigest,permitDigest,reservationId,
      simulationDigest,signedEnvelopeDigest,userOperationHash,blockHash,blockNumber,blockTimestamp,requiredPrefundWei,depositWei}=proof;
    if(status!=='BASE_SIGNED_WALLET_STATE_PREREQUISITES_MET'||Object.keys(proof).length!==17||
      [entryPointValidationVerified,bundlerAdmissionVerified,submitted].some(v=>v!==false)||chainId!=='8453'||
      typeof transactionId!=='string'||typeof operationId!=='string'||!is(sender,/^0x[a-f0-9]{40}(?![\s\S])/)||
      !is(quoteDigest,sha)||!is(authorizationDigest,sha)||!is(callDigest,sha)||!is(simulationDigest,sha)||
      !is(signedEnvelopeDigest,sha)||!is(digest,sha)||!is(permitDigest,hash)||!is(reservationId,hash)||
      !is(userOperationHash,hash)||!is(blockHash,hash)||!is(blockNumber,positive)||!is(blockTimestamp,positive)||
      !is(requiredPrefundWei,positive)||!is(depositWei,positive)||BigInt(requiredPrefundWei)>BigInt(depositWei)||
      gasDigest(proof)!==digest)
      throw Error('Invalid exact Base wallet admission scope');
    gasReference(transactionId);gasReference(operationId);
    const preparedRef='eip155:8453:reservation:'+reservationId.slice(2);
    const executionRef='eip155:8453:userop:'+userOperationHash.slice(2);
    return this.transaction(async client=>{
      const identity=(await client.query<{db:string;role:string}>('SELECT current_database() AS db,session_user AS role')).rows[0];
      if(identity?.db!==db||identity.role!=='postgres')throw Error('Unexpected Base wallet binding database identity');
      const reservation=await this.locked(client,transactionId),{quote}=reservation;
      if(quote.chainId!==chainId||quote.digest!==quoteDigest||reservation.authorization_digest!==authorizationDigest||
        quote.ownerRef!==sender||quote.operations.length!==1||quote.operations[0]?.operationId!==operationId||
        quote.operations[0]?.callDigest!==callDigest||BigInt(requiredPrefundWei)>BigInt(quote.maximumNetworkWei))
        throw Error('Base wallet admission differs from the committed gas reservation');
      const prepared=(await client.query<{execution_ref:string;prepared_ref:string;typed_digest:string}>(`
        SELECT s.execution_ref,p.prepared_ref,p.typed_digest FROM orio_gas.submissions s
        JOIN orio_gas.signing_preparations p USING(transaction_id,operation_id)
        WHERE transaction_id=$1 AND operation_id=$2`,[transactionId,operationId])).rows[0];
      if(prepared?.execution_ref!==preparedRef||prepared.prepared_ref!==preparedRef||prepared.typed_digest!==permitDigest)
        throw Error('Base wallet admission differs from the persisted signing preparation');
      const result={executionRef,signedEnvelopeDigest,admissionDigest:digest,broadcastAuthorized:false,financialExecutionEnabled:false};
      const prior=(await client.query<{
        execution_ref:string;signed_payload_digest:string;admission_digest:string|null;report_sha256:string|null;
      }>(`
        SELECT b.execution_ref,b.signed_payload_digest,a.admission_digest,a.report_sha256
        FROM orio_gas.execution_bindings b LEFT JOIN orio_gas.local_base_wallet_admissions a USING(transaction_id,operation_id)
        WHERE b.transaction_id=$1 AND b.operation_id=$2`,[transactionId,operationId])).rows[0];
      if(prior){
        if(prior.execution_ref!==executionRef||prior.signed_payload_digest!==signedEnvelopeDigest||
          prior.admission_digest!==digest||prior.report_sha256!==expectedReportDigest)
          throw Error('Conflicting or unverified Base wallet execution binding');
        return result;
      }
      if(await this.closure(client,transactionId))throw Error('Gas reservation is closed');
      const now=await this.now(client),seconds=BigInt(Math.floor(Date.parse(now)/1000)),observed=BigInt(blockTimestamp);
      validateGasQuote(quote,now);
      if(observed>seconds||seconds-observed>15n)throw Error('Base wallet admission evidence is stale');
      await client.query('INSERT INTO orio_gas.execution_bindings VALUES($1,$2,$3,$4)',
        [transactionId,operationId,executionRef,signedEnvelopeDigest]);
      await client.query('INSERT INTO orio_gas.local_base_wallet_admissions VALUES($1,$2,$3,$4,$5)',
        [transactionId,operationId,executionRef,digest,expectedReportDigest]);
      return result;
    });
  }

  /** Receipt adapters must authenticate finality, actual fees and per-user-operation allocation.
   * Never submit the entire bundler transaction cost once for each user. */
  async recordCost(transactionId: string, cost: GasCost): Promise<'RECORDED' | 'REVIEW_REQUIRED'> {
    cost = structuredClone(cost);
    return this.transaction(async client => {
      const { quote } = await this.locked(client, transactionId);
      if (quote.chainId==='8453') throw new Error('Base receipt requires the dedicated reconciliation writer');
      return this.recordCostLocked(client,transactionId,quote,cost);
    });
  }

  private async recordCostLocked(client:PoolClient,transactionId:string,quote:GasQuote,cost:GasCost):Promise<'RECORDED'|'REVIEW_REQUIRED'>{
      const amount = validateGasCost(quote, cost);
      const prior = (await client.query<{ evidence: GasCost; expense_sequence: string | null }>(
        'SELECT evidence,expense_sequence FROM orio_gas.costs WHERE transaction_id=$1 AND operation_id=$2', [transactionId, cost.operationId])).rows[0];
      if (prior) {
        if (gasDigest(prior.evidence) !== gasDigest(cost)) throw new Error('Conflicting gas execution receipt');
        return !unbookedExpense(quote, prior) && cost.outcome === 'SUCCESS' ? 'RECORDED' : 'REVIEW_REQUIRED';
      }
      if (await this.closure(client, transactionId)) throw new Error('Gas reservation is closed');
      const submission = (await client.query<{ execution_ref: string }>('SELECT execution_ref FROM orio_gas.submissions WHERE transaction_id=$1 AND operation_id=$2', [transactionId, cost.operationId])).rows[0];
      const binding = (await client.query<{ execution_ref: string }>(
        'SELECT execution_ref FROM orio_gas.execution_bindings WHERE transaction_id=$1 AND operation_id=$2', [transactionId, cost.operationId])).rows[0];
      if (!submission || (binding?.execution_ref ?? submission.execution_ref) !== cost.executionRef ||
          (!binding && submission.execution_ref.includes(':reservation:')))
        throw new Error('Gas receipt does not match prepared execution');
      const existing = await this.costs(client, transactionId);
      const booked = existing.filter(item => item.expense_sequence).reduce((sum, item) => sum + validateGasCost(quote, item.evidence), 0n);
      let sequence: string | null = null;
      // Preserve over-cap evidence without inventing an extra debit or silently drawing reserves.
      // Its unbooked network expenditure remains an explicit reconciliation/recovery obligation.
      if (amount > 0n && booked + amount <= gasUnits(quote.maximumNetworkWei)) {
        const accounts = gasAccounts(quote);
        await this.account(client, accounts.expense, 'native:' + quote.chainId + ':ETH', 'debit');
        sequence = (await this.journal(client, 'gas_cost:' + gasDigest([transactionId, cost.operationId]), 'Actual Base gas expenditure', [
          { accountId: accounts.expense, side: 'debit', units: amount.toString() },
          { accountId: accounts.ethHeld, side: 'credit', units: amount.toString() },
        ])).sequence;
      }
      await client.query('INSERT INTO orio_gas.costs VALUES($1,$2,$3::jsonb,$4)', [transactionId, cost.operationId, JSON.stringify(cost), sequence]);
      return (sequence || amount === 0n) && cost.outcome === 'SUCCESS' ? 'RECORDED' : 'REVIEW_REQUIRED';
  }

  /** Candidate floor-rounding policy: policyDigest is a trusted approval reference, not proof
   * of approval. This method is not wired to a public or live financial execution route. */
  async settle(transactionId: string, policyDigest: string): Promise<ReturnType<typeof reconcileGas>> {
    if (typeof policyDigest !== 'string' || !/^[a-f0-9]{64}$/.test(policyDigest)) throw new Error('Missing gas settlement policy approval reference');
    return this.transaction(async client => {
      const { quote } = await this.locked(client, transactionId);
      if (quote.chainId==='8453') throw new Error('Base receipt requires the dedicated reconciliation writer');
      return this.settleLocked(client,transactionId,quote,policyDigest);
    });
  }

  private async settleLocked(client:PoolClient,transactionId:string,quote:GasQuote,policyDigest:string):Promise<ReturnType<typeof reconcileGas>>{
      const previous = await this.closure(client, transactionId);
      if (previous) {
        if (previous.kind !== 'SETTLED' || previous.policy_digest !== policyDigest) throw new Error('Gas closure conflict');
        return previous.result as ReturnType<typeof reconcileGas>;
      }
      const costs = await this.costs(client, transactionId);
      const result = reconcileGas(quote, costs.map(item => item.evidence));
      if (result.status === 'REVIEW_REQUIRED' || costs.some(item => unbookedExpense(quote, item))) return {
        ...result, status: 'REVIEW_REQUIRED', chargeUnits: null, refundUnits: null,
        reasons: [...new Set([...result.reasons, ...(costs.some(item => unbookedExpense(quote, item)) ? ['UNBOOKED_NETWORK_EXPENSE'] : [])])],
      };
      const accounts = gasAccounts(quote), ethRemainder = gasUnits(quote.maximumNetworkWei) - gasUnits(result.actualNetworkWei);
      await this.account(client, accounts.reimbursement, quote.paymentAsset, 'credit');
      const receipt = await this.journal(client, 'gas_close:' + gasDigest(transactionId), 'Gas reimbursement and unused prepayment credit', [
        { accountId: accounts.held, side: 'debit', units: quote.maximumPaymentUnits },
        { accountId: accounts.prepaid, side: 'credit', units: result.refundUnits! },
        { accountId: accounts.reimbursement, side: 'credit', units: result.chargeUnits! },
        { accountId: accounts.ethAvailable, side: 'debit', units: ethRemainder.toString() },
        { accountId: accounts.ethHeld, side: 'credit', units: ethRemainder.toString() },
      ]);
      await client.query('INSERT INTO orio_gas.closures VALUES($1,$2,$3::jsonb,$4,$5)', [transactionId, 'SETTLED', JSON.stringify(result), policyDigest, receipt.sequence]);
      return result;
  }

  /** Exercise the exact receipt-to-journal boundary on a disposable local DB.
   * No hosted or live credentials, connections, or write authority are accepted. */
  async rehearseBaseGasReceipt(
    first:Parameters<typeof previewFinalizedBaseGas>[0],second:Parameters<typeof previewFinalizedBaseGas>[1],
    input:Parameters<typeof previewFinalizedBaseGas>[2],policyDigest:string,signedPayloadDigest:string,
  ){
    input=structuredClone(input);
    if(!/^[a-f0-9]{64}(?![\s\S])/.test(policyDigest)||!/^[a-f0-9]{64}(?![\s\S])/.test(signedPayloadDigest))
      throw Error('Exact rehearsal policy and signed payload identity required');
    const url=new URL(this.pool.options.connectionString??'about:blank'),db=url.pathname.slice(1);
    if(url.protocol!=='postgresql:'||!['127.0.0.1','localhost'].includes(url.hostname)||url.username!=='postgres'||
      !!url.search||!!url.hash||!/^orio_test_gas_[a-f0-9]{32}$/.test(db))
      throw Error('Base gas rehearsal requires a disposable local PostgreSQL database');
    const observed=await previewFinalizedBaseGas(first,second,input);
    return this.transaction(async client=>{
      const identity=(await client.query<{db:string;role:string}>(
        'SELECT current_database() AS db,session_user AS role')).rows[0];
      if(identity?.db!==db||identity.role!=='postgres')throw Error('Unexpected Base gas rehearsal database identity');
      const id=input.quote.transactionId,{quote}=await this.locked(client,id);
      if(quote.chainId!=='8453'||quote.digest!==observed.quoteDigest||gasDigest(quote)!==gasDigest(input.quote))
        throw Error('Finalized receipt differs from the committed reservation');
      const binding=(await client.query<{execution_ref:string;signed_payload_digest:string}>(`
        SELECT b.execution_ref,b.signed_payload_digest FROM orio_gas.execution_bindings b
        JOIN orio_gas.submissions s USING(transaction_id,operation_id)
        JOIN orio_gas.signing_preparations p ON p.transaction_id=b.transaction_id AND p.operation_id=b.operation_id
          AND p.prepared_ref=s.execution_ref
        WHERE b.transaction_id=$1 AND b.operation_id=$2`,[id,input.operationId])).rows[0];
      if(binding?.execution_ref!==observed.cost.executionRef||binding.signed_payload_digest!==signedPayloadDigest)
        throw Error('Finalized Base receipt lacks the exact persisted signing and UserOperation binding');
      await this.recordCostLocked(client,id,quote,observed.cost);
      const closure=await this.settleLocked(client,id,quote,policyDigest);
      return {scope:'DISPOSABLE_LOCAL_BASE_GAS_REHEARSAL' as const,closure,financialExecutionEnabled:false};
    });
  }

  private companySubmissionDatabase(){
    const url=new URL(this.pool.options.connectionString??'about:blank'),db=url.pathname.slice(1);
    if(url.protocol!=='postgresql:'||!['127.0.0.1','localhost'].includes(url.hostname)||url.username!=='postgres'||
      url.search||url.hash||!/^orio_test_gas_[a-f0-9]{32}(?![\s\S])/.test(db))
      throw Error('Company gas rehearsal requires a disposable local PostgreSQL database');
    return db;
  }

  private async lockCompanySubmission(client:PoolClient,db:string,binding:ReturnType<typeof readCompanyBundleDraft>['binding']){
    const identity=(await client.query('SELECT current_database() AS db,session_user AS role')).rows[0];
    if(identity?.db!==db||identity.role!=='postgres')throw Error('Unexpected company submission database identity');
    const {transactionId,operationId,userOperationHash,signedEnvelopeDigest}=binding;
    const {quote,authorization_digest}=await this.locked(client,transactionId);
    const execution=(await client.query(`
      SELECT b.execution_ref,b.signed_payload_digest FROM orio_gas.execution_bindings b
      JOIN orio_gas.submissions s USING(transaction_id,operation_id)
      JOIN orio_gas.signing_preparations p ON p.transaction_id=s.transaction_id AND p.operation_id=s.operation_id
        AND p.prepared_ref=s.execution_ref
      WHERE b.transaction_id=$1 AND b.operation_id=$2`,[transactionId,operationId])).rows[0];
    if(quote.chainId!=='8453'||quote.digest!==binding.quoteDigest||authorization_digest!==binding.authorizationDigest||
      quote.operations.length!==1||quote.operations[0]?.operationId!==operationId||
      String(Math.floor(Date.parse(quote.expiresAt)/1000))!==binding.validUntil||
      execution?.execution_ref!=='eip155:8453:userop:'+userOperationHash.slice(2)||execution.signed_payload_digest!==signedEnvelopeDigest)
      throw Error('Company submission differs from the committed quote or signed UserOperation');
    return quote;
  }

  /** Record the trusted draft and live funding evidence when fencing its native nonce. */
  async stageCompanyBundleRehearsal(bytes:Buffer,expectedDraftSha256:string,liquidityBytes:Buffer,expectedLiquiditySha256:string){
    const db=this.companySubmissionDatabase(),draft=readCompanyBundleDraft(bytes,expectedDraftSha256);
    const b=draft.binding,id=b.transactionId;
    const liquidity=readCompanyBundleLiquidity(liquidityBytes,expectedLiquiditySha256);
    if(liquidity.transactionId!==id||liquidity.quoteDigest!==b.quoteDigest||liquidity.preparationDigest!==draft.preparationDigest||
      liquidity.signingDigest!==b.signingDigest||liquidity.relayer!==b.relayer||liquidity.relayerNonce!==b.relayerNonce||
      liquidity.unsignedBytes!==BigInt(draft.unsignedBytes))
      throw Error('Company liquidity evidence differs from the exact signing draft');
    return this.transaction(async client=>{
      const quote=await this.lockCompanySubmission(client,db,b);
      const planned=quote.operations[0]!,maxFee=gasUnits(planned.maxFeePerGasWei),l1=gasUnits(planned.l1DataFeeCapWei),
        operator=gasUnits(planned.otherNetworkFeeCapWei);
      if(liquidity.outerGasLimit>gasUnits(planned.executionGasLimit)||liquidity.baseFee>maxFee||liquidity.l1Fee>l1||
        liquidity.operatorFee>operator||liquidity.required!==liquidity.outerGasLimit*maxFee+l1+operator||
        liquidity.expiresAt>Date.parse(quote.expiresAt)||BigInt(liquidity.expiresAt)>gasUnits(b.validUntil)*1000n||
        BigInt(liquidity.observedAt)<gasUnits(b.validAfter)*1000n)
        throw Error('Company liquidity evidence exceeds the committed quote');
      const previous=(await client.query('SELECT * FROM orio_gas.local_company_bundle_preparations WHERE transaction_id=$1',[id])).rows[0];
      if(previous&&(previous.draft_sha256!==draft.draftSha256||previous.preparation_digest!==draft.preparationDigest||
        gasDigest(previous.binding)!==gasDigest(b)))throw Error('Conflicting company nonce preparation');
      const retained=(await client.query('SELECT report_sha256 FROM orio_gas.local_company_bundle_liquidity WHERE transaction_id=$1 AND evidence_digest=$2',
        [id,liquidity.evidenceDigest])).rows[0];
      if(retained){
        if(!previous||retained.report_sha256!==liquidity.reportSha256)throw Error('Conflicting pinned company liquidity report');
      }else{
        const now=await this.now(client);
        validateGasQuote(quote,now);
        if(Date.parse(now)<liquidity.observedAt||Date.parse(now)>=liquidity.expiresAt)
          throw Error('Company liquidity proof expired before staging');
        const seconds=BigInt(Math.floor(Date.parse(now)/1000));
        if(seconds<=gasUnits(b.validAfter)||seconds>=gasUnits(b.validUntil))throw Error('Company permit is outside its signing window');
        if(await this.closure(client,id))throw Error('Company gas hold is already closed');
        if(!previous){
          const claim=await client.query(`INSERT INTO orio_gas.local_base_relayer_nonce_claims
            VALUES($1,$2,$3,'COMPANY_BUNDLE') ON CONFLICT DO NOTHING`,[b.relayer,b.relayerNonce,id]);
          if(claim.rowCount!==1)throw Error('Company relayer nonce is already reserved');
          await client.query('INSERT INTO orio_gas.local_company_bundle_preparations VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)',
            [id,b.operationId,b.relayer,b.relayerNonce,draft.draftSha256,draft.preparationDigest,JSON.stringify(b)]);
        }
        await client.query('INSERT INTO orio_gas.local_company_bundle_liquidity VALUES($1,$2,$3,$4,$5)',
          [id,liquidity.evidenceDigest,liquidity.reportSha256,new Date(liquidity.observedAt),new Date(liquidity.expiresAt)]);
      }
      return {status:'LOCAL_COMPANY_BUNDLE_PREPARATION_RECORDED' as const,transactionId:id,relayer:b.relayer,
        relayerNonce:b.relayerNonce,draftSha256:draft.draftSha256,signingDigest:b.signingDigest,
        liquidityEvidenceDigest:liquidity.evidenceDigest,liquidityExpiresAt:liquidity.expiresAt,signingAuthorized:false};
    });
  }

  /** Consume one exact detached approval in the local rehearsal. Never calls KMS. */
  async claimCompanyBundleSigningRehearsal(input:CompanyBundleSigningApproval,trustInput:CompanyBundleSigningTrust){
    const db=this.companySubmissionDatabase(),approval=structuredClone(input);
    const trust={...trustInput,publicKeyPem:Buffer.from(trustInput.publicKeyPem)};
    return this.transaction(async client=>{
      const identity=(await client.query('SELECT current_database() AS db,session_user AS role')).rows[0];
      if(identity?.db!==db||identity.role!=='postgres')throw Error('Unexpected company signing rehearsal database identity');
      const id=approval.transactionId,{quote}=await this.locked(client,id);
      const stage=(await client.query(`
        SELECT p.binding,p.draft_sha256,l.observed_at,l.expires_at
        FROM orio_gas.local_company_bundle_preparations p
        JOIN orio_gas.local_company_bundle_liquidity l USING(transaction_id)
        WHERE p.transaction_id=$1 AND l.evidence_digest=$2`,[id,approval.liquidityEvidenceDigest])).rows[0];
      if(!stage||stage.draft_sha256!==approval.draftSha256||stage.binding.signingDigest!==approval.signingDigest||
        stage.binding.relayer!==approval.relayer||quote.chainId!=='8453'||quote.digest!==approval.quoteDigest||
        await this.closure(client,id))throw Error('Company signing approval lacks the exact open draft and liquidity evidence');
      const now=await this.now(client),milliseconds=Date.parse(now);
      const approvalDigest=verifyCompanyBundleSigningApproval(approval,trust,milliseconds);
      validateGasQuote(quote,now);
      if(!(stage.observed_at instanceof Date)||!(stage.expires_at instanceof Date)||
        stage.observed_at.getTime()>approval.issuedAt||stage.expires_at.getTime()<approval.expiresAt||
        BigInt(approval.expiresAt)>gasUnits(stage.binding.validUntil)*1000n)
        throw Error('Company signing approval is outside the staged liquidity window');
      const claimed=(await client.query(`
        INSERT INTO orio_gas.local_company_bundle_signing_claims(
          transaction_id,liquidity_evidence_digest,signing_digest,approval_digest,key_arn,package_sha256,claimed_at,expires_at)
        SELECT $1,$2,$3,$4,$5,$6,clock_timestamp(),$7::timestamptz WHERE clock_timestamp()<$7::timestamptz
        ON CONFLICT DO NOTHING RETURNING claimed_at`,[id,approval.liquidityEvidenceDigest,approval.signingDigest,
        approvalDigest,approval.keyArn,approval.packageSha256,new Date(approval.expiresAt)])).rows[0];
      if(!claimed)throw Error('Company signing claim is already consumed or expired');
      return {status:'LOCAL_COMPANY_BUNDLE_SIGNING_CLAIM_CONSUMED' as const,transactionId:id,approvalDigest,
        liquidityEvidenceDigest:approval.liquidityEvidenceDigest,signingDigest:approval.signingDigest,expiresAt:approval.expiresAt,
        claimedAt:(claimed.claimed_at as Date).toISOString(),signingAuthorized:false,broadcastAuthorized:false};
    });
  }

  /** The trusted stager pins the broker completion and independent archive verification. */
  async recordCompanyBundleSubmissionRehearsal(bytes:Buffer,expectedReportSha256:string,expectedArchiveSha256:string,
    completionBytes:Buffer,expectedCompletionSha256:string){
    const db=this.companySubmissionDatabase(),proof=readCompanyBundleSubmission(bytes,expectedReportSha256,expectedArchiveSha256);
    const completion=readCompanyBundleSigningCompletion(completionBytes,expectedCompletionSha256);
    const b=proof.binding,id=b.transactionId;
    if(completion.transactionId!==id||completion.transactionHash!==proof.transactionHash||
      completion.signedNativePayloadSha256!==proof.signedNativePayloadSha256||
      completion.archiveSha256!==proof.submissionArchiveSha256||completion.signingDigest!==proof.signingDigest)
      throw Error('Company signing completion differs from the verified archive');
    return this.transaction(async client=>{
      const quote=await this.lockCompanySubmission(client,db,b);
      const staged=(await client.query(`
        SELECT p.*,c.signing_digest,c.approval_digest,c.claimed_at,c.expires_at FROM orio_gas.local_company_bundle_preparations p
        JOIN orio_gas.local_company_bundle_signing_claims c USING(transaction_id) WHERE p.transaction_id=$1`,[id])).rows[0];
      if(staged?.draft_sha256!==proof.draftSha256||staged.preparation_digest!==proof.preparationDigest||
        staged.signing_digest!==proof.signingDigest||gasDigest(staged.binding)!==gasDigest(b))
        throw Error('Signed company bundle lacks the exact staged nonce preparation and consumed signing claim');
      if(staged.approval_digest!==completion.approvalDigest||!(staged.claimed_at instanceof Date)||!(staged.expires_at instanceof Date)||
        completion.completedAt<staged.claimed_at.getTime()||completion.completedAt>=staged.expires_at.getTime())
        throw Error('Company signing completion differs from the consumed approval window');
      const previous=(await client.query(`
        SELECT p.*,s.native_hash,c.completion_digest,c.report_sha256 AS completion_report_sha256
        FROM orio_gas.local_company_bundle_submission_proofs p
        JOIN orio_gas.local_company_bundle_submissions s USING(transaction_id)
        JOIN orio_gas.local_company_bundle_signing_completions c USING(transaction_id) WHERE p.transaction_id=$1`,[id])).rows[0];
      if(previous){
        if(previous.archive_sha256!==proof.submissionArchiveSha256||previous.report_sha256!==proof.reportSha256||
          previous.native_payload_sha256!==proof.signedNativePayloadSha256||previous.binding_digest!==proof.bindingDigest||
          previous.native_hash!==proof.transactionHash||previous.completion_digest!==completion.completionDigest||
          previous.completion_report_sha256!==completion.reportSha256)throw Error('Conflicting verified company submission');
      }else{
        const now=Date.parse(await this.now(client));
        if(completion.completedAt>now)throw Error('Company signing completion is in the future');
        validateGasQuote(quote,new Date(completion.completedAt).toISOString());
        if(await this.closure(client,id))throw Error('Company gas hold is already closed');
        await client.query('INSERT INTO orio_gas.local_company_bundle_submissions VALUES($1,$2,$3,$4,$5)',
          [id,b.operationId,proof.transactionHash,b.relayer,b.bundleCalldataSha256]);
        await client.query('INSERT INTO orio_gas.local_company_bundle_signing_completions VALUES($1,$2,$3,$4,$5)',
          [id,completion.approvalDigest,completion.completionDigest,completion.reportSha256,new Date(completion.completedAt)]);
        await client.query('INSERT INTO orio_gas.local_company_bundle_submission_proofs VALUES($1,$2,$3,$4,$5)',
          [id,proof.submissionArchiveSha256,proof.reportSha256,proof.bindingDigest,proof.signedNativePayloadSha256]);
      }
      return {status:'LOCAL_COMPANY_BUNDLE_SUBMISSION_RECORDED' as const,transactionId:id,transactionHash:proof.transactionHash,
        archiveSha256:proof.submissionArchiveSha256,reportSha256:proof.reportSha256,completionDigest:completion.completionDigest,
        broadcastAuthorized:false};
    });
  }

  /** A committed marker is required before transport. A lost result never opens a second attempt. */
  async claimCompanyBundleBroadcastRehearsal(input:CompanyBundleBroadcastReadiness,approvalInput:CompanyBundleBroadcastApproval,
    trustInput:CompanyBundleBroadcastTrust){
    const db=this.companySubmissionDatabase(),readiness=structuredClone(input),approval=structuredClone(approvalInput);
    const trust={...trustInput,publicKeyPem:Buffer.from(trustInput.publicKeyPem)};
    validateCompanyBundleBroadcastReadiness(readiness);
    const id=readiness.transactionId;
    if(approval.transactionId!==id||approval.transactionHash!==readiness.transactionHash||
      approval.archiveSha256!==readiness.archiveSha256||approval.completionDigest!==readiness.completionDigest||
      approval.readinessDigest!==readiness.evidenceDigest||approval.issuedAt<readiness.observedAt||approval.expiresAt>readiness.expiresAt)
      throw Error('Company broadcast approval differs from the observed transaction or readiness window');
    return this.transaction(async client=>{
      const identity=(await client.query('SELECT current_database() AS db,session_user AS role')).rows[0];
      if(identity?.db!==db||identity.role!=='postgres')throw Error('Unexpected company broadcast rehearsal database identity');
      const {quote}=await this.locked(client,id);
      const committed=(await client.query(`
        SELECT s.native_hash,p.archive_sha256,p.native_payload_sha256,c.completion_digest,prep.binding
        FROM orio_gas.local_company_bundle_submissions s
        JOIN orio_gas.local_company_bundle_submission_proofs p USING(transaction_id)
        JOIN orio_gas.local_company_bundle_signing_completions c USING(transaction_id)
        JOIN orio_gas.local_company_bundle_preparations prep USING(transaction_id) WHERE s.transaction_id=$1`,[id])).rows[0];
      if(!committed||committed.native_hash!==readiness.transactionHash||committed.archive_sha256!==readiness.archiveSha256||
        committed.native_payload_sha256!==readiness.signedNativePayloadSha256||committed.completion_digest!==readiness.completionDigest||
        committed.binding.userOperationHash!==readiness.userOperationHash||quote.chainId!=='8453'||quote.digest!==readiness.quoteDigest||
        readiness.expiresAt>Date.parse(quote.expiresAt)||BigInt(readiness.expiresAt)>gasUnits(committed.binding.validUntil)*1000n||
        await this.closure(client,id))throw Error('Company broadcast claim lacks the exact open hold and committed archive');
      const now=await this.now(client);
      validateGasQuote(quote,now);
      const approvalDigest=verifyCompanyBundleBroadcastApproval(approval,trust,Date.parse(now));
      const claimed=(await client.query(`
        INSERT INTO orio_gas.local_company_bundle_broadcast_claims
        SELECT $1,$2,$3,$4,attempt.claimed_at,$5::timestamptz FROM (SELECT clock_timestamp() AS claimed_at) attempt
        WHERE attempt.claimed_at<$5::timestamptz ON CONFLICT DO NOTHING RETURNING claimed_at`,
        [id,readiness.evidenceDigest,approvalDigest,approval.packageSha256,new Date(approval.expiresAt)])).rows[0];
      if(!claimed)throw Error('Company broadcast claim is already consumed or expired; reconcile the exact transaction hash');
      return {status:'LOCAL_COMPANY_BUNDLE_BROADCAST_CLAIM_CONSUMED' as const,transactionId:id,transactionHash:readiness.transactionHash,
        approvalDigest,readinessDigest:readiness.evidenceDigest,claimedAt:(claimed.claimed_at as Date).toISOString(),
        expiresAt:approval.expiresAt,broadcastAuthorized:false,submitted:false};
    });
  }

  /** Retrieve a committed attempt after a lost acknowledgment, even after the quote has expired. */
  async companyBundleBroadcastRecoveryTargetRehearsal(id:string):Promise<CompanyBundleBroadcastRecoveryTarget>{
    const db=this.companySubmissionDatabase();
    gasReference(id);
    const row=(await this.pool.query(`
      SELECT s.native_hash,s.relayer,s.calldata_digest,p.binding,c.approval_digest,c.readiness_digest
      FROM orio_gas.local_company_bundle_broadcast_claims c
      JOIN orio_gas.local_company_bundle_submissions s USING(transaction_id)
      JOIN orio_gas.local_company_bundle_preparations p USING(transaction_id)
      WHERE c.transaction_id=$1 AND current_database()=$2 AND session_user='postgres'`,[id,db])).rows[0];
    if(!row)throw Error('No committed company broadcast attempt found');
    return {transactionId:id,transactionHash:row.native_hash,relayer:row.relayer,relayerNonce:row.binding.relayerNonce,
      entryPoint:row.binding.entryPoint,calldataSha256:row.calldata_digest,approvalDigest:row.approval_digest,
      readinessDigest:row.readiness_digest};
  }

  /** Atomic company-relayer settlement against a trusted, pre-staged submission in a local fixture. */
  async rehearseCompanyBaseGasReceipt(
    first:Parameters<typeof previewFinalizedCompanyBaseGas>[0],second:Parameters<typeof previewFinalizedCompanyBaseGas>[1],
    input:Parameters<typeof previewFinalizedCompanyBaseGas>[2],policyDigest:string,signedPayloadDigest:string,
    failurePolicy?:'COMPANY_PAYS_REVERT'|CompanyOuterRevertPolicy,
  ){
    const context=structuredClone(input),failure=structuredClone(failurePolicy);
    if(![policyDigest,signedPayloadDigest].every(value=>/^[a-f0-9]{64}(?![\s\S])/.test(value)))
      throw Error('Exact company gas policy and signed payload identity required');
    const db=this.companySubmissionDatabase();

    if(failure!==undefined&&failure!=='COMPANY_PAYS_REVERT'&&
      (failure?.mode!=='COMPANY_PAYS_OUTER_REVERT'||!failure.nonceCheckpoint))
      throw Error('Outer revert closure requires a pinned finalized nonce checkpoint');
    const outerRevert=typeof failure==='object'?await observeFinalizedCompanyOuterRevert(first,second,{
      ...context,expectedPaymasterRuntimeSha256:failure.expectedPaymasterRuntimeSha256,nonceCheckpoint:failure.nonceCheckpoint,
    }):undefined;
    const id=context.quote.transactionId;
    // The ledger reference identifies the reserved operation, even if an outer revert prevented its execution.
    type CompanyFeePreview=Awaited<ReturnType<typeof previewFinalizedCompanyBaseGas>>;
    const {cost,treasury,projection}:{
      cost:GasCost;treasury:CompanyFeePreview['treasury']&{outerFailureEvidence?:typeof outerRevert};
      projection:CompanyFeePreview['projection']|null;
    }=outerRevert?{
      cost:{operationId:context.operationId,
        executionRef:'eip155:8453:userop:'+outerRevert.operationHash.slice(2),outcome:'REVERT',
        executionWei:outerRevert.outer.outerExecutionWei,l1DataWei:outerRevert.outer.outerL1Wei,
        otherNetworkWei:outerRevert.outer.outerOperatorWei,evidenceDigest:outerRevert.evidenceDigest} satisfies GasCost,
      treasury:{entryPointDecreaseWei:'0',relayerReimbursementWei:'0',
        relayerNetworkExpenseWei:outerRevert.actualNetworkWei,relayerNetChangeWei:outerRevert.relayerNetChangeWei,
        outerFailureEvidence:outerRevert},
      projection:null,
    }:await previewFinalizedCompanyBaseGas(first,second,context);
    if(failure==='COMPANY_PAYS_REVERT'&&cost.outcome!=='REVERT')
      throw Error('Company-paid exception requires a finalized UserOperation revert');
    const reimburseRevert=failure!==undefined;
    return this.transaction(async client=>{
      const identity=(await client.query('SELECT current_database() AS db,session_user AS role')).rows[0];
      if(identity?.db!==db||identity.role!=='postgres')throw Error('Unexpected company gas rehearsal database identity');
      const {quote}=await this.locked(client,id);
      if(gasDigest(quote)!==gasDigest(context.quote))throw Error('Company gas receipt differs from the committed hold');
      const binding=(await client.query(`
        SELECT c.native_hash,c.relayer,c.calldata_digest,b.execution_ref,b.signed_payload_digest
        FROM orio_gas.local_company_bundle_submissions c
        JOIN orio_gas.local_company_bundle_submission_proofs v USING(transaction_id)
        JOIN orio_gas.local_company_bundle_signing_completions k USING(transaction_id)
        JOIN orio_gas.execution_bindings b USING(transaction_id,operation_id)
        JOIN orio_gas.submissions s USING(transaction_id,operation_id)
        JOIN orio_gas.signing_preparations p ON p.transaction_id=s.transaction_id AND p.operation_id=s.operation_id
          AND p.prepared_ref=s.execution_ref
        WHERE c.transaction_id=$1 AND c.operation_id=$2`,[id,context.operationId])).rows[0];
      if(binding?.native_hash!==context.operation.transactionHash.toLowerCase()||
        binding.relayer!==context.relayerAddress.toLowerCase()||binding.calldata_digest!==context.bundleCalldataSha256||
        binding.execution_ref!==cost.executionRef||binding.signed_payload_digest!==signedPayloadDigest)
        throw Error('Company receipt lacks the exact staged relayer transaction and signed operation');

      const prior=await this.closure(client,id);
      if(prior){
        const posted=(await client.query('SELECT evidence_digest,treasury FROM orio_gas.local_company_bundle_receipts WHERE transaction_id=$1',[id])).rows[0];
        const priorWasRevert='status' in prior.result&&prior.result.status==='COMPANY_PAID_BUNDLE_REVERT';
        if(prior.kind!=='SETTLED'||prior.policy_digest!==policyDigest||posted?.evidence_digest!==cost.evidenceDigest||
          gasDigest(posted.treasury)!==gasDigest(treasury)||priorWasRevert!==reimburseRevert)
          throw Error('Conflicting company bundle closure');
        return {status:'DISPOSABLE_COMPANY_BASE_GAS_SETTLED' as const,closure:prior.result,treasury,financialExecutionEnabled:false};
      }
      if(outerRevert?.holdReleaseEvidence==='REVIEW_REQUIRED')
        return {status:'DISPOSABLE_COMPANY_BASE_GAS_REVIEW_REQUIRED' as const,closure:null,treasury,financialExecutionEnabled:false};
      if(reimburseRevert){
        const closure=await this.closeCompanyBundleRevert(client,quote,cost,treasury,binding.relayer,policyDigest);
        return {status:'DISPOSABLE_COMPANY_BASE_GAS_SETTLED' as const,closure,treasury,financialExecutionEnabled:false};
      }
      if(projection?.status!=='PROJECTED')
        return {status:'DISPOSABLE_COMPANY_BASE_GAS_REVIEW_REQUIRED' as const,closure:projection,treasury,financialExecutionEnabled:false};
      if(await this.recordCostLocked(client,id,quote,cost)!=='RECORDED')throw Error('Company network expense could not be recorded');
      const closure=await this.settleLocked(client,id,quote,policyDigest);
      if(closure.status!=='SETTLED')throw Error('Company gas hold could not be fully closed');

      // The expense and hold release initially reduce the EntryPoint balance by the network cost.
      // Move the remaining difference between company ETH accounts to match both on-chain balances.
      const net=BigInt(treasury.relayerNetChangeWei);
      let sequence:string|null=null;
      if(net!==0n){
        const entryPoint=gasAccounts(quote).ethAvailable,relayer='gas_base_relayer_eth_'+binding.relayer;
        await this.account(client,relayer,'native:8453:ETH','debit');
        sequence=(await this.journal(client,'gas_company_relayer:'+gasDigest(id),'Company EntryPoint and relayer ETH reconciliation',[
          {accountId:entryPoint,side:net>0n?'credit':'debit',units:String(net>0n?net:-net)},
          {accountId:relayer,side:net>0n?'debit':'credit',units:String(net>0n?net:-net)},
        ])).sequence;
      }
      await client.query('INSERT INTO orio_gas.local_company_bundle_receipts VALUES($1,$2,$3::jsonb,$4)',
        [id,cost.evidenceDigest,JSON.stringify(treasury),sequence]);
      return {status:'DISPOSABLE_COMPANY_BASE_GAS_SETTLED' as const,closure,treasury,financialExecutionEnabled:false};
    });
  }

  private async closeCompanyBundleRevert(client:PoolClient,quote:GasQuote,cost:GasCost,
    treasury:Awaited<ReturnType<typeof previewFinalizedCompanyBaseGas>>['treasury'],relayerAddress:string,policyDigest:string){
    const id=quote.transactionId,accounts=gasAccounts(quote),relayer='gas_base_relayer_eth_'+relayerAddress;
    const expense=validateGasCost(quote,cost),reimbursement=gasUnits(treasury.relayerReimbursementWei);
    const entryPointRemainder=gasUnits(quote.maximumNetworkWei)-reimbursement;
    const relayerDelta=reimbursement-expense;
    await this.account(client,accounts.expense,'native:8453:ETH','debit');
    await this.account(client,relayer,'native:8453:ETH','debit');
    const result:CompanyBundleRevertClosure={status:'COMPANY_PAID_BUNDLE_REVERT',actualNetworkWei:String(expense),chargeUnits:'0',
      refundUnits:quote.maximumPaymentUnits,customerCharged:false};
    const journal=await this.journal(client,'gas_company_bundle_revert:'+gasDigest(id),'Company-paid network expense and full gas prepayment refund',[
      {accountId:accounts.held,side:'debit',units:quote.maximumPaymentUnits},
      {accountId:accounts.prepaid,side:'credit',units:quote.maximumPaymentUnits},
      {accountId:accounts.ethHeld,side:'credit',units:quote.maximumNetworkWei},
      {accountId:accounts.ethAvailable,side:entryPointRemainder<0n?'credit':'debit',
        units:String(entryPointRemainder<0n?-entryPointRemainder:entryPointRemainder)},
      {accountId:accounts.expense,side:'debit',units:String(expense)},
      {accountId:relayer,side:relayerDelta<0n?'credit':'debit',units:String(relayerDelta<0n?-relayerDelta:relayerDelta)},
    ]);
    await client.query('INSERT INTO orio_gas.costs VALUES($1,$2,$3::jsonb,$4)',[id,cost.operationId,JSON.stringify(cost),journal.sequence]);
    await client.query('INSERT INTO orio_gas.closures VALUES($1,$2,$3::jsonb,$4,$5)',
      [id,'SETTLED',JSON.stringify(result),policyDigest,journal.sequence]);
    await client.query('INSERT INTO orio_gas.local_company_bundle_receipts VALUES($1,$2,$3::jsonb,NULL)',
      [id,cost.evidenceDigest,JSON.stringify(treasury)]);
    return result;
  }

  /** Local-only native relay close from independently retained verifier output.
   * The trusted stager authenticates the receipt before pinning the bytes; never
   * expose this method or accept a report/digest pair from a customer. */
  async rehearseBaseRecoveryReceipt(bytes:Buffer,expectedReportDigest:string,expectedArchiveDigest:string,policyDigest:string){
    const digest=/^[a-f0-9]{64}(?![\s\S])/;
    const url=new URL(this.pool.options.connectionString??'about:blank'),db=url.pathname.slice(1);
    if(url.protocol!=='postgresql:'||!['127.0.0.1','localhost'].includes(url.hostname)||url.username!=='postgres'||
      url.search||url.hash||!/^orio_test_gas_[a-f0-9]{32}(?![\s\S])/.test(db))
      throw Error('Base recovery rehearsal requires a disposable local PostgreSQL database');
    if(![expectedReportDigest,expectedArchiveDigest,policyDigest].every(x=>typeof x==='string'&&digest.test(x))||
      !Buffer.isBuffer(bytes)||!bytes.length||bytes.length>16_384||createHash('sha256').update(bytes).digest('hex')!==expectedReportDigest)
      throw Error('Untrusted verified recovery report');
    const r=chainObject(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)));
    const c=chainObject(r.cost);
    const address=(x:unknown):x is string=>typeof x==='string'&&/^0x[0-9a-f]{40}(?![\s\S])/.test(x)&&BigInt(x)!==0n;
    const hash=(x:unknown):x is string=>typeof x==='string'&&/^0x[0-9a-f]{64}(?![\s\S])/.test(x)&&BigInt(x)!==0n;
    const units=(x:unknown):x is string=>typeof x==='string'&&/^(0|[1-9][0-9]{0,77})(?![\s\S])/.test(x);
    const id=r.transactionId;
    const prefix='base-recovery:'+r.account+':';
    if(r.status!=='FINALIZED_GUARDED_BASE_RECOVERY_RELAY_OBSERVED'||r.chainId!=='8453'||r.ledgerPosted!==false||
      r.financialExecutionEnabled!==false||r.submissionArchiveSha256!==expectedArchiveDigest||!address(r.account)||
      !address(r.currentOwner)||!address(r.previousOwner)||new Set([r.account,r.currentOwner,r.previousOwner]).size!==3||
      typeof id!=='string'||!id.startsWith(prefix)||
      !units(id.slice(prefix.length))||BigInt(id.slice(prefix.length))===0n||!hash(r.transactionHash)||!hash(r.blockHash)||
      !units(r.blockNumber)||!units(r.logIndex)||!units(r.timestamp)||!units(r.newRevision)||BigInt(r.newRevision)===0n||
      typeof r.quoteDigest!=='string'||!digest.test(r.quoteDigest)||typeof r.authorizationDigest!=='string'||!digest.test(r.authorizationDigest)||
      c.operationId!=='finalize-recovery'||c.outcome!=='SUCCESS'||c.executionRef!=='eip155:8453:tx:'+r.transactionHash||
      typeof c.evidenceDigest!=='string'||!digest.test(c.evidenceDigest)||
      !units(c.executionWei)||!units(c.l1DataWei)||!units(c.otherNetworkWei)||
      r.executionWei!==c.executionWei||r.l1DataWei!==c.l1DataWei||r.otherNetworkWei!==c.otherNetworkWei||
      r.networkWei!==String(BigInt(c.executionWei)+BigInt(c.l1DataWei)+BigInt(c.otherNetworkWei)))
      throw Error('Invalid exact finalized native recovery evidence');
    const cost:GasCost={operationId:c.operationId,executionRef:c.executionRef,evidenceDigest:c.evidenceDigest,
      outcome:c.outcome,executionWei:c.executionWei,l1DataWei:c.l1DataWei,otherNetworkWei:c.otherNetworkWei};
    const included=BigInt(r.timestamp)*1000n;
    return this.transaction(async client=>{
      const identity=(await client.query('SELECT current_database() AS db,session_user AS role')).rows[0];
      if(identity?.db!==db||identity.role!=='postgres')throw Error('Unexpected Base recovery rehearsal database identity');
      const reservation=await this.locked(client,id),q=reservation.quote;
      if(q.chainId!=='8453'||q.action!=='OTHER'||q.paymentMethod!=='PREPAID'||q.paymentKind!=='STABLECOIN'||
        q.paymentAsset!=='erc20:8453:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'||q.ownerRef!==r.currentOwner||
        q.transactionId!==id||q.operations.length!==1||q.operations[0]!.operationId!==cost.operationId||
        q.digest!==r.quoteDigest||reservation.authorization_digest!==r.authorizationDigest||
        included<BigInt(Date.parse(q.estimatedAt))||included>=BigInt(Date.parse(q.expiresAt)))
        throw Error('Native recovery evidence differs from the committed reservation');
      const submitted=(await client.query(`
        SELECT s.execution_ref,p.prepared_ref,b.signed_payload_digest,n.submission_archive_digest,n.execution_ref AS native_ref
        FROM orio_gas.submissions s
        LEFT JOIN orio_gas.signing_preparations p USING(transaction_id,operation_id)
        LEFT JOIN orio_gas.execution_bindings b USING(transaction_id,operation_id)
        LEFT JOIN orio_gas.local_recovery_submissions n ON n.transaction_id=s.transaction_id
        WHERE s.transaction_id=$1 AND s.operation_id=$2`,[id,cost.operationId])).rows[0];
      if(submitted?.execution_ref!==cost.executionRef||submitted.native_ref!==cost.executionRef||
        submitted.submission_archive_digest!==expectedArchiveDigest||submitted.prepared_ref!==null||submitted.signed_payload_digest!==null)
        throw Error('Native recovery transaction was not recorded as the exact separate relay');
      if(reconcileGas(q,[cost]).status!=='SETTLED'||validateGasCost(q,cost)===0n)
        throw Error('Native recovery expense is not collectible under the committed policy');
      await client.query(`INSERT INTO orio_gas.local_recovery_receipts VALUES($1,$2,$3,$4)
        ON CONFLICT DO NOTHING`,[cost.executionRef,id,expectedReportDigest,expectedArchiveDigest]);
      const proof=(await client.query(`SELECT transaction_id,report_digest,archive_digest FROM orio_gas.local_recovery_receipts
        WHERE execution_ref=$1`,[cost.executionRef])).rows[0];
      if(proof?.transaction_id!==id||proof.report_digest!==expectedReportDigest||proof.archive_digest!==expectedArchiveDigest)
        throw Error('Conflicting retained native recovery receipt');
      if(await this.recordCostLocked(client,id,q,cost)!=='RECORDED')throw Error('Native recovery expense could not be posted');
      const closure=await this.settleLocked(client,id,q,policyDigest);
      if(closure.status!=='SETTLED')throw Error('Native recovery expense could not be closed');
      return {scope:'DISPOSABLE_LOCAL_BASE_RECOVERY_REHEARSAL' as const,closure,financialExecutionEnabled:false};
    });
  }

  /** Local-only nonce and draft fence. The trusted private stager verifies
   * signer/account/transaction semantics before independently pinning bytes. */
  async stageBaseRecoveryRelayRehearsal(bytes:Buffer,expectedDraftDigest:string){
    const url=new URL(this.pool.options.connectionString??'about:blank'),db=url.pathname.slice(1);
    if(url.protocol!=='postgresql:'||!['127.0.0.1','localhost'].includes(url.hostname)||url.username!=='postgres'||
      url.search||url.hash||!/^orio_test_gas_[a-f0-9]{32}(?![\s\S])/.test(db))
      throw Error('Base recovery preparation requires a disposable local PostgreSQL database');
    const digest=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{64}(?![\s\S])/.test(v)&&BigInt('0x'+v)!==0n;
    const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
    if(!digest(expectedDraftDigest)||!Buffer.isBuffer(bytes)||!bytes.length||bytes.length>16_384||sha(bytes)!==expectedDraftDigest)
      throw Error('Untrusted recovery signing draft bytes');
    const data=chainObject(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)));
    const {status,preparationDigest,liveFeeEvidenceIsFinalized,nonceLocked,persistedForSigning,signed,submitted,financialExecutionEnabled,...body}=data;
    if(status!=='UNSIGNED_BASE_NATIVE_RECOVERY_RELAY_DRAFT'||liveFeeEvidenceIsFinalized!==false||
      [nonceLocked,persistedForSigning,signed,submitted,financialExecutionEnabled].some(v=>v!==false)||
      !digest(preparationDigest)||gasDigest(['ORIO-BASE-RECOVERY-DRAFT/v1',body])!==preparationDigest||
      !digest(body.quoteDigest)||!digest(body.authorizationDigest)||typeof body.unsignedType2!=='string'||
      body.unsignedType2.length>8194||!/^0x02(?:[0-9a-f]{2})+(?![\s\S])/.test(body.unsignedType2)||
      typeof body.signingDigest!=='string'||!/^0x[a-f0-9]{64}(?![\s\S])/.test(body.signingDigest)||
      typeof body.relayerNonce!=='string'||!/^(0|[1-9][0-9]{0,15})(?![\s\S])/.test(body.relayerNonce)||
      BigInt(body.relayerNonce)>BigInt(Number.MAX_SAFE_INTEGER))
      throw Error('Invalid exact recovery signing draft');
    const intent=chainObject(body.intent),checkpoint=chainObject(body.checkpoint),receipt=chainObject(body.reserveReceipt);
    const address=(v:unknown):v is string=>typeof v==='string'&&/^0x[a-f0-9]{40}(?![\s\S])/.test(v)&&BigInt(v)!==0n;
    const id=intent.transactionId,relay=intent.relayer,expiry=intent.validUntil,stamp=checkpoint.timestamp;
    if(intent.chainId!=='8453'||intent.operationId!=='finalize-recovery'||!address(relay)||!address(intent.account)||
      !address(intent.previousOwner)||!address(intent.payer)||new Set([relay,intent.account,intent.previousOwner,intent.payer]).size!==4||
      typeof intent.recoveryNonce!=='string'||!/^[1-9][0-9]{0,77}(?![\s\S])/.test(intent.recoveryNonce)||
      typeof intent.ownerRevision!=='string'||!/^(0|[1-9][0-9]{0,77})(?![\s\S])/.test(intent.ownerRevision)||
      BigInt(intent.ownerRevision)>=BigInt(intent.recoveryNonce)||BigInt(intent.recoveryNonce)>=1n<<256n||
      typeof intent.proposal!=='string'||!/^0x[a-f0-9]{64}(?![\s\S])/.test(intent.proposal)||BigInt(intent.proposal)===0n||
      id!=='base-recovery:'+intent.account+':'+intent.recoveryNonce||intent.target!==intent.account||intent.value!=='0'||
      typeof intent.data!=='string'||!/^0x3243adc2[a-f0-9]{320}(?![\s\S])/.test(intent.data)||
      !digest(intent.actionDigest)||!digest(intent.callDigest)||gasDigest(['ORIO-RECOVERY-FINALIZE-CALL/v1',intent.target,intent.value,intent.data])!==intent.callDigest||
      typeof expiry!=='string'||!/^[1-9][0-9]{0,14}(?![\s\S])/.test(expiry)||BigInt(expiry)>=1n<<48n||
      typeof stamp!=='string'||!/^[1-9][0-9]{0,14}(?![\s\S])/.test(stamp)||BigInt(stamp)>=BigInt(expiry)||
      typeof checkpoint.blockHash!=='string'||!/^0x[a-f0-9]{64}(?![\s\S])/.test(checkpoint.blockHash)||
      typeof receipt.sequence!=='string'||!/^[1-9][0-9]{0,19}(?![\s\S])/.test(receipt.sequence)||
      !digest(receipt.requestHash)||!digest(receipt.eventHash))
      throw Error('Invalid recovery draft target, nonce, checkpoint or reserve receipt');
    const word=(x:string)=>BigInt(x).toString(16).padStart(64,'0');
    if(intent.data!=='0x3243adc2'+intent.proposal.slice(2)+word(intent.ownerRevision)+word(intent.recoveryNonce)+word(expiry)+word(relay))
      throw Error('Recovery calldata differs from the exact guarded intent');
    const payload=sha(Buffer.from(body.unsignedType2.slice(2),'hex'));
    return this.transaction(async client=>{
      const identity=(await client.query('SELECT current_database() AS db,session_user AS role')).rows[0];
      if(identity?.db!==db||identity.role!=='postgres')throw Error('Unexpected Base recovery preparation database identity');
      const reserved=await this.locked(client,id),q=reserved.quote,now=await this.now(client);
      validateGasQuote(q,now);
      if(Date.parse(now)<Number(stamp)*1000||Date.parse(now)-Number(stamp)*1000>60_000||
        Math.floor(Date.parse(q.expiresAt)/1000)!==Number(expiry)||Date.parse(now)>=Number(expiry)*1000||
        q.chainId!=='8453'||q.action!=='OTHER'||q.paymentMethod!=='PREPAID'||q.paymentKind!=='STABLECOIN'||
        q.paymentAsset!=='erc20:8453:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'||q.ownerRef!==intent.payer||
        q.digest!==body.quoteDigest||q.actionDigest!==intent.actionDigest||q.maximumNetworkWei!==body.maximumNetworkWei||
        q.operations.length!==1||q.operations[0]!.operationId!==intent.operationId||q.operations[0]!.callDigest!==intent.callDigest||
        reserved.authorization_digest!==body.authorizationDigest||reserved.reserve_sequence!==receipt.sequence)
        throw Error('Recovery draft does not match the current exact hold or time window');
      const journal=(await client.query('SELECT request_hash,event_hash FROM orio_ledger.journals WHERE sequence=$1',[receipt.sequence])).rows[0];
      if(journal?.request_hash!==receipt.requestHash||journal.event_hash!==receipt.eventHash)
        throw Error('Recovery draft lacks the committed reserve journal identity');
      if(await this.closure(client,id)||(await client.query('SELECT 1 FROM orio_gas.submissions WHERE transaction_id=$1',[id])).rowCount)
        throw Error('Recovery gas is closed or a submission already exists');
      await client.query(`INSERT INTO orio_gas.local_recovery_preparations VALUES($1,$2,$3,$4,$5,$6,$7,to_timestamp($8::bigint))
        ON CONFLICT DO NOTHING`,[id,relay,body.relayerNonce,expectedDraftDigest,preparationDigest,payload,body.signingDigest,expiry]);
      const retained=(await client.query(`SELECT relay_address,relay_nonce::text,draft_digest,preparation_digest,unsigned_payload_digest,signing_digest
        FROM orio_gas.local_recovery_preparations WHERE transaction_id=$1`,[id])).rows[0];
      if(retained?.relay_address!==relay||retained.relay_nonce!==body.relayerNonce||retained.draft_digest!==expectedDraftDigest||
        retained.preparation_digest!==preparationDigest||retained.unsigned_payload_digest!==payload||
        retained.signing_digest!==body.signingDigest)
        throw Error('Recovery proposal or relayer nonce already has a different immutable preparation');
      return {status:'LOCAL_BASE_RECOVERY_PREPARATION_RECORDED' as const,transactionId:id,relayer:relay,
        relayerNonce:body.relayerNonce,preparationDigest,draftSha256:expectedDraftDigest,signingDigest:body.signingDigest,
        signingAuthorized:false,submitted:false,financialExecutionEnabled:false};
    });
  }

  /** A finalized reverted native relay never bills the customer. Rehearse
   * returning the entire prepayment and absorbing verified ETH from company accounts. */
  async rehearseFailedBaseRecoveryReceipt(bytes:Buffer,expectedReportDigest:string,expectedArchiveDigest:string,policyDigest:string){
    const url=new URL(this.pool.options.connectionString??'about:blank'),db=url.pathname.slice(1);
    if(url.protocol!=='postgresql:'||!['127.0.0.1','localhost'].includes(url.hostname)||url.username!=='postgres'||
      url.search||url.hash||!/^orio_test_gas_[a-f0-9]{32}(?![\s\S])/.test(db))
      throw Error('Failed Base recovery rehearsal requires a disposable local PostgreSQL database');
    const digest=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{64}(?![\s\S])/.test(v)&&BigInt('0x'+v)!==0n;
    if(![expectedReportDigest,expectedArchiveDigest,policyDigest].every(digest)||!Buffer.isBuffer(bytes)||
      !bytes.length||bytes.length>16_384||createHash('sha256').update(bytes).digest('hex')!==expectedReportDigest)
      throw Error('Untrusted failed recovery report');
    const r=chainObject(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes))),c=chainObject(r.cost);
    const id=r.transactionId,payer=r.payer;
    if(r.status!=='FINALIZED_GUARDED_BASE_RECOVERY_FAILURE_OBSERVED'||r.chainId!=='8453'||r.ledgerPosted!==false||
      r.financialExecutionEnabled!==false||r.customerChargeAllowed!==false||
      r.submissionArchiveSha256!==expectedArchiveDigest||typeof r.account!=='string'||
      !/^0x[a-f0-9]{40}(?![\s\S])/.test(r.account)||typeof id!=='string'||
      !/^base-recovery:0x[a-f0-9]{40}:[1-9][0-9]{0,77}(?![\s\S])/.test(id)||!id.startsWith('base-recovery:'+r.account+':')||
      typeof payer!=='string'||!/^0x[a-f0-9]{40}(?![\s\S])/.test(payer)||BigInt(payer)===0n||payer===r.account||
      typeof r.transactionHash!=='string'||!/^0x[a-f0-9]{64}(?![\s\S])/.test(r.transactionHash)||
      typeof r.blockHash!=='string'||!/^0x[a-f0-9]{64}(?![\s\S])/.test(r.blockHash)||
      typeof r.blockNumber!=='string'||!/^[1-9][0-9]{0,19}(?![\s\S])/.test(r.blockNumber)||
      typeof r.timestamp!=='string'||!/^[1-9][0-9]{0,14}(?![\s\S])/.test(r.timestamp)||
      !digest(r.quoteDigest)||!digest(r.authorizationDigest)||typeof r.outsideQuoteDeadline!=='boolean'||
      typeof r.outsideQuotedFees!=='boolean'||c.operationId!=='finalize-recovery'||c.outcome!=='REVERT'||
      c.executionRef!=='eip155:8453:tx:'+r.transactionHash||!digest(c.evidenceDigest)||
      typeof c.executionWei!=='string'||typeof c.l1DataWei!=='string'||typeof c.otherNetworkWei!=='string'||
      r.executionWei!==c.executionWei||r.l1DataWei!==c.l1DataWei||r.otherNetworkWei!==c.otherNetworkWei)
      throw Error('Invalid nonbillable finalized recovery failure evidence');
    const cost:GasCost={operationId:c.operationId,executionRef:c.executionRef,evidenceDigest:c.evidenceDigest,
      outcome:c.outcome,executionWei:c.executionWei,l1DataWei:c.l1DataWei,otherNetworkWei:c.otherNetworkWei};
    const included=BigInt(r.timestamp)*1000n;
    return this.transaction(async client=>{
      const identity=(await client.query('SELECT current_database() AS db,session_user AS role')).rows[0];
      if(identity?.db!==db||identity.role!=='postgres')throw Error('Unexpected failed recovery rehearsal database identity');
      const reservation=await this.locked(client,id),q=reservation.quote,operation=q.operations[0];
      validateGasQuote(q,q.estimatedAt);
      if(q.chainId!=='8453'||q.action!=='OTHER'||q.paymentMethod!=='PREPAID'||q.paymentKind!=='STABLECOIN'||
        q.paymentAsset!=='erc20:8453:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'||q.ownerRef!==payer||
        q.digest!==r.quoteDigest||reservation.authorization_digest!==r.authorizationDigest||q.operations.length!==1||
        operation?.operationId!==cost.operationId||included<BigInt(Date.parse(q.estimatedAt))||
        r.outsideQuoteDeadline!==(included>=BigInt(Math.floor(Date.parse(q.expiresAt)/1000))*1000n))
        throw Error('Failed recovery evidence differs from the exact committed hold');
      const submitted=(await client.query(`SELECT s.execution_ref,n.submission_archive_digest
        FROM orio_gas.submissions s JOIN orio_gas.local_recovery_submissions n
          ON n.transaction_id=s.transaction_id AND n.execution_ref=s.execution_ref
        WHERE s.transaction_id=$1 AND s.operation_id=$2`,[id,cost.operationId])).rows[0];
      if(submitted?.execution_ref!==cost.executionRef||submitted.submission_archive_digest!==expectedArchiveDigest)
        throw Error('Failed recovery lacks the exact recorded native relay');
      const held=gasUnits(q.maximumNetworkWei),actual=validateGasCost(q,cost);
      if(actual===0n||r.networkWei!==String(actual)||
        gasUnits(cost.executionWei)>gasUnits(operation.executionGasLimit)*gasUnits(operation.maxFeePerGasWei)||
        r.outsideQuotedFees!==(actual>held||gasUnits(cost.l1DataWei)>gasUnits(operation.l1DataFeeCapWei)||
          gasUnits(cost.otherNetworkWei)>gasUnits(operation.otherNetworkFeeCapWei)))
        throw Error('Invalid company recovery expense evidence');
      const overrun=actual>held?actual-held:0n;
      const result:RecoveryFailureClosure={status:'FAILED_RECOVERY_COMPANY_EXPENSE',actualNetworkWei:String(actual),chargeUnits:'0',
        refundUnits:q.maximumPaymentUnits,customerCharged:false};
      const previous=await this.closure(client,id);
      if(previous){
        const fingerprint=(await client.query('SELECT * FROM orio_gas.local_recovery_receipts WHERE execution_ref=$1',[cost.executionRef])).rows[0];
        if('unreconciledCompanyWei' in previous.result){
          const shortfall=previous.result.unreconciledCompanyWei;
          if(typeof shortfall!=='string'||gasUnits(shortfall,true)>overrun)throw Error('Invalid recorded recovery ETH shortfall');
          result.unreconciledCompanyWei=shortfall;
        }
        if(previous.kind!=='SETTLED'||previous.policy_digest!==policyDigest||gasDigest(previous.result)!==gasDigest(result)||
          fingerprint?.transaction_id!==id||fingerprint.report_digest!==expectedReportDigest||fingerprint.archive_digest!==expectedArchiveDigest)
          throw Error('Conflicting native recovery failure closure');
        return result;
      }
      const accounts=gasAccounts(q);
      await this.account(client,accounts.expense,'native:8453:ETH','debit');
      let availableDebit=0n;
      let unreconciled=0n;
      if(overrun>0n){
        // Use the same lock as post_journal so another posting cannot spend the balance we read.
        await client.query('SELECT sequence FROM orio_ledger.chain_head WHERE singleton FOR UPDATE');
        const balance=(await client.query<{units:string}>(`SELECT
          COALESCE(sum(CASE side WHEN 'debit' THEN units ELSE -units END),0)::text AS units
          FROM orio_ledger.postings WHERE account_id=$1`,[accounts.ethAvailable])).rows[0]!;
        const available=gasUnits(balance.units);
        availableDebit=available<overrun?available:overrun;
        unreconciled=overrun-availableDebit;
        if(unreconciled>0n){
          // This credit marks an unreconciled company expense. It cannot fund a gas reservation.
          await this.account(client,accounts.recoveryEthUnreconciled,'native:8453:ETH','credit');
          result.unreconciledCompanyWei=String(unreconciled);
        }
      }
      await client.query('INSERT INTO orio_gas.local_recovery_receipts VALUES($1,$2,$3,$4)',
        [cost.executionRef,id,expectedReportDigest,expectedArchiveDigest]);
      const receipt=await this.journal(client,'gas_failed_recovery:'+gasDigest(id),'Company-paid failed recovery and full gas prepayment release',[
        {accountId:accounts.held,side:'debit',units:q.maximumPaymentUnits},
        {accountId:accounts.prepaid,side:'credit',units:q.maximumPaymentUnits},
        {accountId:accounts.ethHeld,side:'credit',units:String(held)},
        {accountId:accounts.expense,side:'debit',units:String(actual)},
        {accountId:accounts.ethAvailable,side:overrun>0n?'credit':'debit',units:String(overrun>0n?availableDebit:held-actual)},
        {accountId:accounts.recoveryEthUnreconciled,side:'credit',units:String(unreconciled)},
      ]);
      await client.query('INSERT INTO orio_gas.costs VALUES($1,$2,$3::jsonb,$4)',[id,cost.operationId,JSON.stringify(cost),receipt.sequence]);
      await client.query('INSERT INTO orio_gas.closures VALUES($1,$2,$3::jsonb,$4,$5)',
        [id,'SETTLED',JSON.stringify(result),policyDigest,receipt.sequence]);
      return result;
    });
  }

  /** Bind the exact privately verified signed attempt before any broadcast.
   * Only its hashes are retained. No protected signer or broadcaster is invoked. */
  async bindBaseRecoveryRelayRehearsal(bytes:Buffer,expectedReportDigest:string){
    const url=new URL(this.pool.options.connectionString??'about:blank'),db=url.pathname.slice(1);
    if(url.protocol!=='postgresql:'||!['127.0.0.1','localhost'].includes(url.hostname)||url.username!=='postgres'||
      url.search||url.hash||!/^orio_test_gas_[a-f0-9]{32}(?![\s\S])/.test(db))
      throw Error('Base recovery submission requires a disposable local PostgreSQL database');
    const digest=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{64}(?![\s\S])/.test(v)&&BigInt('0x'+v)!==0n;
    if(!digest(expectedReportDigest)||!Buffer.isBuffer(bytes)||!bytes.length||bytes.length>8192||
      createHash('sha256').update(bytes).digest('hex')!==expectedReportDigest)throw Error('Untrusted recovery submission report');
    const {status,bindingDigest,recorded,broadcastAuthorized,submitted,financialExecutionEnabled,...proof}=
      chainObject(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)));
    const {transactionId:id,relayer,relayerNonce,preparationDigest,draftSha256,signingDigest,signedPayloadSha256,
      submissionArchiveSha256,transactionHash,quoteDigest,authorizationDigest}=proof;
    if(status!=='VERIFIED_BASE_NATIVE_RECOVERY_SUBMISSION'||[recorded,broadcastAuthorized,submitted,financialExecutionEnabled]
       .some(v=>v!==false)||!digest(bindingDigest)||Object.keys(proof).length!==11||
      gasDigest(['ORIO-BASE-RECOVERY-SUBMISSION/v1',proof])!==bindingDigest||typeof id!=='string'||
      !/^base-recovery:0x[a-f0-9]{40}:[1-9][0-9]{0,77}(?![\s\S])/.test(id)||
      typeof relayer!=='string'||!/^0x[a-f0-9]{40}(?![\s\S])/.test(relayer)||BigInt(relayer)===0n||
      typeof relayerNonce!=='string'||!/^(0|[1-9][0-9]{0,15})(?![\s\S])/.test(relayerNonce)||
      ![preparationDigest,draftSha256,signedPayloadSha256,submissionArchiveSha256,quoteDigest,authorizationDigest].every(digest)||
      typeof transactionHash!=='string'||!/^0x[a-f0-9]{64}(?![\s\S])/.test(transactionHash)||BigInt(transactionHash)===0n||
      typeof signingDigest!=='string'||!/^0x[a-f0-9]{64}(?![\s\S])/.test(signingDigest))
      throw Error('Invalid exact private recovery submission binding');
    const ref='eip155:8453:tx:'+transactionHash;
    return this.transaction(async client=>{
      const identity=(await client.query('SELECT current_database() AS db,session_user AS role')).rows[0];
      if(identity?.db!==db||identity.role!=='postgres')throw Error('Unexpected Base recovery submission database identity');
      const {quote,authorization_digest}=await this.locked(client,id),now=await this.now(client);
      validateGasQuote(quote,now);
      const staged=(await client.query(`SELECT relay_address,relay_nonce::text,draft_digest,preparation_digest,signing_digest,expires_at
        FROM orio_gas.local_recovery_preparations WHERE transaction_id=$1`,[id])).rows[0];
      if(staged?.relay_address!==relayer||staged.relay_nonce!==relayerNonce||staged.draft_digest!==draftSha256||
        staged.preparation_digest!==preparationDigest||staged.signing_digest!==signingDigest||
        !(staged.expires_at instanceof Date)||staged.expires_at.getTime()<=Date.parse(now)||
        quote.chainId!=='8453'||quote.action!=='OTHER'||quote.digest!==quoteDigest||authorization_digest!==authorizationDigest||
        await this.closure(client,id))throw Error('Signed recovery binding lacks the exact open preparation and hold');
      const previous=(await client.query('SELECT * FROM orio_gas.local_recovery_submissions WHERE transaction_id=$1',[id])).rows[0];
      if(previous){
        if(previous.execution_ref!==ref||previous.submission_archive_digest!==submissionArchiveSha256||
          previous.verified_report_digest!==expectedReportDigest||previous.binding_digest!==bindingDigest||
          previous.signed_payload_digest!==signedPayloadSha256)throw Error('Conflicting immutable native recovery submission');
      }else{
        if((await client.query('SELECT 1 FROM orio_gas.submissions WHERE transaction_id=$1 OR execution_ref=$2',[id,ref])).rowCount)
          throw Error('Recovery execution was already recorded outside the protected binding path');
        await client.query('INSERT INTO orio_gas.submissions(transaction_id,operation_id,execution_ref) VALUES($1,$2,$3)',
          [id,'finalize-recovery',ref]);
        await client.query('INSERT INTO orio_gas.local_recovery_submissions VALUES($1,$2,$3,$4,$5,$6)',
          [id,ref,submissionArchiveSha256,expectedReportDigest,bindingDigest,signedPayloadSha256]);
      }
      return {status:'LOCAL_BASE_RECOVERY_SUBMISSION_BOUND' as const,transactionId:id,executionRef:ref,bindingDigest,
        broadcastAuthorized:false,submitted:false,financialExecutionEnabled:false};
    });
  }

  private walletEnrollmentDatabase(){
    const url=new URL(this.pool.options.connectionString??'about:blank'),db=url.pathname.slice(1);
    if(url.protocol!=='postgresql:'||!['127.0.0.1','localhost'].includes(url.hostname)||url.username!=='postgres'||
      url.search||url.hash||!/^orio_test_gas_[a-f0-9]{32}(?![\s\S])/.test(db))
      throw Error('Wallet enrollment rehearsal requires a disposable local PostgreSQL database');
    return db;
  }

  /** Persist the checked unsigned envelope and claim its relayer nonce before any signing. */
  async stageBaseWalletEnrollmentRehearsal(bytes:Buffer,expectedDraftDigest:string){
    const db=this.walletEnrollmentDatabase();
    const digest=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{64}(?![\s\S])/.test(value)&&BigInt('0x'+value)!==0n;
    const address=(value:unknown):value is string=>typeof value==='string'&&/^0x[a-f0-9]{40}(?![\s\S])/.test(value)&&BigInt(value)!==0n;
    if(!digest(expectedDraftDigest)||!Buffer.isBuffer(bytes)||!bytes.length||bytes.length>16_384||
      createHash('sha256').update(bytes).digest('hex')!==expectedDraftDigest)throw Error('Untrusted wallet enrollment signing draft');
    const {status,preparationDigest,nonceLocked,persistedForSigning,signed,submitted,financialExecutionEnabled,...draft}=
      chainObject(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)));
    const {quoteDigest,authorizationDigest,relayerNonce,signingDigest,unsignedType2,maximumNetworkWei}=draft;
    const intent=chainObject(draft.intent),hold=chainObject(draft.reserveReceipt),checkpoint=chainObject(draft.checkpoint);
    const {timestamp,blockNumber,blockHash}=checkpoint;
    const {transactionId,account,owner,relayer,validUntil,actionDigest}=intent,transaction=chainObject(intent.transaction);
    if(status!=='UNSIGNED_BASE_WALLET_ENROLLMENT_RELAY_DRAFT'||Object.keys(draft).length!==9||
      [nonceLocked,persistedForSigning,signed,submitted,financialExecutionEnabled].some(value=>value!==false)||
      !digest(preparationDigest)||gasDigest(['ORIO-BASE-WALLET-ENROLLMENT-DRAFT/v1',draft])!==preparationDigest||
      !address(account)||!address(owner)||!address(relayer)||new Set([account,owner,relayer]).size!==3||intent.chainId!=='8453'||
      transactionId!=='base-wallet-enrollment:'+account||transaction.value!=='0'||!digest(transaction.callDigest)||
      ![quoteDigest,authorizationDigest,actionDigest,hold.requestHash,hold.eventHash].every(digest)||
      typeof hold.sequence!=='string'||!/^[1-9][0-9]{0,19}(?![\s\S])/.test(hold.sequence)||
      typeof relayerNonce!=='string'||!/^(0|[1-9][0-9]{0,15})(?![\s\S])/.test(relayerNonce)||BigInt(relayerNonce)>BigInt(Number.MAX_SAFE_INTEGER)||
      typeof validUntil!=='string'||!/^[1-9][0-9]{0,14}(?![\s\S])/.test(validUntil)||BigInt(validUntil)>=1n<<48n||
      Object.keys(checkpoint).length!==3||typeof timestamp!=='string'||!/^[1-9][0-9]{0,14}(?![\s\S])/.test(timestamp)||
      typeof blockNumber!=='string'||!/^[1-9][0-9]{0,19}(?![\s\S])/.test(blockNumber)||
      typeof blockHash!=='string'||!blockHash.startsWith('0x')||!digest(blockHash.slice(2))||
      typeof unsignedType2!=='string'||unsignedType2.length>8194||!/^0x02(?:[0-9a-f]{2})+(?![\s\S])/.test(unsignedType2)||
      typeof signingDigest!=='string'||!signingDigest.startsWith('0x')||!digest(signingDigest.slice(2)))
      throw Error('Invalid exact wallet enrollment signing draft');
    return this.transaction(async client=>{
      const identity=(await client.query('SELECT current_database() AS db,session_user AS role')).rows[0];
      if(identity?.db!==db||identity.role!=='postgres')throw Error('Unexpected wallet enrollment staging identity');
      const reservation=await this.locked(client,transactionId),{quote}=reservation,operation=quote.operations[0];
      const journal=(await client.query(`SELECT request_hash,event_hash FROM orio_ledger.journals WHERE sequence=$1`,
        [reservation.reserve_sequence])).rows[0];
      if(quote.chainId!=='8453'||quote.action!=='OTHER'||quote.ownerRef!==owner||quote.actionDigest!==actionDigest||
        quote.digest!==quoteDigest||reservation.authorization_digest!==authorizationDigest||quote.maximumNetworkWei!==maximumNetworkWei||
        quote.paymentMethod!=='PREPAID'||quote.paymentKind!=='STABLECOIN'||
        quote.paymentAsset!=='erc20:8453:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'||
        quote.operations.length!==1||operation?.operationId!=='create-base-wallet'||operation.callDigest!==transaction.callDigest||
        String(Math.floor(Date.parse(quote.expiresAt)/1000))!==validUntil||reservation.reserve_sequence!==hold.sequence||
        journal?.request_hash!==hold.requestHash||journal.event_hash!==hold.eventHash)
        throw Error('Wallet enrollment draft lacks the exact committed gas hold');
      const previous=(await client.query('SELECT * FROM orio_gas.local_wallet_enrollment_drafts WHERE transaction_id=$1',[transactionId])).rows[0];
      if(previous){
        if(previous.draft_sha256!==expectedDraftDigest||previous.preparation_digest!==preparationDigest||previous.signing_digest!==signingDigest||
          previous.relayer!==relayer||String(previous.relay_nonce)!==relayerNonce)throw Error('Conflicting immutable wallet enrollment draft');
      }else{
        if(await this.closure(client,transactionId))throw Error('Gas reservation is closed');
        const now=await this.now(client),observed=BigInt(timestamp)*1000n,at=BigInt(Date.parse(now));
        validateGasQuote(quote,now);
        if(at<observed||at-observed>60_000n||at>=BigInt(validUntil)*1000n)throw Error('Wallet enrollment signing draft is stale or expired');
        await client.query('INSERT INTO orio_gas.local_base_relayer_nonce_claims VALUES($1,$2,$3,$4)',
          [relayer,relayerNonce,transactionId,'WALLET_ENROLLMENT']);
        await client.query(`INSERT INTO orio_gas.local_wallet_enrollment_drafts
          (transaction_id,relayer,relay_nonce,draft_sha256,draft_bytes,preparation_digest,signing_digest,observed_at,expires_at)
          VALUES($1,$2,$3,$4,$5,$6,$7,to_timestamp($8::bigint),to_timestamp($9::bigint))`,
          [transactionId,relayer,relayerNonce,expectedDraftDigest,bytes,preparationDigest,signingDigest,timestamp,validUntil]);
      }
      return {status:'LOCAL_BASE_WALLET_ENROLLMENT_DRAFT_STAGED' as const,transactionId,relayer,relayNonce:relayerNonce,
        draftSha256:expectedDraftDigest,preparationDigest,signingDigest,signingAuthorized:false,financialExecutionEnabled:false};
    });
  }

  /** Consume a detached local signing approval before the broker can attempt a signature. */
  async claimWalletEnrollmentSigningRehearsal(input:WalletEnrollmentSigningApproval,trustInput:WalletEnrollmentSigningTrust){
    const db=this.walletEnrollmentDatabase(),approval=structuredClone(input);
    const trust={...trustInput,publicKeyPem:Buffer.from(trustInput.publicKeyPem)};
    return this.transaction(async client=>{
      const identity=(await client.query('SELECT current_database() AS db,session_user AS role')).rows[0];
      if(identity?.db!==db||identity.role!=='postgres')throw Error('Unexpected wallet enrollment signing identity');
      const id=approval.transactionId,{quote}=await this.locked(client,id);
      const stage=(await client.query(`SELECT draft_sha256,signing_digest,relayer,observed_at,expires_at
        FROM orio_gas.local_wallet_enrollment_drafts WHERE transaction_id=$1`,[id])).rows[0];
      const now=await this.now(client),approvalDigest=verifyWalletEnrollmentSigningApproval(approval,trust,Date.parse(now));
      if(!stage||stage.draft_sha256!==approval.draftSha256||stage.signing_digest!==approval.signingDigest||
        stage.relayer!==approval.relayer||quote.chainId!=='8453'||quote.digest!==approval.quoteDigest||await this.closure(client,id))
        throw Error('Wallet enrollment signing approval lacks the exact open draft');
      validateGasQuote(quote,now);
      const observed=stage.observed_at.getTime(),expiry=Math.min(observed+60_000,stage.expires_at.getTime());
      if(approval.issuedAt<observed||approval.expiresAt>expiry)
        throw Error('Wallet enrollment approval is outside the staged signing window');
      const claimed=(await client.query(`INSERT INTO orio_gas.local_wallet_enrollment_signing_claims
        (transaction_id,signing_digest,approval_digest,key_arn,package_sha256,claimed_at,expires_at)
        SELECT $1,$2,$3,$4,$5,clock_timestamp(),$6::timestamptz WHERE clock_timestamp()<$6::timestamptz
        ON CONFLICT DO NOTHING RETURNING claimed_at`,[id,approval.signingDigest,approvalDigest,
        approval.keyArn,approval.packageSha256,new Date(approval.expiresAt)])).rows[0];
      if(!claimed)throw Error('Wallet enrollment signing claim is already consumed or expired');
      return {status:'LOCAL_WALLET_ENROLLMENT_SIGNING_CLAIM_CONSUMED' as const,transactionId:id,approvalDigest,
        signingDigest:approval.signingDigest,claimedAt:(claimed.claimed_at as Date).toISOString(),expiresAt:approval.expiresAt,
        signingAuthorized:false,broadcastAuthorized:false};
    });
  }

  /** Retain the exact private signed archive and its independently verified binding in one transaction. */
  async bindBaseWalletEnrollmentRehearsal(bytes:Buffer,expectedReportDigest:string,completion:{
    approvalDigest:string;completedAt:string;archiveBytes:Buffer;
  }){
    const db=this.walletEnrollmentDatabase();
    const digest=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{64}(?![\s\S])/.test(value)&&BigInt('0x'+value)!==0n;
    const address=(value:unknown):value is string=>typeof value==='string'&&/^0x[a-f0-9]{40}(?![\s\S])/.test(value)&&BigInt(value)!==0n;
    if(!digest(expectedReportDigest)||!Buffer.isBuffer(bytes)||!bytes.length||bytes.length>8192||
      createHash('sha256').update(bytes).digest('hex')!==expectedReportDigest)throw Error('Untrusted wallet enrollment submission report');
    const {status,bindingDigest,recorded,broadcastAuthorized,submitted,financialExecutionEnabled,...proof}=
      chainObject(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)));
    const {chainId,transactionId,ownerRef,account,relayer,relayNonce,transactionHash,callDigest,quoteDigest,authorizationDigest,
      submissionArchiveSha256,validUntil,draftSha256,preparationDigest,signingDigest}=proof;
    if(status!=='VERIFIED_BASE_NATIVE_WALLET_ENROLLMENT_SUBMISSION'||chainId!=='8453'||Object.keys(proof).length!==15||
      [recorded,broadcastAuthorized,submitted,financialExecutionEnabled].some(value=>value!==false)||
      !digest(bindingDigest)||gasDigest(['ORIO-BASE-WALLET-ENROLLMENT-SUBMISSION/v1',proof])!==bindingDigest||
      !address(account)||!address(ownerRef)||!address(relayer)||new Set([account,ownerRef,relayer]).size!==3||
      transactionId!=='base-wallet-enrollment:'+account||typeof relayNonce!=='string'||
      !/^(0|[1-9][0-9]{0,15})(?![\s\S])/.test(relayNonce)||BigInt(relayNonce)>BigInt(Number.MAX_SAFE_INTEGER)||
      typeof transactionHash!=='string'||!transactionHash.startsWith('0x')||!digest(transactionHash.slice(2))||
      ![callDigest,quoteDigest,authorizationDigest,submissionArchiveSha256,draftSha256,preparationDigest].every(digest)||
      typeof signingDigest!=='string'||!signingDigest.startsWith('0x')||!digest(signingDigest.slice(2))||
      typeof validUntil!=='string'||!/^[1-9][0-9]{0,14}(?![\s\S])/.test(validUntil)||BigInt(validUntil)>=1n<<48n)
      throw Error('Invalid exact wallet enrollment submission binding');
    const {approvalDigest,completedAt,archiveBytes}=completion;
    const signedAt=Date.parse(completedAt);
    if(!digest(approvalDigest)||!Number.isSafeInteger(signedAt)||new Date(signedAt).toISOString()!==completedAt||
      !Buffer.isBuffer(archiveBytes)||!archiveBytes.length||archiveBytes.length>32_768||
      createHash('sha256').update(archiveBytes).digest('hex')!==submissionArchiveSha256)
      throw Error('Wallet enrollment completion lacks the exact signed archive');
    const executionRef='eip155:8453:tx:'+transactionHash,operationId='create-base-wallet';
    return this.transaction(async client=>{
      const identity=(await client.query('SELECT current_database() AS db,session_user AS role')).rows[0];
      if(identity?.db!==db||identity.role!=='postgres')throw Error('Unexpected wallet enrollment rehearsal identity');
      const {quote,authorization_digest}=await this.locked(client,transactionId),operation=quote.operations[0];
      if(quote.chainId!=='8453'||quote.action!=='OTHER'||quote.ownerRef!==ownerRef||quote.digest!==quoteDigest||
         quote.paymentMethod!=='PREPAID'||quote.paymentKind!=='STABLECOIN'||
         quote.paymentAsset!=='erc20:8453:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'||authorization_digest!==authorizationDigest||
         quote.operations.length!==1||operation?.operationId!==operationId||operation.callDigest!==callDigest||
         String(Math.floor(Date.parse(quote.expiresAt)/1000))!==validUntil)
        throw Error('Enrollment submission lacks the exact committed gas hold');
      const draft=(await client.query(`SELECT relay_nonce::text,relayer,draft_sha256,preparation_digest,signing_digest,observed_at
        FROM orio_gas.local_wallet_enrollment_drafts WHERE transaction_id=$1`,[transactionId])).rows[0];
      if(draft?.relay_nonce!==relayNonce||draft.relayer!==relayer||draft.draft_sha256!==draftSha256||
        draft.preparation_digest!==preparationDigest||draft.signing_digest!==signingDigest)
        throw Error('Enrollment submission lacks the exact staged signing draft');
      const claim=(await client.query(`SELECT signing_digest,approval_digest,claimed_at,expires_at FROM orio_gas.local_wallet_enrollment_signing_claims
        WHERE transaction_id=$1`,[transactionId])).rows[0];
      if(claim?.signing_digest!==signingDigest||claim.approval_digest!==approvalDigest)
        throw Error('Enrollment submission lacks the exact consumed signing claim');
      if(signedAt<claim.claimed_at.getTime()||signedAt>=claim.expires_at.getTime())
        throw Error('Wallet enrollment signature is outside the signing claim window');
      const previous=(await client.query(`SELECT execution_ref,relayer,relay_nonce::text,completed_at,archive_sha256,report_sha256,binding_digest
        FROM orio_gas.local_wallet_enrollment_submissions WHERE transaction_id=$1`,[transactionId])).rows[0];
      if(previous){
        if(previous.execution_ref!==executionRef||previous.relayer!==relayer||previous.relay_nonce!==relayNonce||
           previous.completed_at.getTime()!==signedAt||previous.archive_sha256!==submissionArchiveSha256||
           previous.report_sha256!==expectedReportDigest||previous.binding_digest!==bindingDigest)
          throw Error('Conflicting immutable wallet enrollment submission');
      }else{
        if(await this.closure(client,transactionId))throw Error('Gas reservation is closed');
        const now=await this.now(client);
        if(signedAt>Date.parse(now))throw Error('Wallet enrollment signature completion is in the future');
        validateGasQuote(quote,completedAt);
        if(BigInt(signedAt)>=BigInt(validUntil)*1000n)throw Error('Wallet enrollment quote expired before signing');
        const draftAge=signedAt-draft.observed_at.getTime();
        if(draftAge<0||draftAge>60_000)throw Error('Wallet enrollment signing draft is stale');
        await client.query('INSERT INTO orio_gas.submissions(transaction_id,operation_id,execution_ref) VALUES($1,$2,$3)',
          [transactionId,operationId,executionRef]);
        await client.query(`INSERT INTO orio_gas.local_wallet_enrollment_submissions
          (transaction_id,operation_id,execution_ref,relayer,relay_nonce,approval_digest,completed_at,archive_sha256,archive_bytes,report_sha256,binding_digest)
          VALUES($1,$2,$3,$4,$5,$6,$7::timestamptz,$8,$9,$10,$11)`,[transactionId,operationId,executionRef,relayer,
          relayNonce,approvalDigest,completedAt,submissionArchiveSha256,archiveBytes,expectedReportDigest,bindingDigest]);
      }
      return {status:'LOCAL_BASE_WALLET_ENROLLMENT_SUBMISSION_BOUND' as const,transactionId,executionRef,bindingDigest,approvalDigest,
        archiveSha256:submissionArchiveSha256,
        broadcastAuthorized:false,submitted:false,financialExecutionEnabled:false};
    });
  }

  /** Recover a retained private archive after an ambiguous broker response. No broadcast authority is returned. */
  async readWalletEnrollmentArchiveRehearsal(transactionId:string){
    const db=this.walletEnrollmentDatabase();
    return this.transaction(async client=>{
      const identity=(await client.query('SELECT current_database() AS db,session_user AS role')).rows[0];
      if(identity?.db!==db||identity.role!=='postgres')throw Error('Unexpected wallet enrollment archive identity');
      await this.locked(client,transactionId);
      const row=(await client.query(`SELECT execution_ref,approval_digest,archive_sha256,archive_bytes,binding_digest
        FROM orio_gas.local_wallet_enrollment_submissions WHERE transaction_id=$1`,[transactionId])).rows[0];
      if(!row)throw Error('Wallet enrollment archive was not retained');
      if(createHash('sha256').update(row.archive_bytes).digest('hex')!==row.archive_sha256)
        throw Error('Retained wallet enrollment archive failed its checksum');
      return {transactionId,executionRef:row.execution_ref as string,approvalDigest:row.approval_digest as string,
        expectedArchiveDigest:row.archive_sha256 as string,archiveBytes:row.archive_bytes as Buffer,bindingDigest:row.binding_digest as string,
        broadcastAuthorized:false,financialExecutionEnabled:false};
    });
  }

  /** Settle one independently verified guarded creation or company-paid revert from the exact bound native submission. */
  async rehearseBaseWalletEnrollmentReceipt(bytes:Buffer,expectedReportDigest:string,expectedArchiveDigest:string,policyDigest:string){
    const db=this.walletEnrollmentDatabase();
    const digest=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{64}(?![\s\S])/.test(value)&&BigInt('0x'+value)!==0n;
    const address=(value:unknown):value is string=>typeof value==='string'&&/^0x[a-f0-9]{40}(?![\s\S])/.test(value)&&BigInt(value)!==0n;
    if(![expectedReportDigest,expectedArchiveDigest,policyDigest].every(digest)||!Buffer.isBuffer(bytes)||!bytes.length||bytes.length>16_384||
      createHash('sha256').update(bytes).digest('hex')!==expectedReportDigest)throw Error('Untrusted wallet enrollment receipt report');
    const report=chainObject(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)));
    const receipt=chainObject(report.receipt),rawCost=chainObject(report.cost);
    const {account,transactionId,ownerRef,transactionHash,authorizationDigest,quoteDigest}=report;
    const {outerExecutionWei,outerL1Wei,outerOperatorWei,outerGasUsed,outerEffectiveGasPriceWei,blockTimestamp}=receipt;
    const operationId='create-base-wallet',executionRef='eip155:8453:tx:'+transactionHash;
    const {evidenceDigest}=rawCost;
    const failed=report.status==='FINALIZED_BASE_WALLET_ENROLLMENT_FAILURE_OBSERVED';
    const outcome=failed?'REVERT':'SUCCESS';
    const tag=failed?'ORIO-BASE-WALLET-ENROLLMENT-FAILURE/v1':'ORIO-BASE-WALLET-ENROLLMENT-RECEIPT/v1';
    if((!failed&&report.status!=='FINALIZED_BASE_WALLET_ENROLLMENT_OBSERVED')||report.chainId!=='8453'||
      [report.chargeAuthorized,report.ledgerPosted,report.financialExecutionEnabled].some(value=>value!==false)||
      report.submissionArchiveSha256!==expectedArchiveDigest||!address(account)||!address(ownerRef)||account===ownerRef||
      transactionId!=='base-wallet-enrollment:'+account||typeof transactionHash!=='string'||!transactionHash.startsWith('0x')||
      !digest(transactionHash.slice(2))||![quoteDigest,authorizationDigest].every(digest)||
      (!failed&&!digest(receipt.walletRuntimeSha256))||rawCost.operationId!==operationId||rawCost.executionRef!==executionRef||rawCost.outcome!==outcome||
      rawCost.executionWei!==outerExecutionWei||rawCost.l1DataWei!==outerL1Wei||rawCost.otherNetworkWei!==outerOperatorWei||
      typeof outerExecutionWei!=='string'||typeof outerL1Wei!=='string'||typeof outerOperatorWei!=='string'||
      typeof outerGasUsed!=='string'||typeof outerEffectiveGasPriceWei!=='string'||typeof blockTimestamp!=='string'||!digest(evidenceDigest)||
      evidenceDigest!==gasDigest([tag,expectedArchiveDigest,authorizationDigest,transactionHash,receipt]))
      throw Error('Invalid finalized wallet enrollment evidence');
    const cost:GasCost={operationId,executionRef,outcome,evidenceDigest,
      executionWei:outerExecutionWei,l1DataWei:outerL1Wei,otherNetworkWei:outerOperatorWei};
    const blockTime=gasUnits(blockTimestamp,true),gasUsed=gasUnits(outerGasUsed,true),price=gasUnits(outerEffectiveGasPriceWei,true);
    if(gasUsed*price!==gasUnits(cost.executionWei,true))throw Error('Wallet enrollment execution cost is inconsistent');
    return this.transaction(async client=>{
      const identity=(await client.query('SELECT current_database() AS db,session_user AS role')).rows[0];
      if(identity?.db!==db||identity.role!=='postgres')throw Error('Unexpected wallet enrollment settlement rehearsal identity');
      const reservation=await this.locked(client,transactionId),quote=reservation.quote,operation=quote.operations[0];
      validateGasQuote(quote,quote.estimatedAt);
      if(quote.chainId!=='8453'||quote.action!=='OTHER'||quote.ownerRef!==ownerRef||quote.digest!==quoteDigest||
        quote.paymentMethod!=='PREPAID'||quote.paymentKind!=='STABLECOIN'||
        quote.paymentAsset!=='erc20:8453:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'||
        reservation.authorization_digest!==authorizationDigest||quote.operations.length!==1||operation?.operationId!==operationId||
        blockTime*1000n<BigInt(Date.parse(quote.estimatedAt)))
        throw Error('Finalized wallet creation differs from the committed gas hold');
      const submission=(await client.query(`SELECT execution_ref,archive_sha256 FROM orio_gas.local_wallet_enrollment_submissions
        WHERE transaction_id=$1 AND operation_id=$2`,[transactionId,operationId])).rows[0];
      if(submission?.execution_ref!==executionRef||submission.archive_sha256!==expectedArchiveDigest)
        throw Error('Finalized wallet creation lacks the exact bound native submission');
      const actual=validateGasCost(quote,cost),held=gasUnits(quote.maximumNetworkWei);
      const expired=blockTime>=BigInt(Math.floor(Date.parse(quote.expiresAt)/1000));
      const overCap=gasUnits(cost.l1DataWei)>gasUnits(operation.l1DataFeeCapWei)||gasUnits(cost.otherNetworkWei)>gasUnits(operation.otherNetworkFeeCapWei)||actual>held;
      const result=reconcileGas(quote,[cost]);
      const failureProjection={customerCharged:false,chargeUnits:'0',refundUnits:quote.maximumPaymentUnits};
      if(gasUsed>gasUnits(operation.executionGasLimit)||price>gasUnits(operation.maxFeePerGasWei)||
        (failed?(receipt.outsideQuoteDeadline!==expired||receipt.outsideQuotedFees!==overCap||gasDigest(failureProjection)!==gasDigest(report.projection)):
          (expired||overCap||result.status!=='SETTLED'||gasDigest(result)!==gasDigest(report.projection))))
        throw Error('Wallet enrollment expense is not collectible under the exact quote');
      await client.query('INSERT INTO orio_gas.local_wallet_enrollment_receipts VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
        [transactionId,executionRef,expectedArchiveDigest,expectedReportDigest]);
      const proof=(await client.query(`SELECT execution_ref,archive_sha256,report_sha256
        FROM orio_gas.local_wallet_enrollment_receipts WHERE transaction_id=$1`,[transactionId])).rows[0];
      if(proof?.execution_ref!==executionRef||proof.archive_sha256!==expectedArchiveDigest||proof.report_sha256!==expectedReportDigest)
        throw Error('Conflicting retained wallet enrollment receipt');
      if(failed){
        const closure=await this.closeFailedWalletEnrollment(client,quote,cost,policyDigest,actual,held);
        return {scope:'DISPOSABLE_LOCAL_BASE_WALLET_ENROLLMENT_REHEARSAL' as const,closure,financialExecutionEnabled:false};
      }
      if(await this.recordCostLocked(client,transactionId,quote,cost)!=='RECORDED')throw Error('Wallet enrollment expense could not be posted');
      const closure=await this.settleLocked(client,transactionId,quote,policyDigest);
      if(closure.status!=='SETTLED')throw Error('Wallet enrollment gas hold could not be closed');
      return {scope:'DISPOSABLE_LOCAL_BASE_WALLET_ENROLLMENT_REHEARSAL' as const,closure,financialExecutionEnabled:false};
    });
  }

  private async closeFailedWalletEnrollment(client:PoolClient,quote:GasQuote,cost:GasCost,policyDigest:string,actual:bigint,held:bigint){
    const id=quote.transactionId;
    const result:WalletEnrollmentRevertClosure={status:'COMPANY_PAID_WALLET_ENROLLMENT_REVERT',actualNetworkWei:String(actual),
      chargeUnits:'0',refundUnits:quote.maximumPaymentUnits,customerCharged:false};
    const previous=await this.closure(client,id);
    if(previous){
      if(previous.kind!=='SETTLED'||previous.policy_digest!==policyDigest||gasDigest(previous.result)!==gasDigest(result))
        throw Error('Conflicting failed wallet enrollment closure');
      return result;
    }
    const accounts=gasAccounts(quote);
    await this.account(client,accounts.expense,'native:8453:ETH','debit');
    const journal=await this.journal(client,'gas_wallet_enrollment_revert:'+gasDigest(id),'Company-paid enrollment expense and full gas prepayment refund',[
      {accountId:accounts.held,side:'debit',units:quote.maximumPaymentUnits},
      {accountId:accounts.prepaid,side:'credit',units:quote.maximumPaymentUnits},
      {accountId:accounts.ethHeld,side:'credit',units:String(held)},
      {accountId:accounts.expense,side:'debit',units:String(actual)},
      {accountId:accounts.ethAvailable,side:actual>held?'credit':'debit',units:String(actual>held?actual-held:held-actual)},
    ]);
    await client.query('INSERT INTO orio_gas.costs VALUES($1,$2,$3::jsonb,$4)',[id,cost.operationId,JSON.stringify(cost),journal.sequence]);
    await client.query('INSERT INTO orio_gas.closures VALUES($1,$2,$3::jsonb,$4,$5)',[id,'SETTLED',JSON.stringify(result),policyDigest,journal.sequence]);
    return result;
  }

  async cancelUnsubmitted(transactionId: string): Promise<void> {
    await this.transaction(async client => {
      const { quote } = await this.locked(client, transactionId), previous = await this.closure(client, transactionId);
      if (previous?.kind === 'CANCELLED') return;
      if (previous) throw new Error('Gas reservation is closed');
      const nativeRecovery=(await client.query<{relation:string|null}>(
        "SELECT to_regclass('orio_gas.local_recovery_preparations')::text AS relation")).rows[0]?.relation;
      if(nativeRecovery&&(await client.query('SELECT 1 FROM orio_gas.local_recovery_preparations WHERE transaction_id=$1',[transactionId])).rowCount)
        throw new Error('Prepared native recovery requires reconciliation, not cancellation');
      const enrollmentDrafts=(await client.query<{relation:string|null}>(
        "SELECT to_regclass('orio_gas.local_wallet_enrollment_drafts')::text AS relation")).rows[0]?.relation;
      if(enrollmentDrafts&&(await client.query('SELECT 1 FROM orio_gas.local_wallet_enrollment_drafts WHERE transaction_id=$1',[transactionId])).rowCount)
        throw new Error('Prepared wallet enrollment requires reconciliation, not cancellation');
      // Older local installations do not yet have withdrawal controls. Checking under the
      // reservation lock also serializes cancellation with a linked withdrawal's creation.
      const refundSchema = (await client.query<{ relation: string | null }>(
        "SELECT to_regclass('orio_gas.refund_requests')::text AS relation")).rows[0]?.relation;
      if (refundSchema && (await client.query('SELECT 1 FROM orio_gas.refund_requests WHERE gas_transaction_id=$1', [transactionId])).rowCount)
        throw new Error('Gas reservation supports a pending withdrawal and cannot be cancelled separately');
      if ((await client.query('SELECT 1 FROM orio_gas.submissions WHERE transaction_id=$1', [transactionId])).rowCount)
        throw new Error('Prepared execution requires reconciliation, not cancellation');
      await this.releaseUnsubmittedGas(client,quote);
    });
  }

  /** Release an expired draft only when the protected broker never consumed a signing claim. */
  async expireUnsignedWalletEnrollmentRehearsal(transactionId:string){
    const db=this.walletEnrollmentDatabase();
    return this.transaction(async client=>{
      const identity=(await client.query('SELECT current_database() AS db,session_user AS role')).rows[0];
      if(identity?.db!==db||identity.role!=='postgres')throw Error('Unexpected wallet enrollment expiry identity');
      const {quote}=await this.locked(client,transactionId);
      const previous=await this.closure(client,transactionId);
      const reason='EXPIRED_UNSIGNED_WALLET_ENROLLMENT';
      const result={status:reason,transactionId,refundUnits:quote.maximumPaymentUnits,releaseNetworkWei:quote.maximumNetworkWei,
        financialExecutionEnabled:false};
      if(previous){
        if(previous.kind==='CANCELLED'&&chainObject(previous.result).reason===reason)
          return {...result,journalSequence:previous.journal_sequence};
        throw Error('Gas reservation is closed');
      }
      const stage=(await client.query(`SELECT relayer,relay_nonce::text AS nonce,expires_at,
        EXISTS (SELECT 1 FROM orio_gas.local_wallet_enrollment_signing_claims WHERE transaction_id=$1) AS claimed,
        EXISTS (SELECT 1 FROM orio_gas.submissions WHERE transaction_id=$1) AS submitted
        FROM orio_gas.local_wallet_enrollment_drafts WHERE transaction_id=$1`,[transactionId])).rows[0];
      if(!stage)throw Error('Wallet enrollment draft is missing');
      if(stage.claimed||stage.submitted)throw Error('Wallet enrollment may have been signed and requires reconciliation');
      if(Date.parse(await this.now(client))<stage.expires_at.getTime())throw Error('Wallet enrollment draft has not expired');
      const journalSequence=await this.releaseUnsubmittedGas(client,quote,reason);
      const removed=await client.query(`DELETE FROM orio_gas.local_base_relayer_nonce_claims
        WHERE (relayer,nonce,transaction_id,purpose)=($1,$2,$3,'WALLET_ENROLLMENT')`,[stage.relayer,stage.nonce,transactionId]);
      if(removed.rowCount!==1)throw Error('Exact unsigned wallet enrollment nonce lease could not be released');
      return {...result,journalSequence};
    });
  }

  private async releaseUnsubmittedGas(client:PoolClient,quote:GasQuote,reason?:'EXPIRED_UNSIGNED_WALLET_ENROLLMENT'){
    const accounts=gasAccounts(quote);
    const receipt=await this.journal(client,'gas_close:'+gasDigest(quote.transactionId),'Release unsubmitted gas reservation',[
      {accountId:accounts.held,side:'debit',units:quote.maximumPaymentUnits},
      {accountId:accounts.prepaid,side:'credit',units:quote.maximumPaymentUnits},
      {accountId:accounts.ethAvailable,side:'debit',units:quote.maximumNetworkWei},
      {accountId:accounts.ethHeld,side:'credit',units:quote.maximumNetworkWei},
    ]);
    await client.query('INSERT INTO orio_gas.closures VALUES($1,$2,$3::jsonb,NULL,$4)',
      [quote.transactionId,'CANCELLED',JSON.stringify({refundUnits:quote.maximumPaymentUnits,reason}),receipt.sequence]);
    return receipt.sequence;
  }
}
