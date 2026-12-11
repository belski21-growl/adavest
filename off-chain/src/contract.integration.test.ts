import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { deserializeAddress, MeshWallet, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  hasBundledBlueprint,
  makeVestingDatum,
  VestingContract,
} from "./contract.js";
import { resolveNetwork } from "./node.js";

// End-to-end integration test: a full lock -> claim -> cancel round-trip
// against a real local devnet (Yaci DevKit). It is gated so it runs ONLY when
// a devnet is available and the on-chain blueprint has been built:
//
//   * INDEXER_URL - written to ../.env by `just -f test/Justfile dev`, or
//     exported by the testing component's ephemeral `just test`.
//   * a bundled blueprint - produced by the on-chain `just build`.
//
// Otherwise it skips, so `just test` stays green with no devnet. This file ends
// in `.test.ts`, so it is excluded from the library build (tsconfig) and never
// reaches the importable package - only the unit-tested `contract.ts` does.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

// When set (by the end-to-end CI smoke test), a skip is a failure - but only
// once a devnet is actually live (INDEXER_URL set). The top-level `just test`
// also runs this suite standalone with no devnet (blank INDEXER_URL) before the
// devnet phase; that skip is expected and must stay green. So strict mode fails
// only when the devnet is up yet the round-trip still can't run (e.g. the
// on-chain blueprint wasn't bundled) - a real, actionable breakage.
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("AdaVest vesting round-trip on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error(
        "Devnet is live but no bundled blueprint - build the on-chain component first.",
      );
    });
  });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Poll `fn` until `ok(result)` or we run out of tries. */
async function poll<T>(
  fn: () => Promise<T>,
  ok: (v: T) => boolean,
  tries = 60,
  ms = 1000,
): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(ms);
  }
  throw new Error("timed out waiting for the devnet to reach the expected state");
}

/**
 * Wait until a submitted tx is on-chain (its outputs are queryable). The
 * indexer returns 404 for a not-yet-included tx, so tolerate errors and retry.
 */
async function confirmed(
  provider: YaciProvider,
  txHash: string,
  tries = 60,
  ms = 1000,
): Promise<void> {
  for (let i = 0; i < tries; i++) {
    try {
      const utxos = await provider.fetchUTxOs(txHash);
      if (utxos.length > 0) return;
    } catch {
      // not indexed yet - keep waiting
    }
    await wait(ms);
  }
  throw new Error(`tx ${txHash} was not confirmed on the devnet in time`);
}

async function brewFundedWallet(provider: YaciProvider): Promise<{
  wallet: MeshWallet;
  words: string[];
  address: string;
}> {
  // A fresh throwaway wallet - no seed phrase needed, the devnet faucet funds
  // it. (brew() returns the mnemonic words; tolerate string or string[].)
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();

  // Fund from the faucet: a small UTxO usable as collateral + a large one to
  // spend. NOTE: Yaci's topup amount is in ADA, not lovelace. Wait until both
  // UTxOs are indexed before building a transaction.
  await provider.addressTopup(address, "10"); // 10 ADA (collateral)
  await provider.addressTopup(address, "10000"); // 10,000 ADA (funds)
  await poll(
    () => provider.fetchAddressUTxOs(address),
    (utxos) => utxos.length >= 2,
  );
  return { wallet, words, address };
}

(canRun ? describe : describe.skip)("AdaVest vesting round-trip on a Yaci devnet", () => {
  it("locks, partially claims, fully claims, and cancels", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);

    const locker = await brewFundedWallet(provider);
    const beneficiary = await brewFundedWallet(provider);
    // Key hashes from the wallets' payment credentials, via their addresses.
    const lockerPkh = deserializeAddress(locker.address).pubKeyHash;
    const beneficiaryPkh = deserializeAddress(beneficiary.address).pubKeyHash;
    expect(lockerPkh, "locker wallet must have a key hash").toBeTruthy();
    expect(beneficiaryPkh, "beneficiary wallet must have a key hash").toBeTruthy();

    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: locker.words,
      },
      provider,
    );
    const lockerContract = new VestingContract({
      provider,
      network,
      networkId: 0,
      wallet: locker.wallet,
    });
    const beneficiaryContract = new VestingContract({
      provider,
      network,
      networkId: 0,
      wallet: beneficiary.wallet,
    });
    const scriptAddress = lockerContract.vestingAddress();
    expect(scriptAddress.startsWith("addr_test")).toBe(true);

    const now0 = Date.now();
    const ada = (n: number) => BigInt(n) * 1_000_000n;

    // Lock A: fully vested already (start/end in the past) - full claim next.
    const datumA = makeVestingDatum({
      beneficiaryHash: beneficiaryPkh!,
      lockerHash: lockerPkh!,
      vesting: [{ policyId: "", assetName: "", total: ada(5) }],
      startTime: now0 - 600_000,
      endTime: now0 - 300_000,
      recoveryTime: now0 + 600_000,
    });
    const lockA = await lockerContract.lock(datumA);
    await lockA.sign();
    await lockA.submit();
    await confirmed(provider, lockA.txHash);
    const utxoA = await lockerContract.getVestingUtxo(lockA.txHash);
    expect(utxoA, "lock A should produce a vesting UTxO").toBeDefined();

    // Lock B: vesting in progress - partial claim next, continuation expected.
    const datumB = makeVestingDatum({
      beneficiaryHash: beneficiaryPkh!,
      lockerHash: lockerPkh!,
      vesting: [{ policyId: "", assetName: "", total: ada(10) }],
      startTime: now0 - 60_000,
      endTime: now0 + 600_000,
      recoveryTime: now0 + 900_000,
    });
    const lockB = await lockerContract.lock(datumB);
    await lockB.sign();
    await lockB.submit();
    await confirmed(provider, lockB.txHash);
    const utxoB = await lockerContract.getVestingUtxo(lockB.txHash);
    expect(utxoB, "lock B should produce a vesting UTxO").toBeDefined();

    // Lock C: recovery time already passed - cancel next.
    const datumC = makeVestingDatum({
      beneficiaryHash: beneficiaryPkh!,
      lockerHash: lockerPkh!,
      vesting: [{ policyId: "", assetName: "", total: ada(5) }],
      startTime: now0 - 600_000,
      endTime: now0 - 300_000,
      recoveryTime: now0 - 60_000,
    });
    const lockC = await lockerContract.lock(datumC);
    await lockC.sign();
    await lockC.submit();
    await confirmed(provider, lockC.txHash);
    const utxoC = await lockerContract.getVestingUtxo(lockC.txHash);
    expect(utxoC, "lock C should produce a vesting UTxO").toBeDefined();

    // Full claim of A by the beneficiary: everything vested, no continuation.
    const claimA = await beneficiaryContract.claim(utxoA!, datumA);
    await claimA.sign();
    await claimA.submit();
    await confirmed(provider, claimA.txHash);
    expect(claimA.txHash).toMatch(/^[0-9a-f]{64}$/);

    // Partial claim of B by the beneficiary: a continuation must stay locked
    // at the script address under the same datum, holding a positive
    // remainder below the locked total.
    const claimB = await beneficiaryContract.claim(utxoB!, datumB);
    await claimB.sign();
    await claimB.submit();
    await confirmed(provider, claimB.txHash);
    expect(claimB.txHash).toMatch(/^[0-9a-f]{64}$/);
    const claimBOutputs = await provider.fetchUTxOs(claimB.txHash);
    const continuation = claimBOutputs.find(
      (u) => u.output.address === scriptAddress && u.output.plutusData !== undefined,
    );
    expect(continuation, "partial claim must leave a continuation UTxO").toBeDefined();
    const continuedLovelace = BigInt(
      continuation!.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0",
    );
    expect(continuedLovelace > 0n).toBe(true);
    expect(continuedLovelace < ada(10)).toBe(true);

    // Cancel of C by the locker: recovery time passed, remainder recovered.
    const cancelC = await lockerContract.cancel(utxoC!, datumC);
    await cancelC.sign();
    await cancelC.submit();
    await confirmed(provider, cancelC.txHash);
    expect(cancelC.txHash).toMatch(/^[0-9a-f]{64}$/);
  }, 180_000);
});
