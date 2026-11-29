> November 17 protected-key update: five distinct production-purpose keys now exist, all disabled with signing denied. See ../../infrastructure/aws/PRODUCTION_DISABLED_KEYS_REPORT_2026-11-17.md. Actual signing workloads, reserve arrangements and financial activation remain unfinished.

> November 17 current-state update: hosted SQL 003–019 is installed and verified; private IAM metadata qualification and public read-only HTTPS deployment are complete. Financial operations, production signing and reserve arrangements remain unfinished. See ../../infrastructure/aws/PUBLIC_METADATA_DEPLOYMENT_REPORT_2026-11-17.md. Earlier preparation descriptions below do not override these actual receipts.

# Reserve and treasury activation runbook

Status: preparation for owner-accountable activation; no reserve, production key, financial service or funds transfer has been established by this document. ORIO Inc. (Delaware, US) is the owner-identified operating company, with company-operated protected signing selected. External review remains advisory.

## Required actual arrangement

The on-chain controller/vault model requires actual native master stablecoins held by the qualified reserve vault. Keep customer backing, company conversion-fee cash and Gas Treasury assets segregated in both authority and accounting. Do not substitute a company bank balance, website figure or custody API response for vault backing. Document the company's actual custody authority, customer rights, operating arrangements, service eligibility and reserve valuation controls in release evidence. This runbook does not invent legal ownership terms or an external custodian agreement.

## Ordered preparation

1. Establish and verify protected signing identities and recovery/revocation procedures. Separate governance, settlement, valuation, gas reservation and gas operations authority; one accountable owner may approve multiple categories under current policy, but permissions and signing purposes remain explicit.
2. Complete qualification contracts and backend event adapters, database migration/recovery, customer authorization/recovery, canonical observation, provider/paymaster admission and full network-cost reconciliation. The older qualification contracts reject Base mainnet; the separate Base mainnet candidates are not proof of deployment, operational readiness or release authority. No unsigned environment flag or test pass changes that boundary.
3. For a separately accepted production candidate, record exact chain, code hashes, controller, vault, ORIO currency, master asset and governance configuration. Independently reconcile authentic supply, balances, liabilities, company fees, residuals and outstanding gas obligations. Unavailable data is not zero.
4. Prepare actual funding instructions only after recipients and bytecode are verified. Customer backing must not fund company ETH gas inventory. An empty original-genesis state must be observed, not assumed. Customer issuance must collect validated master value atomically under the approved monetary policy.
5. The owner performs any actual asset-funding transaction through the authorized financial interface with the exact verified recipient and amount. No transfer, purchase, bank account opening or custody agreement is executed by this runbook. Never ask for private keys in chat.
6. Reconcile the resulting finalized evidence through the dual-ledger path and retain immutable receipts/checkpoints. A new key, one successful transfer or a funded gas balance does not establish complete production acceptance.
7. Activate only the specific qualified capabilities and eligible participant scope covered by accountable release evidence. Preserve emergency containment, monitoring, backups/restoration, customer support and treasury replenishment limits. No mandatory external-review waiting period is introduced.

### Signed Base Gas Treasury readiness evidence

The `operations` approval covers the exact operations evidence bytes. For the unsigned Base activation draft, this evidence must be a JSON object with `schemaVersion: 1`, a `baseGas` object containing exactly the five fields below, and any other operational records the approver actually reviewed. Populate it from qualified production observations and approved company limits, not from the test fixture:

- `reservationSigner`: lowercase, nonzero address of the approved protected gas-reservation identity.
- `revision`: the live paymaster revision as a positive decimal string.
- `minimumDepositWei`: the explicitly approved positive minimum company gas deposit, as a decimal wei string. No default amount is authorized.
- `entryPointCodeHash`: the 32-byte Keccak hash used to bind Base EntryPoint v0.8 in the deployment.
- `paymasterCodeHash`: the 32-byte Keccak hash used to bind the paymaster in the wallet factory deployment.

After separately approved and qualified gas configuration, the read-only preflight checks the canonical EntryPoint, the paymaster's governance, signer, revision and enabled state, the wallet factory's paymaster binding and both constructor code-hash commitments. At the same finalized block it checks that the deposit reported by EntryPoint agrees with the paymaster's view and is at least the signed minimum. The preflight neither funds nor enables gas and does not establish an ongoing gas budget or a live bundler path. A signed minimum is not spending authority. Keep financial settlement disabled until exact activation authorization; recheck time-sensitive state before any separately authorized on-chain scheduling or execution.

### Exact company-funded Base gas deposit handoff

An installation or launch approval does not spend ETH. The unsigned funding workflow requires a separate Ed25519 permit from an accountable company treasury approver with the financial role. The permit binds the independently pinned trust registry and exact candidate release, company sender, paymaster, amount in wei, finalized starting deposit and upper deposit limit, one sender nonce, type-2 fee fields and overall network-fee cap, and an issuance/expiry window of at most 24 hours. Do not assume a customer reserve, a dollar-denominated value, or a default funding amount. No smart-account or delegated-EOA funding path is implemented by this tool.

From `services/control-foundation`, use `node scripts/prepare-base-gas-treasury.ts <private-bundle> <treasury-trust-sha256> <new-private-report.json>` with the signed `gas-treasury-funding-permit.json`, `treasury-trust-registry.json`, `deployment.json` and `runtime-contracts.json`. Two independent configured providers must confirm approved deployed runtime, inactive issuance, paused governance-owned paymaster, the same EntryPoint deposit baseline, exact finalized and pending nonce, and no contract/delegated code at the sender. A funding draft is not a signature, authorization to send, or evidence of company ownership.

The operator must use only the exact current nonce and fee envelope through a separately authorized interface and stop if a fresh all-in fee estimate exceeds the approved cap. The type-2 fields constrain execution gas pricing; the all-in cap and permit expiry are not enforced on-chain by `deposit()`. Do not sign or reuse an expired, stale or superseded draft. The [execution JSON-RPC transaction and nonce methods](https://ethereum.org/developers/docs/apis/json-rpc/) only provide observations; matching pending responses do not eliminate races.

After any separately authorized submission, run the same tool to a new file with `--verify-receipt <tx-hash> <deposit-log-index>`. It checks both finalized transactions, the exact sender, target, nonce, value and fee envelope, the EntryPoint deposit event, and the execution, L1 data and operator fee totals. Its output is observation only: it neither posts treasury balances nor authorizes paymaster enablement. Production approval, funding, provider admission and treasury accounting remain separate.

### Unsigned timelock handoff

Use the same private release bundle and pinned trust digest for both stages. From `services/control-foundation`, append `--schedule` to `node scripts/prepare-base-activation.ts <private-release-bundle> <trusted-registry-sha256> <new-schedule-draft.json>` to draft only the exact zero-value, no-predecessor governance schedule. It requires two-source agreement that the deterministic operation ID is unset and that the minimum delay fits before approval expiry. The approval deadline must also allow schedule confirmation and finality; merely fitting the nominal delay is not enough to complete a launch.

Retain the exact reviewed operation ID. After separately authorized scheduling and finality, run the same script to a new private file with `--execute <reviewed-operation-id>`. It revalidates every approval, runtime identity, inactive controller, oracle and gas state at a new common finalized block. An execution draft is produced only for that exact operation in the timelock's Ready state and before the signed expiry. A changed approval set or contract address selects a different operation; it cannot reuse the reviewed ID. A draft never grants signing or broadcast authority. The authorized governance operator must separately confirm and submit any transaction, then verify its exact finalized receipt and ledger outcome. This script does not sign, send, cancel or attest activation.

After any authorized execution, retain a reviewed activation archive with the deployment, signed contract-set digest, activation transaction and log index, approval-set digest, reviewed operation ID, timelock execution log index, and the original authorization expiry. Pin the archive's SHA-256 separately from the archive before using `scripts/observe-base-settlement.ts`. The observer requires the exact controller and timelock events in the same successful finalized transaction, the zero-value activation payload with the approved expiry, and the exact operation finalized as done. It does not create an audit journal or prove hosted financial readiness by itself.

## Current facts and missing work

The informational website and whitepaper are live. The hosted database has completed the verified atomic 003–019 upgrade and public read-only metadata deployment; financial execution remains disabled. Company-operated signing coordination and AWS protocol/SDK adapters are locally tested, but a qualification KMS key and private fixed-challenge Lambda have been provisioned and verified, then disabled/paused; the actual ledger-backed monetary signer workload remains unprovisioned. No production vault address, reserve balance, funding amount or custody arrangement is fabricated. US-origin/global-where-USDC-available is the market intent, not blanket ORIO eligibility.
