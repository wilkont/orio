# Finalized UserOperation debit evidence

## Base dedicated-bundle reconciliation preview

`node scripts/preview-base-gas-reconciliation.ts private-reservation-archive.json new-preview.json` rehearses accounting without write access. The private archive contains the committed `quote`, `walletActionDigest` and `feeBasisDigest`, exact expected `operation` and `operationId`, reviewed `relayerAddress` and admitted `attribution` mode. Source these fields from the private reservation and submission records, not customer input. The CLI does not authenticate or create a database reservation. It uses the runtime verifier's two HTTPS provider settings.

Both sources must agree on the finalized EntryPoint event, its direct type-2 transaction from the admitted relayer, exactly one UserOperation event, the quote's validity window, receipt L2 gas and L1 fee, and the operator fee read at the historical block hash. In separate mode, EntryPoint debit must not exceed actual outer L2 cost, and verified L1 and operator costs are each included once. In inclusive mode, the debit must fit under the measured total and no additional fee is added. The trusted bundler policy still must establish which costs it embeds. Unsupported, ambiguous or disputed receipts produce no preview. [Base network fees](https://docs.base.org/specifications/transactions/network-fees)

The existing quote rules project a surplus only if component limits and the failure policy allow it. Reverts or costs above authorized limits leave debit and refund for review. The preview does not change balances, issue a refund, enforce idempotency in a hosted writer, or authorize a user charge.

### Disposable PostgreSQL closure rehearsal

`GasControls.rehearseBaseGasReceipt` is not a hosted worker. It rejects nonlocal connection settings before RPC and verifies the disposable database name and local fixture role before writing. Chain 8453 receipt processing remains denied through the ordinary cost and settlement methods. The rehearsal recomputes two-source evidence, locks the committed quote, and requires the persisted preparation, protected-signing record and immutable final UserOperation/payload binding.

Expense evidence and prepaid closure share one database transaction. An injected closure failure must leave no cost row, closure row, or journal change. Exact concurrent retry returns the original closure, while a different signed payload or closure policy is rejected. A projected review reason must not debit or refund the user. This proves the database transaction and idempotency with synthetic local balances only. It does not apply migrations, grant AWS roles, authorize protected signing, or enable mainnet accounting.

### Bound qualification worker

Pending migration `024_bound_base_gas_close.sql` refuses names other than `orio_base_gas_qualification`. It creates a NOLOGIN role with one parameterless function. A private preparer can persist one immutable, expiring command for a separately authenticated login after checking the finalized receipt and exact authorization. The worker cannot choose a quote, read ledger tables, or supply evidence, amounts, policy, or accounts. The function binds the existing quote and the recorded signing and execution identities, applies the same component limits and integer calculation, and posts only the exact gas expense and prepaid closure. It fails closed for expired, unbound, inconsistent, failed or over-cap commands.

The local PostgreSQL test connects as a non-owner worker and compares the result to the TypeScript independent projection. Concurrent calls return one closure. This proves restricted database privileges only; the migration is not approved for the production database, creates no hosted login, and is not a substitute for authenticated command preparation, cloud deployment, and live release acceptance.

The read-only verifier in services/control-foundation/src/finalized-user-operation.ts checks the exact final EntryPoint UserOperationEvent through two configured chain readers. It binds chain, EntryPoint, account, paymaster, nonce, UserOperation hash, outer transaction and log index. Both sources must agree on the canonical finalized block, execution result, debit and gas used. The shared chain-evidence helpers also preserve the ERC-20 verifier's existing finality/log checks.

It rejects an unsuccessful outer bundle, missing/duplicated/removed logs, substituted parties, malformed event ABI or boolean, unfinalized blocks and source disagreement. A successful outer transaction containing a reverted user operation returns success=false with the exact paid EntryPoint debit. It does not assign failure responsibility or authorize a customer debit. All amounts remain exact integer strings, including values above JavaScript's safe integer range.

The output includes a canonical execution reference compatible with immutable gas bindings, a distinct transaction/log evidence reference, block identity and a digest of the normalized evidence. It exposes entryPointDebitWei, not a purported final user gas bill. EntryPoint's final debit includes the operation's internal charging model; complete Base L1/bundler attribution, surplus/shortfall policy and denomination conversion still need separate evidence. Never add the full bundle's L1 charge to every user or use an earlier paymaster postOp cost-so-far observation as a final bill.

The PostgreSQL/VM bridge now passes real reference-EntryPoint event bytes through this verifier before recording its local debit. The RPC/finality anchors in that test are synthetic, with no public network or independent provider connection. Unit tests cover malformed and conflicting evidence; the bridge ensures the parser matches the actual pinned contract event ABI. No production provider, continuous observer or automated customer-billing route is activated.

For exact payout attribution the verifier also returns executionBoundaryLogIndex, the latest preceding BeforeExecution or UserOperationEvent from the same trusted EntryPoint. A withdrawal transfer must fall strictly after that boundary and before its own final UserOperationEvent, with the same canonical block and transaction. This prevents using a different operation's payout within one bundle. Caller inputs are snapshotted before asynchronous verification; comparisons use verified observation fields.

External reviewers are optional under ADR 0002. The two-source technical verification, user/treasury consent and actual evidence requirements remain intact; they are not independent-review mandates.

Source: the locked @account-abstraction/contracts 0.8.0 interfaces/IEntryPoint.sol and [upstream v0.8 event interface](https://github.com/eth-infinitism/account-abstraction/blob/releases/v0.8/contracts/interfaces/IEntryPoint.sol).
