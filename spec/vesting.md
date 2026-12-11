# AdaVest - Linear Vesting

AdaVest locks a bundle of assets (ADA and native tokens) for one beneficiary
and releases it linearly between a start time and an end time. The beneficiary
may claim whatever has vested at any moment; the rest stays locked under the
same terms. After a recovery time (always strictly after the end time), the
locker may recover whatever the beneficiary left unclaimed.

This is the ContractsLibrary linear vesting contract
(`contracts-library-aiken` v0.2.0 on-chain, `@contracts-library/meshjs` v0.2.0
off-chain), used at level Use: our validator is a thin wrapper over the
library predicates, and our off-chain code uses the library transaction
builders. The library is preview status and unaudited; the spec below is the
project's own statement of what the deployed code does.

## Actors

- **Locker** (grantor): creates the vesting UTxO. After `recovery_time` the
  locker may recover the remaining bundle (`Cancel`). The locker has no power
  over vested funds and cannot recover anything before `recovery_time`.
- **Beneficiary**: the only party who can `Claim`, from `start_time` onward.
  Both actors are pluggable `Credential`s (a key authorizes by signing; a
  script authorizes by being invoked via a withdrawal). AdaVest uses key
  credentials for both.

## Assets

One vesting instance holds an arbitrary bundle: ADA plus any native tokens,
each vesting on the same linear schedule. The demo locks ADA only; multi-asset
bundles follow the same rules per asset.

## Validator

- File: `on-chain/validators/adavest_vesting.ak`, validator `adavest_vesting`.
- Parameters: none on the validator itself. Instance parameters live in the
  datum (see below), exactly like the reference validator
  `linear_vesting` in contracts-library v0.2.0. The compiled code is
  byte-identical to the library pinned vesting script.
- Redeemers: `Claim` (constr 0), `Cancel` (constr 1). Neither carries fields.

## Datum

`VestingDatum`, carried inline (CIP-32; datum hashes are rejected) and
immutable: every continuing output must reproduce it byte-for-byte at the same
full address (same payment and stake credential).

| Field | Type | Meaning |
|---|---|---|
| `beneficiary` | `Credential` | Who may `Claim` starting at `start_time`. |
| `locker` | `Credential` | Who may `Cancel` after `recovery_time`. |
| `vesting` | list of `(policy_id, asset_name, total_quantity)` | The original locked bundle. Strictly ascending by `(policy_id, asset_name)`, every `total_quantity >= 0`. |
| `start_time` | POSIX time, milliseconds | When vesting begins. |
| `end_time` | POSIX time, milliseconds | When vesting completes. |
| `recovery_time` | POSIX time, milliseconds | When the locker may recover the remainder. Must be `> end_time`. |

## Rules enforced on-chain

- **Vesting math**: for a total `T`, vested is 0 if `now <= start_time`, `T`
  if `now >= end_time`, else `floor(T * (now - start_time) / (end_time -
  start_time))`. `now` is the lower bound of the transaction validity range.
- **Claim**: only the beneficiary; before `end_time` each spent instance
  needs a continuing output at the same full address with the same datum
  holding at least `total - vested` of every asset (one continuation per
  spent instance, so instances cannot be merged); at/after `end_time` the
  whole bundle may be taken with no continuation.
- **Cancel**: only the locker, and only with the validity range strictly
  after `recovery_time` (a lower bound exactly at `recovery_time` is
  rejected); the datum must satisfy `start_time < end_time < recovery_time`.
- **Datum sanity on Claim**: `start_time < end_time`, bundle strictly
  ascending with non-negative totals; otherwise the claim fails closed.
  A malformed bundle can still be recovered by `Cancel` when the schedule
  itself is valid; a malformed schedule can be neither claimed nor cancelled.
- **Clean continuations**: a continuation holds only ADA and assets listed in
  `vesting`, and carries no reference script.

## Transactions

- **Lock** (off-chain only, no script runs): one output at the vesting script
  address with the inline datum and a value covering every listed total.
  Builder rules: `start_time < end_time < recovery_time`; value covers each
  total; no unprotected surplus above the totals (except the min-UTxO ADA
  floor) unless explicitly opted into.
- **Claim** (beneficiary): spends the vesting UTxO with redeemer `Claim`,
  validity lower bound `now`; partial claims return the remainder to the
  script; the claimed part goes to the beneficiary (change address).
- **Cancel** (locker): spends the vesting UTxO with redeemer `Cancel`,
  validity lower bound strictly after `recovery_time`; no continuation; the
  remainder goes to the locker.

## Invariants the protocol keeps

- I1: only the beneficiary can claim; I5: only the locker can cancel, and
  only after `recovery_time`.
- I2: no over-release, across single and batched claims, because each
  continuation independently holds the full remainder and the instance count
  is preserved.
- I3: schedule and delegation cannot change mid-flight (datum and full
  address reproduced exactly).
- I4: at/after `end_time` the bundle is fully free.
- I7: a well-formed lock has `start_time < end_time < recovery_time`, a
  well-formed bundle, and a value covering each total (off-chain
  responsibility, enforced by `makeVestingDatum` and the library builders).

## Demo schedules

The CLI (`off-chain/src/cli.ts lock`) defaults to a short demo schedule so a
claim can be watched right away: start now, end now + 10 minutes, recovery
now + 20 minutes. A realistic schedule (for example 30 days vesting, 60 days
recovery) uses the same code with larger offsets. The devnet integration test
(`off-chain/src/contract.integration.test.ts`) covers three instances in one
run: a fully vested lock (full claim), a lock vesting in progress (partial
claim with continuation), and a lock past recovery (cancel).
