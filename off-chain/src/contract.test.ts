import { describe, expect, it } from "vitest";

import {
  cancelParts,
  claimParts,
  lockParts,
  requiredRemainder,
  vestedQuantity,
  vestingScriptAddress,
  type UTxO,
  type VestingDatum,
} from "@contracts-library/meshjs";

import {
  getBundledValidators,
  hasBundledBlueprint,
  makeVestingDatum,
  vestedSplit,
  VestingContract,
} from "./contract.js";

// The blueprint is bundled before tests run (the npm "pretest" hook calls
// scripts/bundle-blueprint.mjs), so these run only once the on-chain component
// has been built. They need no wallet or network - script parameterisation,
// datum validation, and the vesting math are pure.
const bundled = hasBundledBlueprint();

const BENEFICIARY = "11".repeat(28);
const LOCKER = "44".repeat(28);

function datum(): VestingDatum {
  return makeVestingDatum({
    beneficiaryHash: BENEFICIARY,
    lockerHash: LOCKER,
    vesting: [{ policyId: "", assetName: "", total: 100_000_000n }],
    startTime: 1000,
    endTime: 2000,
    recoveryTime: 3000,
  });
}

/** Minimal script UTxO shape, enough for the parts builders (offline). */
function fakeUtxo(): UTxO {
  return {
    input: {
      txHash: "00".repeat(32),
      outputIndex: 0,
    },
    output: {
      address: vestingScriptAddress(0),
      amount: [{ unit: "lovelace", quantity: "100000000" }],
    },
  } as UTxO;
}

describe("AdaVest vesting off-chain", () => {
  it.runIf(bundled)("bundles the adavest_vesting spend validator", () => {
    const { spend } = getBundledValidators();
    expect(spend.length).toBeGreaterThan(0);
  });

  it.runIf(bundled)(
    "our script address equals the library pinned vesting address",
    () => {
      // No validators passed - the contract uses the bundled blueprint.
      const contract = new VestingContract({
        // Pure derivation does not touch these; cast for the offline test.
        provider: undefined as never,
        wallet: undefined as never,
        network: "preview",
        networkId: 0,
      });

      // Our on-chain validator compiles to code byte-identical to the
      // library pinned vesting script, so both addresses must match.
      expect(contract.vestingAddress()).toBe(vestingScriptAddress(0));
      expect(contract.libraryVestingAddress()).toBe(vestingScriptAddress(0));
      expect(contract.vestingAddress().startsWith("addr_test")).toBe(true);
      // Script hash is a 28-byte blake2b-224 hash -> 56 hex chars, and it
      // must equal the ledger hash (cardano-cli policyid, on-chain lock):
      // the raw compiledCode hashes to the wrong preimage, so the exact
      // value is asserted, not just the format.
      expect(contract.vestingScriptHash()).toBe(
        "22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1",
      );
    },
  );

  it("vestedQuantity mirrors the on-chain formula", () => {
    expect(vestedQuantity(100n, 1000, 2000, 999)).toBe(0n);
    expect(vestedQuantity(100n, 1000, 2000, 1000)).toBe(0n);
    expect(vestedQuantity(100n, 1000, 2000, 1500)).toBe(50n);
    expect(vestedQuantity(100n, 1000, 2000, 2000)).toBe(100n);
    expect(vestedQuantity(100n, 1000, 2000, 2500)).toBe(100n);
  });

  it("requiredRemainder and vestedSplit agree at the midpoint", () => {
    const d = datum();
    expect(requiredRemainder(d, 1500)).toEqual([
      { policyId: "", assetName: "", total: 50_000_000n },
    ]);
    expect(requiredRemainder(d, 2000)).toEqual([]);
    const [split] = vestedSplit(d, 1500);
    expect(split?.vested).toBe(50_000_000n);
    expect(split?.remainder).toBe(50_000_000n);
  });

  it("makeVestingDatum rejects a malformed schedule", () => {
    const base = {
      beneficiaryHash: BENEFICIARY,
      lockerHash: LOCKER,
      vesting: [{ policyId: "", assetName: "", total: 100n }],
    };
    expect(() =>
      makeVestingDatum({ ...base, startTime: 2000, endTime: 2000, recoveryTime: 3000 }),
    ).toThrow("startTime < endTime < recoveryTime");
    expect(() =>
      makeVestingDatum({ ...base, startTime: 1000, endTime: 3000, recoveryTime: 3000 }),
    ).toThrow("startTime < endTime < recoveryTime");
    expect(() =>
      makeVestingDatum({ ...base, startTime: 1000, endTime: 2000, recoveryTime: 1500 }),
    ).toThrow("startTime < endTime < recoveryTime");
  });

  it("makeVestingDatum rejects a malformed bundle or hash", () => {
    expect(() =>
      makeVestingDatum({
        beneficiaryHash: "zz",
        lockerHash: LOCKER,
        vesting: [{ policyId: "", assetName: "", total: 100n }],
        startTime: 1000,
        endTime: 2000,
        recoveryTime: 3000,
      }),
    ).toThrow("beneficiaryHash");
    expect(() =>
      makeVestingDatum({
        beneficiaryHash: BENEFICIARY,
        lockerHash: LOCKER,
        vesting: [
          { policyId: "", assetName: "", total: 100n },
          { policyId: "", assetName: "", total: 100n },
        ],
        startTime: 1000,
        endTime: 2000,
        recoveryTime: 3000,
      }),
    ).toThrow("strictly ascending");
    expect(() =>
      makeVestingDatum({
        beneficiaryHash: BENEFICIARY,
        lockerHash: LOCKER,
        vesting: [{ policyId: "", assetName: "", total: -1n }],
        startTime: 1000,
        endTime: 2000,
        recoveryTime: 3000,
      }),
    ).toThrow("negative total");
  });

  it("lockParts builds one inline-datum output for a valid datum", () => {
    const parts = lockParts({ datum: datum(), networkId: 0 });
    expect(parts.length).toBe(1);
  });

  it("lockParts rejects a malformed schedule", () => {
    const bad: VestingDatum = {
      ...datum(),
      startTime: 2000,
      endTime: 2000,
    };
    expect(() => lockParts({ datum: bad, networkId: 0 })).toThrow(
      "startTime < endTime < recoveryTime",
    );
  });

  it("claimParts builds parts for a partial claim", () => {
    const parts = claimParts({
      vestingUtxo: fakeUtxo(),
      datum: datum(),
      validFrom: 1500,
    });
    expect(parts.length).toBeGreaterThan(0);
  });

  it("cancelParts rejects a validFrom before recoveryTime", () => {
    // The builder rejects strictly-before (2999) but permits exactly-at
    // (3000); the validator itself rejects exactly-at too (it needs the
    // range strictly after recoveryTime), so callers must use recoveryTime+1
    // or later, as the 3001 case below does.
    expect(() =>
      cancelParts({ vestingUtxo: fakeUtxo(), datum: datum(), validFrom: 2999 }),
    ).toThrow("Cannot cancel before recoveryTime");
    const parts = cancelParts({
      vestingUtxo: fakeUtxo(),
      datum: datum(),
      validFrom: 3001,
    });
    expect(parts.length).toBeGreaterThan(0);
  });
});
