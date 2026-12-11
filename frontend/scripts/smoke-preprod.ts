// Headless read-path smoke test against preprod Koios. Uses the exact
// functions the frontend uses (fetchLocks, parseVestingDatum): fetch the live
// locks at the script address, parse each inline datum, compute the claimable
// amount. Run from frontend/: `npm run smoke`.
//
// A datum round-trip self-check runs first, so the parser is exercised even
// when zero locks are live (all demo locks were claimed/cancelled).

import { serializeData } from "@meshsdk/core";
import { KoiosProvider } from "@meshsdk/core";
import { makeVestingDatum, vestedSplit } from "adavest-off-chain";
import { vestingDatumToData } from "@contracts-library/meshjs";
import { DEFAULT_SCRIPT_ADDRESS, NETWORK } from "../src/lib/config";
import { parseVestingDatum } from "../src/lib/datum";
import { fetchLocks } from "../src/lib/vesting";

function fail(message: string): never {
  console.error(`SMOKE FAIL: ${message}`);
  process.exit(1);
}

async function main(): Promise<void> {
  const beneficiaryHash =
    "2c5220f9d13aa62f31f39aa02f83f7a8f29d8347a8598ced0e6867a1";
  const datum = makeVestingDatum({
    beneficiaryHash,
    lockerHash: beneficiaryHash,
    vesting: [{ policyId: "", assetName: "", total: 2000000n }],
    startTime: 1796967782830,
    endTime: 1796968382830,
    recoveryTime: 1796968982830,
  });
  const cbor = serializeData(vestingDatumToData(datum));
  const back = parseVestingDatum(cbor);
  if (
    back.beneficiary.hash !== beneficiaryHash ||
    back.locker.hash !== beneficiaryHash ||
    back.vesting.length !== 1 ||
    back.vesting[0]?.total !== 2000000n ||
    back.startTime !== 1796967782830 ||
    back.endTime !== 1796968382830 ||
    back.recoveryTime !== 1796968982830
  ) {
    fail("datum round trip does not match the datum that was built");
  }
  const mid = vestedSplit(datum, 1796968082830);
  if (mid[0]?.vested !== 1000000n || mid[0]?.remainder !== 1000000n) {
    fail("vestedSplit at the schedule midpoint is not 1000000 / 1000000");
  }
  console.log("PARSER SELF-CHECK: PASS (round trip + midpoint split 1000000)");

  const provider = new KoiosProvider(NETWORK);
  const locks = await fetchLocks(provider, DEFAULT_SCRIPT_ADDRESS);
  console.log(`LIVE LOCKS: ${locks.length}`);
  for (const lock of locks) {
    console.log(
      `  ${lock.txHash}#${lock.outputIndex} ` +
        `total=${lock.totalLovelace} locked=${lock.lovelaceLocked} ` +
        `vested=${lock.vestedLovelace} claimable=${lock.claimableLovelace} ` +
        `start=${lock.datum.startTime} end=${lock.datum.endTime}`,
    );
  }
  console.log("SMOKE: PASS");
}

main().catch((e) => {
  fail(e instanceof Error ? e.message : String(e));
});
