# AdaVest

Lock team and advisor tokens on Cardano, release them linearly, claimable
on-chain - no one can run with the funds early.

AdaVest is a linear vesting dApp built for the Cardano DevX Hackathon by
Belski Labs. It uses the ContractsLibrary linear vesting contract
(`contracts-library-aiken` v0.2.0, `@contracts-library/meshjs` v0.2.0): one
bundle of assets (ADA and native tokens) is locked for one beneficiary and
released linearly between a start time and an end time. The beneficiary claims
whatever has vested; after a recovery time the locker recovers what is left.

## Architecture

```text
adavest/
├── Justfile                    # Task orchestration
├── on-chain/                   # Aiken (vesting validator + tests)
├── off-chain/                  # MeshJS (TypeScript: Lock / Claim / Cancel)
├── devnet/                     # Yaci DevKit (local devnet + integration test)
├── blueprint/                  # CIP-57 Plutus blueprint (plutus.json)
├── spec/                       # Protocol specification (plain Markdown)
└── README.md
```

## Quick Start

```bash
just build    # Build all components (on-chain first, so the blueprint exists)
just test     # Build the blueprint, then run every component's tests in order
just clean    # Remove build artifacts
```

## How vesting works

- **Lock**: the locker sends the bundle to the vesting script address with an
  inline datum holding the beneficiary, the locker, the asset totals, and the
  schedule (`start_time`, `end_time`, `recovery_time`, POSIX milliseconds).
- **Claim**: the beneficiary withdraws whatever has vested so far. Vested is
  0 before `start_time`, the full total at or after `end_time`, and
  `floor(total * (now - start) / (end - start))` in between. A partial claim
  returns the remainder to the script under the same datum.
- **Cancel**: after `recovery_time` (strictly), the locker recovers whatever
  the beneficiary left unclaimed.
- The datum is immutable: no claim can change the beneficiary, the locker,
  the totals, or the dates. See `spec/vesting.md` for the full spec.

## On-chain: Aiken

The `on-chain/` directory holds the vesting validator
(`validators/adavest_vesting.ak`), a thin wrapper over the ContractsLibrary
linear vesting predicates, with tests covering the five required cases: claim
before start rejected, partial claim following the formula, full claim after
end, cancel by the locker after recovery time (and rejected before it), and
datum immutability.

```bash
just build-on-chain
just test-on-chain
```

## Off-chain: MeshJS

The `off-chain/` directory holds the transaction builders and CLI for Lock,
Claim, and Cancel (`src/contract.ts`, `src/cli.ts`), built on
`@contracts-library/meshjs` v0.2.0.

```bash
just build-off-chain
just test-off-chain
npx tsx src/cli.ts lock <beneficiaryHash> <lockerHash> <lovelace>
npx tsx src/cli.ts claim <lockTxHash> <beneficiaryHash> <lockerHash> <lovelace> <startMs> <endMs> <recoveryMs>
npx tsx src/cli.ts cancel <lockTxHash> <beneficiaryHash> <lockerHash> <lovelace> <startMs> <endMs> <recoveryMs>
```

Key hashes are 56-hex-char payment key hashes. The `lock` command defaults
to a short demo schedule (end +10 min, recovery +20 min) so a claim can be
watched right away. It needs a wallet mnemonic in `off-chain/.env.local`
(see `off-chain/.env.example`); use a throwaway test wallet only.

## Devnet: Yaci DevKit

The `devnet/` directory runs a local throwaway chain via Yaci DevKit.
`just test-integration` spins it up, runs an integration smoke test plus the
off-chain vesting round-trip (lock, partial claim, full claim, cancel), and
tears it down; `just -f devnet/Justfile dev` starts a persistent devnet that
off-chain components connect to automatically (via `.env`).

```bash
just test-integration
```

## Network

The active network is controlled by a single variable - `CARDANO_NETWORK` in
[`.env`](.env) - which every component reads at runtime. This project is
generated for **preview**:

```bash
CARDANO_NETWORK=preview
```

To target a different network, edit that one line to `preview`, `preprod`, or
`mainnet` and re-run your component's `just` task. Public networks also
require a provider API key (e.g. Blockfrost) - set it alongside
`CARDANO_NETWORK` in `.env`.
