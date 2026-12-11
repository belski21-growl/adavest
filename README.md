# AdaVest

Lock team and advisor tokens on Cardano, release them linearly, claimable
on-chain - no one can run with the funds early.

AdaVest is a linear vesting dApp built for the Cardano DevX Hackathon by
Belski Labs. It uses the ContractsLibrary linear vesting contract
(`contracts-library-aiken` v0.2.0, `@contracts-library/meshjs` v0.2.0): one
bundle of assets (ADA and native tokens) is locked for one beneficiary and
released linearly between a start time and an end time. The beneficiary claims
whatever has vested; after a recovery time the locker recovers what is left.

Live frontend (preprod): https://belski21-growl.github.io/adavest/

Pitch deck: [docs/adavest-pitch.pdf](docs/adavest-pitch.pdf)

## Architecture

```text
adavest/
├── Justfile                    # Task orchestration
├── on-chain/                   # Aiken (vesting validator + tests)
├── off-chain/                  # MeshJS (TypeScript: Lock / Claim / Cancel)
├── frontend/                   # Vite + React (Ogmios + CIP-30 wallet)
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

Frontend: `cd frontend && npm install && npm run dev` (see Frontend below).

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

The deployment below and the frontend target **preprod**. The frontend
defaults to preprod and needs no `.env` file. The CLI components read the
active network from `CARDANO_NETWORK` in [`.env`](.env) (scaffold default
`preview`); set it to `preprod` to talk to the deployment below. Preprod and
preview use Koios (public, no API key needed). Blockfrost is only used if
`BLOCKFROST_PROJECT_ID` is set in `.env`.

## Deployment (preprod)

Deployed and verified live on the Cardano preprod testnet on 11 Dec 2026.

- Network: preprod (testnet, no real funds)
- Validator: Plutus V3, compiled code 3772 hex characters
- Script address: `addr_test1wq3dukum8kmu960hemu584wg5mnxwxf3zsege9nkya4ghvg0mmkaq`
- Policy ID: `22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1`
- Explorer: https://preprod.cardanoscan.io/address/addr_test1wq3dukum8kmu960hemu584wg5mnxwxf3zsege9nkya4ghvg0mmkaq
- Demo: `off-chain/scripts/preprod-demo.sh full` (lock, claim, lock, cancel; about 35 minutes)

### Live demo transactions

First demo (10 minute schedule, 2 tADA locks):

- Lock 1: `3b6543d3c78d4ef06cb83c94d473dfe7cedeee70f97ab90ce4fbd996ed2d145a` (block 5515475)
- Claim 1: `b615d7a10c739c43b059d17415fe795eb89777dba33131c1e775312d6e3f7f06` (block 5515544)
- Lock 2: `120ad1b690eb0b8278fe9a06b66cde02af84b077829c943180000583293cf255` (block 5515491)
- Cancel 2: `aa7b5098653164e28da4e91e6552da0ac9b8f29a7e1877cafef1d2c424e4af37` (block 5515555)

Second demo (short 2 and 4 minute schedules, same flow through the CLI):

- Lock 1: `2687741017f76cb8f3321c21ec9cd96a66c9ecb4f1b1274acde8d505aa868eb2` (block 5515576)
- Claim 1: `c7ed9c10b52709d922088670b5556b5371258b4a92ed3533457327eb632b9f48` (block 5515590)
- Lock 2: `507554fcec75093316cc8e97185e5238e3ec8bdc29edec1949361da21ca7fce8` (block 5515590)
- Cancel 2: `8c8c0c27a882d07ac29f2cc650c921d7a8f65429f5635d5849dc9a233cdc7710` (block 5515608)

Verify any of them at https://preprod.cardanoscan.io/transaction/<hash>.

## Frontend

The `frontend/` directory is a Vite + React + TypeScript app that talks to
preprod and connects a CIP-30 wallet (Eternl or Lace). It reuses the
off-chain library (`adavest-off-chain`) for the contract builders and the
vesting math, so the lock, claim, and cancel transactions it builds are the
same ones the CLI builds.

Provider note: the public Koios REST API sends no CORS header on its
responses, so browsers cannot read it directly (the same calls work from
Node, which is how the CLI and the smoke test use Koios). The frontend
therefore reads protocol parameters and cost models from Ogmios JSON-RPC on
the Koios host (CORS-enabled, no API key), submits through the connected
wallet, and tracks the locks created in that browser so they can be claimed
or cancelled from the page. Set `VITE_BLOCKFROST_PROJECT_ID` in
`frontend/.env` to list every lock at the script address through Blockfrost
instead.

Run it with one command (no `.env` file needed; it defaults to the verified
preprod deployment):

```bash
cd frontend && npm install && npm run dev
```

Then open http://localhost:5173/adavest/ in a browser with a CIP-30 wallet
on preprod. Copy `frontend/.env.example` to `frontend/.env` to override the
network, script address, or policy ID.

What it does:

- Connect wallet (CIP-30), with a network check (preprod only).
- Lock form: amount in tADA, beneficiary address, vesting start, vesting
  end, recovery time. Locking submits right away and needs no wait.
- Active locks: the locks tracked in this browser (or every live lock at
  the script address when a Blockfrost project ID is configured), with the
  inline datum parsed, the vesting schedule, and the amount claimable now
  (vested minus already claimed).
- Claim and Cancel buttons, enabled only for the right wallet at the right
  time (claim after start for the beneficiary, cancel after recovery time
  for the locker). After signing, a claim or cancel waits 90 seconds before
  submitting the same transaction (preprod validity lag; see
  `off-chain/src/cli.ts`), with a visible countdown.

Live deployment: https://belski21-growl.github.io/adavest/ (GitHub Pages;
the built frontend is published to the `gh-pages` branch).

## Verification status

Verified live on preprod (11 Dec 2026):

- Validator deployed; the script address and policy ID above were
  cross-checked with cardano-cli, Mesh, and a bech32 decode of the script
  address.
- Lock, Claim, and Cancel executed on preprod through the CLI, twice
  (the 8 transactions listed above; all four lock UTxOs are spent).
- Frontend deployed on GitHub Pages. Its protocol-parameter and cost-model
  reads go through Ogmios and match the Koios epoch parameters; the Koios
  REST read path itself is blocked in browsers by the missing CORS header
  (see Provider note above), which the first browser click-through found.
- `just build` and `just test` green, including the devnet end-to-end
  round-trip (lock, partial claim, full claim, cancel).
- Full browser click-through with a CIP-30 wallet (Lace on preprod,
  11 Dec 2026): Lock, partial Claim, and Cancel all signed in the browser
  and confirmed on preprod.
  - Lock: `bb8a61d4ad8fec9b6509d36127c238d9038df39ba14a045ddcb17dd05f76f67e`
  - Claim (partial): `d7b4cfa0b9afd288c01abbb296ba2f0a01230cd446450c50b00bc7611e1dd030`
  - Cancel: `fb3d720d311234b031b18d9ffe7076e28f48525299bf8302cf448c51ed6111e5`

Not yet exercised live:

- Listing every lock at the script address through Blockfrost. The deployed
  frontend has no Blockfrost project ID configured, so it lists the locks
  tracked in that browser (see Provider note above); the Blockfrost listing
  path is implemented but has not been run with a live key.

## Team

Belski Labs: Belski Raizo (solo). Built during the Cardano DevX Hackathon
(10 to 13 Dec 2026) on ContractsLibrary v0.2.0.
