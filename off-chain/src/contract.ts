import {
  applyCborEncoding,
  BuiltTx,
  IFetcher,
  ISubmitter,
  NetworkInput,
  PlutusScript,
  resolveScriptHash,
  serializePlutusScript,
  TxBuilder,
  TxWallet,
  UTxO,
} from "@meshsdk/core";
import {
  assertValidBundle,
  cancelParts,
  claimParts,
  lockParts,
  requiredRemainder,
  slotStart,
  vestedQuantity,
  vestingScriptAddress as libraryVestingScriptAddress,
  type VestedAsset,
  type VestingDatum,
} from "@contracts-library/meshjs";

import { bundledBlueprint } from "./blueprint.generated.js";

// Core, framework-agnostic bindings for the AdaVest linear vesting contract.
// This module has no Node-only dependencies (no `fs`), so it is safe to import
// in a browser frontend as well as a backend. The on-chain blueprint is bundled
// in at build time from ../blueprint/plutus.json (see
// scripts/bundle-blueprint.mjs), so the contract always knows its validator;
// consumers never supply it.
//
// The transaction builders come from @contracts-library/meshjs v0.2.0
// (lockParts / claimParts / cancelParts), which implement the action set in
// docs/vesting/spec.md section 4 of contracts-library. Our on-chain validator
// compiles to code byte-identical to the library pinned vesting script, so the
// library builders lock at exactly this blueprint script address (proved by
// the off-chain unit test comparing the two addresses).

export type { VestedAsset, VestingDatum };
export { requiredRemainder, vestedQuantity };

/** Plutus language version the on-chain validator is compiled to. */
export const LANGUAGE_VERSION = "V3" as const;

/**
 * Shape of the CIP-57 blueprint produced by the on-chain `aiken build`. Only
 * the fields this library reads are named; the index signatures tolerate the
 * many other fields a real plutus.json carries (preamble, redeemer, datum, ...).
 */
export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

/** The compiled validator the AdaVest vesting flow needs. */
export type VestingValidators = {
  /** Compiled code of the `adavest_vesting` spending validator. */
  spend: string;
};

// Aiken prefixes validator titles with their module name, e.g.
// "adavest_vesting.adavest_vesting.spend". We match on the
// "<validator>.<purpose>" suffix so the lookup is independent of the module
// (file) name.
export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(
      `Validator "${suffix}" not found in blueprint. Available: ${known}`,
    );
  }
  return validator.compiledCode;
}

/** Pull the adavest_vesting (spend) validator out of a blueprint. */
export function getVestingValidators(blueprint: Blueprint): VestingValidators {
  return {
    spend: findValidator(blueprint, "adavest_vesting.spend"),
  };
}

/** The blueprint inlined at build time, or null if none was bundled. */
export { bundledBlueprint };

/** Whether a blueprint was bundled into this build. */
export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

/**
 * The AdaVest vesting validator bundled at build time. Throws if none was
 * bundled - build the on-chain component and run the off-chain `just build`,
 * or pass `validators` to the contract explicitly.
 */
export function getBundledValidators(): VestingValidators {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component " +
        "(its `just build` writes ../blueprint/plutus.json), then run the " +
        "off-chain `just build`; or pass `validators` to VestingContract.",
    );
  }
  return getVestingValidators(bundledBlueprint);
}

/**
 * Where the contract reads the chain and sends transactions. Every Mesh
 * provider (BlockfrostProvider, YaciProvider, ...) is both.
 */
export type VestingProvider = IFetcher & ISubmitter;

/** Input for building a VestingDatum (all times POSIX milliseconds). */
export type VestingDatumInput = {
  /** Beneficiary key hash (56 hex chars) - who may Claim. */
  beneficiaryHash: string;
  /** Locker key hash (56 hex chars) - who may Cancel after recoveryTime. */
  lockerHash: string;
  /** Original locked bundle, strictly ascending by (policyId, assetName). */
  vesting: VestedAsset[];
  /** POSIX ms where vesting starts. */
  startTime: number;
  /** POSIX ms where vesting completes. */
  endTime: number;
  /** POSIX ms after which the locker may recover the remainder. */
  recoveryTime: number;
};

const HASH_56 = /^[0-9a-fA-F]{56}$/;

/**
 * Build a VestingDatum, enforcing the builder-side rules of spec section 4.1:
 * startTime < endTime < recoveryTime, a well-formed bundle (strictly
 * ascending, no duplicates, no negative totals), and 56-hex-char key hashes.
 * The on-chain code does not validate a lock, so a malformed datum built here
 * would strand funds - this is the guard.
 */
export function makeVestingDatum(input: VestingDatumInput): VestingDatum {
  if (!HASH_56.test(input.beneficiaryHash)) {
    throw new Error("Invalid beneficiaryHash: expected 56 hex chars");
  }
  if (!HASH_56.test(input.lockerHash)) {
    throw new Error("Invalid lockerHash: expected 56 hex chars");
  }
  if (!(input.startTime < input.endTime && input.endTime < input.recoveryTime)) {
    throw new Error(
      "Invalid schedule: require startTime < endTime < recoveryTime",
    );
  }
  assertValidBundle(input.vesting);
  return {
    beneficiary: { kind: "key", hash: input.beneficiaryHash.toLowerCase() },
    locker: { kind: "key", hash: input.lockerHash.toLowerCase() },
    vesting: input.vesting,
    startTime: input.startTime,
    endTime: input.endTime,
    recoveryTime: input.recoveryTime,
  };
}

/** One asset with its vested / still-locked split at a reference time. */
export type VestedSplit = VestedAsset & { vested: bigint; remainder: bigint };

/** Per-asset vested / remainder split of a datum at `now` (POSIX ms). */
export function vestedSplit(datum: VestingDatum, now: number): VestedSplit[] {
  return datum.vesting.map((a) => {
    const vested = vestedQuantity(a.total, datum.startTime, datum.endTime, now);
    return { ...a, vested, remainder: a.total - vested };
  });
}

export type VestingContractInput = {
  /**
   * Reads chain state (UTxOs, protocol parameters, cost models) and submits.
   * Give a MeshWallet the same provider object: its UTxO reads are cached for
   * 10 s, and a submit through this provider clears that cache.
   */
  provider: VestingProvider;
  /**
   * The network transactions are built for: "preview", "preprod", "mainnet",
   * or a devnet's customNetwork(...). Every address is checked against it.
   */
  network: NetworkInput;
  /** Network id: 0 for test networks (preview/preprod/devnet), 1 for mainnet. */
  networkId: 0 | 1;
  /**
   * The wallet that pays, gets the change, and signs: a MeshWallet (backend)
   * or a CIP-30 wallet API (frontend).
   */
  wallet: TxWallet;
};

export class VestingContract {
  private readonly provider: VestingProvider;
  private readonly wallet: TxWallet;
  private readonly builder: TxBuilder;
  private readonly networkId: 0 | 1;
  private readonly vestingCompiledCode: string;

  constructor(input: VestingContractInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.networkId = input.networkId;
    // One builder builds every transaction. It reads protocol parameters and
    // cost models from the provider, and works out the script's execution
    // units with Mesh's local evaluator: no provider evaluation endpoint needed.
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    const validators = getBundledValidators();
    this.vestingCompiledCode = validators.spend;
  }

  /** The vesting script from this build's bundled blueprint. */
  vestingScript(): PlutusScript {
    return {
      code: applyCborEncoding(this.vestingCompiledCode),
      version: LANGUAGE_VERSION,
    };
  }

  /** Blake2b-224 hash of the vesting script (its payment credential). */
  vestingScriptHash(): string {
    // resolveScriptHash expects the CBOR-encoded script (same encoding as
    // vestingScript() above). Passing the raw compiledCode hashes the wrong
    // preimage (it used to return 67a4d7b1... instead of the ledger hash
    // 22de5b9b...; verified against cardano-cli policyid + the on-chain lock).
    return resolveScriptHash(
      applyCborEncoding(this.vestingCompiledCode),
      LANGUAGE_VERSION,
    );
  }

  /** Bech32 script address of the vesting validator on this network. */
  vestingAddress(): string {
    return serializePlutusScript(
      this.vestingScript(),
      undefined,
      this.networkId,
    ).address;
  }

  /** The reference library address for the same network id (cross-check). */
  libraryVestingAddress(): string {
    return libraryVestingScriptAddress(this.networkId);
  }

  /**
   * Build a transaction that locks the datum bundle at the vesting script
   * address with an inline datum. Returns the built, UNSIGNED transaction:
   * `await built.sign()` then `await built.submit()` (the wallet signs), or
   * hand `built.tx` to your own signer.
   */
  lock = async (datum: VestingDatum): Promise<BuiltTx> => {
    return this.builder.build(lockParts({ datum, networkId: this.networkId }), {
      payer: this.wallet,
    });
  };

  /**
   * Build a transaction that claims the vested portion of `vestingUtxo` for
   * the beneficiary. Before `endTime` the required remainder returns to the
   * script under the same datum; at/after `endTime` the whole bundle is
   * taken. `validFrom` (POSIX ms) is the on-chain "now"; it defaults to the
   * start of the current slot. Returns the built, UNSIGNED transaction.
   */
  claim = async (
    vestingUtxo: UTxO,
    datum: VestingDatum,
    validFrom?: number,
  ): Promise<BuiltTx> => {
    const from = validFrom ?? slotStart(this.builder, Date.now());
    return this.builder.build(
      claimParts({ vestingUtxo, datum, validFrom: from }),
      { payer: this.wallet },
    );
  };

  /**
   * Build a transaction that recovers the remaining bundle of `vestingUtxo`
   * for the locker. Only valid after `recoveryTime` (strictly); `validFrom`
   * defaults to the start of the current slot. Returns the built, UNSIGNED
   * transaction.
   */
  cancel = async (
    vestingUtxo: UTxO,
    datum: VestingDatum,
    validFrom?: number,
  ): Promise<BuiltTx> => {
    const from = validFrom ?? slotStart(this.builder, Date.now());
    return this.builder.build(
      cancelParts({ vestingUtxo, datum, validFrom: from }),
      { payer: this.wallet },
    );
  };

  /**
   * Find the vesting UTxO produced by a `lock` transaction: the output
   * carrying an inline datum (the one locked at the script address).
   */
  getVestingUtxo = async (txHash: string): Promise<UTxO | undefined> => {
    const utxos = await this.provider.fetchUTxOs(txHash);
    return utxos.find((u) => u.output.plutusData !== undefined);
  };
}
