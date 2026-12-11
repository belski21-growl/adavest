import type { IFetcher, UTxO } from "@meshsdk/core";
import {
  vestedQuantity,
  vestedSplit,
  type VestedSplit,
  type VestingDatum,
} from "adavest-off-chain";
import { parseVestingDatum } from "./datum";

// Read path: list every live vesting lock at the script address and work out
// what can be claimed right now. A lock that was partially claimed leaves a
// continuation UTxO holding only the remainder, while its datum still carries
// the ORIGINAL totals, so the claimable amount is vested(now) minus what was
// already claimed (original total minus the UTxO value), floored at zero.

export type LockView = {
  txHash: string;
  outputIndex: number;
  utxo: UTxO;
  datum: VestingDatum;
  /** Lovelace in the live UTxO (the remainder after any partial claim). */
  lovelaceLocked: bigint;
  /** Non-ADA assets in the live UTxO. */
  otherAssets: { unit: string; quantity: bigint }[];
  /** Original ADA total from the datum. */
  totalLovelace: bigint;
  /** ADA vested by `now` against the original total. */
  vestedLovelace: bigint;
  /** ADA already claimed (original total minus live UTxO value). */
  claimedLovelace: bigint;
  /** ADA claimable right now: vested minus already claimed, floored at 0. */
  claimableLovelace: bigint;
  /** Per-asset vested / remainder split against the original totals. */
  splits: VestedSplit[];
};

function lovelaceOf(utxo: UTxO): bigint {
  const entry = utxo.output.amount.find((a) => a.unit === "lovelace");
  return entry ? BigInt(entry.quantity) : 0n;
}

/** Fetch all live locks at `scriptAddress`, skipping UTxOs without a vesting datum. */
export async function fetchLocks(
  provider: Pick<IFetcher, "fetchAddressUTxOs">,
  scriptAddress: string,
  now: number = Date.now(),
): Promise<LockView[]> {
  const utxos = await provider.fetchAddressUTxOs(scriptAddress);
  const locks: LockView[] = [];
  for (const utxo of utxos) {
    const cbor = utxo.output.plutusData;
    if (!cbor) continue;
    let datum: VestingDatum;
    try {
      datum = parseVestingDatum(cbor);
    } catch {
      continue;
    }
    const adaAsset = datum.vesting.find(
      (a) => a.policyId === "" && a.assetName === "",
    );
    const totalLovelace = adaAsset ? adaAsset.total : 0n;
    const locked = lovelaceOf(utxo);
    const vested = vestedQuantity(
      totalLovelace,
      datum.startTime,
      datum.endTime,
      now,
    );
    const claimed = totalLovelace > locked ? totalLovelace - locked : 0n;
    const claimable = vested > claimed ? vested - claimed : 0n;
    locks.push({
      txHash: utxo.input.txHash,
      outputIndex: utxo.input.outputIndex,
      utxo,
      datum,
      lovelaceLocked: locked,
      otherAssets: utxo.output.amount
        .filter((a) => a.unit !== "lovelace")
        .map((a) => ({ unit: a.unit, quantity: BigInt(a.quantity) })),
      totalLovelace,
      vestedLovelace: vested,
      claimedLovelace: claimed,
      claimableLovelace: claimable,
      splits: vestedSplit(datum, now),
    });
  }
  locks.sort((a, b) => a.datum.startTime - b.datum.startTime);
  return locks;
}
