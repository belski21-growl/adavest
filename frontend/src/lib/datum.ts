import { deserializeDatum } from "@meshsdk/core";
import type { VestedAsset, VestingDatum } from "adavest-off-chain";

// Parse an inline vesting datum (CBOR hex from a script UTxO) back into a
// VestingDatum. The on-chain layout (contracts-library vesting/datum):
//   Credential   = Constr 0 [keyHash] (key) | Constr 1 [scriptHash] (script)
//   VestedAsset  = Constr 0 [policyId, assetName, total]
//   VestingDatum = Constr 0 [beneficiary, locker, [VestedAsset],
//                             startTime, endTime, recoveryTime]
//
// Mesh `deserializeDatum` returns the CBOR as plain objects:
//   constr  -> { constructor: bigint, fields: [...] }
//   bytes   -> { bytes: "<hex>" }
//   int     -> { int: bigint }
//   list    -> { list: [...] }
// This shape was verified by a round trip (serialize a datum built with
// makeVestingDatum, deserialize it, compare) on 11 Dec 2026.

type RawConstr = { constructor: bigint | number; fields: unknown[] };
type RawList = { list: unknown[] };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function asConstr(v: unknown, what: string): RawConstr {
  if (
    !isRecord(v) ||
    !("constructor" in v) ||
    !("fields" in v) ||
    !Array.isArray(v.fields)
  ) {
    throw new Error(`Invalid datum: ${what} is not a Plutus constr`);
  }
  const constructor = v.constructor;
  if (
    typeof constructor !== "bigint" &&
    typeof constructor !== "number"
  ) {
    throw new Error(`Invalid datum: ${what} has a bad constructor`);
  }
  return { constructor, fields: v.fields };
}

function asBytes(v: unknown, what: string): string {
  if (!isRecord(v) || typeof v.bytes !== "string") {
    throw new Error(`Invalid datum: ${what} is not bytes`);
  }
  return v.bytes.toLowerCase();
}

function asBigInt(v: unknown, what: string): bigint {
  if (!isRecord(v) || !("int" in v)) {
    throw new Error(`Invalid datum: ${what} is not an integer`);
  }
  const n = v.int;
  if (typeof n === "bigint") return n;
  if (typeof n === "number" && Number.isInteger(n)) return BigInt(n);
  if (typeof n === "string" && /^-?\d+$/.test(n)) return BigInt(n);
  throw new Error(`Invalid datum: ${what} has a bad integer`);
}

function asMillis(v: unknown, what: string): number {
  const n = asBigInt(v, what);
  if (n > BigInt(Number.MAX_SAFE_INTEGER) || n < 0n) {
    throw new Error(`Invalid datum: ${what} is out of range`);
  }
  return Number(n);
}

function parseCredential(v: unknown, what: string): VestingDatum["beneficiary"] {
  const c = asConstr(v, what);
  const ctor = Number(c.constructor);
  if (ctor !== 0 && ctor !== 1) {
    throw new Error(`Invalid datum: ${what} is not a key or script credential`);
  }
  if (c.fields.length !== 1) {
    throw new Error(`Invalid datum: ${what} has the wrong field count`);
  }
  return {
    kind: ctor === 0 ? "key" : "script",
    hash: asBytes(c.fields[0], `${what} hash`),
  };
}

/** Decode inline datum CBOR hex into a VestingDatum. Throws on bad input. */
export function parseVestingDatum(cborHex: string): VestingDatum {
  const raw: unknown = deserializeDatum(cborHex);
  const root = asConstr(raw, "VestingDatum");
  if (Number(root.constructor) !== 0 || root.fields.length !== 6) {
    throw new Error("Invalid datum: not a VestingDatum (constr 0, 6 fields)");
  }
  const [beneficiary, locker, vestingRaw, start, end, recovery] = root.fields;
  if (!isRecord(vestingRaw) || !Array.isArray(vestingRaw.list)) {
    throw new Error("Invalid datum: vesting bundle is not a list");
  }
  const vesting: VestedAsset[] = (vestingRaw as RawList).list.map(
    (item, i) => {
      const a = asConstr(item, `vesting[${i}]`);
      if (Number(a.constructor) !== 0 || a.fields.length !== 3) {
        throw new Error(`Invalid datum: vesting[${i}] is not a VestedAsset`);
      }
      return {
        policyId: asBytes(a.fields[0], `vesting[${i}].policyId`),
        assetName: asBytes(a.fields[1], `vesting[${i}].assetName`),
        total: asBigInt(a.fields[2], `vesting[${i}].total`),
      };
    },
  );
  return {
    beneficiary: parseCredential(beneficiary, "beneficiary"),
    locker: parseCredential(locker, "locker"),
    vesting,
    startTime: asMillis(start, "startTime"),
    endTime: asMillis(end, "endTime"),
    recoveryTime: asMillis(recovery, "recoveryTime"),
  };
}
