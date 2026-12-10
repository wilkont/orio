# Paymaster candidate and production qualification

## Base-only source candidate

`ORIOBaseTreasuryPaymaster`, `ORIOBaseRecoverableGasAccount`, and its deterministic factory compile separately for chain ID 8453. The original named Sepolia/local constructors still reject mainnet; use the recorded deployment revision to reproduce their existing bytecode. The Base paymaster verifies the upstream v0.8 EntryPoint address and a reviewed runtime Keccak-256 at construction and starts paused with no signer or deposit. The BASE factory verifies that EntryPoint hash, the supplied paymaster's exact runtime hash, and the paymaster's immutable EntryPoint binding. Each deterministic wallet binds the guardian set, threshold, delay and both reviewed gas dependencies. A hash supplied by an installer is not proof of approval; the verified release must pin those values. [Upstream EntryPoint v0.8 release](https://github.com/eth-infinitism/account-abstraction/releases/tag/v0.8.0)

`node scripts/build-base-gas.mjs <new-output.json>` writes the exact three ABI/bytecode templates and digests. It does not configure a bundler, sign, deploy, or fund anything. A disconnected chain-8453 test used the locked reference EntryPoint at its canonical address with an already-created wallet, recorded an actual operation debit and rejected replay. Its funding, signs and guardians were synthetic. It does not qualify counterfactual submission with a live bundler, ERC-7562 validation, EntryPoint stake, Base L1 fees, paid recovery relays, refunds or the signing/collection services. The separate historical testnet readme below describes the existing qualification build.

### Base unsigned wallet and gas quote

Server-side code can obtain the approved runtime/binding witness from `verifyActivatedBaseDeployment` without waiting for a customer settlement receipt. The caller supplies an authenticated wallet, never a customer-provided release witness or gas estimate. The SDK's `prepareBaseWalletAction` encodes the exact executeBatch calldata. An atomic purchase's token approval and purchase are two calls in one UserOperation. The digest binds the chain, release contract set and activation, sender, EntryPoint, factory, paymaster, and both the phase and exact batch. Each redemption phase is quoted independently; this is not a claim that admission pays for settlement and claim.

`quoteBaseWalletAction` rejects a stale finalized launch witness or an estimate that does not cover that exact batch. It reports a bounded prepaid network charge, binding the Base fee evidence digest into the quote. It does not support collecting from direct balances or proceeds. `prepareReservedBaseWalletPermit` then rebuilds the quote and requires the matching committed reservation from `GasControls.signingReservation`. It pins the paymaster, EntryPoint and quoted pre-verification/fee fields and takes only an existing wallet. It produces typed signing material only. Customer consent, admitted vendor estimation and submission, account onboarding, protected signer/relayer deployment, refund handling and activation remain separate. This was not wired into a live consumer application.

### Mainnet pricing evidence

`observe-base-network-fees.ts <unsigned-bundle-bytes> <outer-gas-limit> <new-observation.json>` reads the Base GasPriceOracle at a shared canonical **unfinalized pricing** block using two independent providers. The two readers compare L2 base fee, the practical L1-size upper estimate and the operator fee, recheck the block after each read, and reject a pricing checkpoint older than 60 seconds. Do not use this checkpoint as finality evidence or treat the L1 estimate as a guarantee. Use the same trusted HTTPS settings as the runtime verifier. [Base network fees](https://docs.base.org/specifications/transactions/network-fees) · [GasPriceOracle implementation](https://github.com/ethereum-optimism/optimism/blob/develop/packages/contracts-bedrock/src/L2/GasPriceOracle.sol) · [ERC-4337 estimation](https://eips.ethereum.org/EIPS/eip-4337#estimating-preverificationgas)

An admitted bundler/relayer must attest the serialized unsigned outer bundle size, outer gas limit and exact fee coverage. This candidate accepts only a dedicated single-UserOperation bundle. In `SEPARATE` mode, the evidence must establish that the EntryPoint debit excludes these other costs; the independently buffered upper estimates are added once. In `ENTRYPOINT_INCLUSIVE` mode, the attested embedded amounts must cover both estimates inside pre-verification gas, and separate caps are zero. Neither mode grants a charge. Expires-at cannot outlive the pricing observation. The live provider must still prove custom-contract admission, enforce the dedicated bundle, reconcile the actual on-chain cost and return the surplus without double charging. No live quote or user-funded operation is implied.

November 13, 2026. Status: local qualification candidate, not production-qualified. External independent review is advisory under owner-approved ADR 0002; it is no longer a release prerequisite. No public testnet/mainnet deployment, paid provider, treasury funding or external transaction was performed. The final economics are founder-approved under ADR 0003; actual monetary execution integration remains unfinished. The candidate account, factory and paymaster constructors accept only chain IDs 84532 and 31337 and reject Base mainnet 8453.

## What now runs

The pinned ERC-4337 reference EntryPoint 0.8.0 executes actual signed UserOperations in an isolated EthereumJS VM. ORIOGasAccount is non-upgradeable, owned by an immutable fixture user key, supports ERC-1271 consent, restricts execution to its EntryPoint and refuses user ETH prefunding. It requires the approved paymaster in every UserOperation. The CREATE2 factory can create the account inside the funded operation.

ORIOTreasuryPaymaster uses company ETH deposited at EntryPoint. It starts paused, is owned by the governance timelock and advances its configuration revision on every signer/pause change. Each EIP-712 gas permit requires both the sending account's consent and the reservation operator's attestation. It binds EntryPoint, chain/paymaster domain, sender, nonce, init code, call data, account/fee limits, paymaster header, journal-derived reservation ID, quote digest, payment denomination, maximum payment/network limits and validity window. EntryPoint's required prefund may not exceed the signed network cap. A consumed reservation cannot be replayed, and old revision permits cannot survive pause/resume.

Post-operation handling emits only an observation of cost so far. It neither collects tokens nor finalizes a bill. Final EntryPoint UserOperationEvent includes post-operation cost and must be distinguished from that earlier observation. Failed business calls still expend ETH; local ledger policy routes their customer charge to review.

The SDK builds signing material without accessing production keys. It requires the quote owner to equal the canonical sending smart-account address; opaque customer IDs need an authenticated identity adapter before quote creation. It checks exact call digest, aggregate account/paymaster/bundle gas coverage, fee caps, committed journal hashes and uint sizes. Tests verify that its digest equals the deployed candidate contract's digest.

## Durable signing and execution sequence

1. Authenticate the customer, wallet ownership, complete quote and maximum consent. Establish independently verified prepaid gas funds and separate company ETH funding.
2. Commit the gas reservation and obtain its journal sequence/request/event hashes.
3. Construct the quote/operation-specific reservation ID and unsigned permit material.
4. Commit `prepare` with `eip155:<chain>:reservation:<id>` BEFORE requesting a treasury signature. This prevents cancellation after a signer might issue an executable permit. A crash here requires reconciliation, not release of funds.
5. Obtain independent user and operator gas consent, then the account's signature on the full EntryPoint UserOperation hash. Production signing must use qualified external signing systems.
6. Commit `bindExecution` with the final `eip155:<chain>:userop:<hash>` and signed-payload digest before broadcast. Migration 009 makes this binding append-only. One shared execution-reference claim registry covers both legacy direct preparations and new final bindings, preventing the same execution being charged through two paths. It backfills prior preparations while holding the source table lock. A different signed reference cannot replace an uncertain attempt automatically.
7. Broadcast/query the same operation. Independently authenticate finality and complete fee attribution. Record the final expense and reconcile the authorized charge and unused credit.

The bridge test follows this entire local sequence using real PostgreSQL and the reference EntryPoint. It confirms customer gas funds, company ETH, zero wallet ETH, exact deposit/ledger matching and one refund. Its fee evidence is an offline VM observation, not authenticated Base finality. VM tests have no L1 data-publication cost, exchange market or actual customer custody.

## Evidence inventory and release status

Run `npm run qualification:report` in contracts. It compiles the current sources and writes PAYMASTER_CANDIDATE_MANIFEST.json with source/dependency-lock digests, compiler/artifact digests, runtime-template sizes and a prospective release identity. Artifact templates contain immutable placeholders; they are not deployed runtime-code hashes. Addresses and deployed-runtime hashes remain null.

The report evaluates the v2 accountable release-signature checker using current empty approval/trust registries. All five acceptance categories remain missing; the same authorized owner/key may sign each category. The overall result is BLOCKED and financialExecutionEnabled=false because technical/operational work and acceptance evidence remain missing, not because an external reviewer is required. Creating an inventory is not approval and never grants execution. Source changes require regeneration; no source digest authorizes a deployment.

## Required production acceptance

| Area | Evidence required before production |
| --- | --- |
| Monetary execution | Founder-approved rules consistently implemented in actual controller/contracts/ledger, durable epochs and finalized settlement; arithmetic approval alone is insufficient |
| Security | Documented testing of exact production account/paymaster/controller/signing code; adversarial/recovery qualification and accountable acceptance; external audit advisory |
| Network/EntryPoint | Exact Base-supported EntryPoint address/version/runtime, bundler ERC-7562 validation trace, staking/deposit requirements, simulation and fee-oracle qualification |
| Cost attribution | Actual Base execution/L1/additional costs, attributable UserOperation overhead and surplus/shortfall treatment without charging the entire bundle per user or double-counting L1 |
| Identity and keys | Verified user-account mapping, consumer signing/passkeys and recovery, isolated treasury signer/HSM or qualified equivalent, rotation/revocation and compromise drills |
| Collection and refunds | Authenticated prepaid funding, non-prepaid collection if offered, authorized denomination conversion, credits/refunds and failed/uncertain execution recovery |
| Treasury operations | Segregated custody, reserve exclusions, bounded replenishment, spend/abuse controls, low-balance alerts, RPC/bundler failover and incident coverage |
| Hosted deployment | Approved IAM/workloads/networking/secrets/ingress, reviewed change set, actual constructor/roles/code, rollback, logs and backup restoration |
| Dual ledger | Independent finalized receipts/custody, immutable checkpoints, discrepancy queue, journal/outbox delivery and reconciliation of unbooked over-cap expenses |
| Accountable release | Legal, security, custody, financial and operations evidence signed for the exact release/deployment/contract set by authorized accountable roles; one owner may cover all roles |

A tested, approved mainnet-compatible candidate is required once the remaining controls are implemented. This testnet-only implementation is not a live-money authorization. No statement here claims bundler validation-rule compliance, a live sponsor service, customer recovery or an independent audit. External review is optional; implementation, testing, economic decisions and accountable release acceptance remain necessary.

## Reproduction

Use Node 24 or later. Run npm ci in both contracts and services/control-foundation. In contracts run npm run build, npm test, npm run qualification:report and npm audit. In the control service run npm run typecheck and npm run test:local; the latter now also invokes contracts/integration/gas-ledger.test.mjs against its disposable PostgreSQL container. Tests use only published synthetic fixture keys; never fund or reuse them on a public network.

Latest checks: 15 contract/SDK tests and 172 integrated backend/PostgreSQL/VM tests pass, with zero skips/failures. The two suites overlap in exercised components and are not a count of independent end-to-end production scenarios. Contract npm audit reports zero known advisories. Internal source review is not independent security qualification.

Primary references: [ERC-4337](https://eips.ethereum.org/EIPS/eip-4337), [reference implementation](https://github.com/eth-infinitism/account-abstraction), [Base fees](https://docs.base.org/specifications/transactions/network-fees). The exact implementation used by tests is the locked npm package 0.8.0, not the moving upstream develop branch.

Finality continuation: the bridge now verifies reference EntryPoint event bytes through the shared finalized-receipt verifier before recording its local debit. The configured readers/anchors remain synthetic in that test. See FINALIZED_USER_OPERATION_EVIDENCE.md for live adapter boundaries. External review is advisory under owner-accountable-v2.

Prepayment custody continuation: migrations 010/011 and GasFunding/GasRefunds add verified deposit accounting, reserved withdrawals, exact payout association and coupled cancellation. See GAS_PREPAYMENT_CUSTODY.md. These are local custody-control components, not live token dispatch or completed initial funding abstraction.

The candidate hosted wallet gas closure runs only in the private ledger with the paused database owner over TLS. Its separate staging and posting roles start with login disabled. A trusted staging workload must verify the approved dedicated bundler policy, the retained wallet proof, and two independent finalized Base observations before submitting an exact command. The database binds that command to the original prepaid quote, recorded attempt, and installed provider pair. A shared unique native-receipt claim prevents the company and wallet routes from reusing the same receipt. The wallet path currently supports successful one-operation bundles where the prepaid quote attributes network fees to the actual EntryPoint debit. It reuses the existing atomic charge and refund posting. Wallet reverts and other fee attribution models require separate qualification.

The staging adapter uses a dedicated dispatch lookup role with no permission to consume an attempt. It checks the deployed EntryPoint and paymaster runtime at the receipt's finalized block against the signed manifest on both providers. It then matches the observed command against a short-lived Ed25519 approval pinned to the database resource and immutable staging workload version. The staged command retains the canonical block, event, and release approval-set reference for audit.

The isolated PostgreSQL 17 TLS fixture exercises role separation, mismatched attempt and archive evidence, expired commands, fee limits, duplicate native receipts across routes, idempotent posting, and the resulting charge, refund, and treasury balances. The staging adapter is exercised with synthetic finalized provider responses and a signed fixture approval. The private workload and credential configuration, protected approval issuance, hosted installation, and live provider qualification remain pending.

The candidate private issuer derives the wallet closure approval from a fresh verification of the retained dispatch and both finalized provider observations. It issues a five-minute approval scoped to the staging function version, database, and exact evidence. The transport must use an independently pinned Ed25519 KMS key and verify the raw signature locally. Issuance defaults to disabled. The approval key is scoped to ledger admission and distinct from the release owner and blockchain transaction keys. The issuer and staging adapters were exercised with a simulated KMS transport. AWS key provisioning and the private issuer deployment require separate authorization.

An unposted receipt survives an expired approval. A fresh signed approval can renew only the same immutable receipt and fee evidence. Old approvals can read an exact committed result after expiry while new posting requires a current approval. The worker and stager have no direct access to the shared posting function or approval table.

The private issuer and stager have distinct Lambda handler factories. Each defaults to paused and requires its own exact published invocation ARN. Both take a bounded archive reference and finalized block range. The stager also takes the signed approval and confirms the database commit before returning success. The AWS issuer uses the workload identity with the fixed regional KMS endpoint. The stager factory has no signing transport. Packaging and private workload provisioning still require pinned release inputs, provider connections, database roles, and approved AWS access.

Monetary approval continuation: founder economics are approved under ADR 0003. The arithmetic engine and Python cross-checks implement them; actual monetary contract/controller/ledger execution remains an implementation requirement. The candidate report now records the approval and identifies monetary execution, not unapproved economics, as unfinished.
