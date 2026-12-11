import { getBundledValidators, hasBundledBlueprint, makeVestingDatum } from "./contract.js";
import { createVestingContractFromEnv, loadEnv, topupOnDevnet } from "./node.js";

// Runnable entry point for `just dev` / `npm start` and the `lock` / `claim` /
// `cancel` commands. It submits real transactions when the blueprint is
// bundled and the required environment variables are present, and degrades to
// guidance otherwise. The blueprint is bundled from ../blueprint/plutus.json
// before this runs (the npm "pre" hooks call scripts/bundle-blueprint.mjs).
//
//   npm start                                                     # status
//   npx tsx src/cli.ts lock <beneficiaryHash> <lockerHash> <lovelace>
//   npx tsx src/cli.ts claim <lockTxHash> <beneficiaryHash> <lockerHash> <lovelace> <startMs> <endMs> <recoveryMs>
//   npx tsx src/cli.ts cancel <lockTxHash> <beneficiaryHash> <lockerHash> <lovelace> <startMs> <endMs> <recoveryMs>
//
// Times are POSIX milliseconds. `lock` takes schedule offsets from now instead:
// end defaults to now + 10 min, recovery to now + 20 min (a short demo
// schedule, so a claim can be watched right away). The claim/cancel commands
// take the absolute schedule times printed by `lock`, because the datum is
// rebuilt from those arguments.
//
// The wallet in .env.local signs every command: it must be the locker for
// `lock` and `cancel`, and the beneficiary for `claim`.

/** Minimum lock: the 1,500,000 lovelace min-UTxO floor the builder enforces. */
const MIN_LOCK_LOVELACE = 1_500_000n;

function printStatus(): void {
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled.");
    console.log(
      "Build the on-chain component first:  just -f ../on-chain/Justfile build",
    );
    return;
  }

  const { spend } = getBundledValidators();
  console.log("Bundled on-chain blueprint:");
  console.log(`  adavest_vesting (spend): ${spend.length} hex chars`);
  console.log("");

  const env = loadEnv();
  if (env.ok) {
    console.log("Environment ready.");
    console.log("Lock tokens:");
    console.log("  npx tsx src/cli.ts lock <beneficiaryHash> <lockerHash> <lovelace>");
    console.log("Claim vested tokens / recover after recovery time:");
    console.log("  npx tsx src/cli.ts claim <lockTxHash> <beneficiaryHash> <lockerHash> <lovelace> <startMs> <endMs> <recoveryMs>");
    console.log("  npx tsx src/cli.ts cancel <lockTxHash> <beneficiaryHash> <lockerHash> <lovelace> <startMs> <endMs> <recoveryMs>");
  } else {
    console.log("To submit transactions, set the following (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
  }
}

function requireEnv() {
  if (!hasBundledBlueprint()) {
    throw new Error(
      "No blueprint bundled. Build on-chain first: " +
        "just -f ../on-chain/Justfile build",
    );
  }
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(
      `Missing required configuration: ${env.missing.join(", ")}. ` +
        "See .env.example.",
    );
  }
  return env.env;
}

function parseHash(arg: string | undefined, name: string): string {
  if (!arg || !/^[0-9a-fA-F]{56}$/.test(arg)) {
    throw new Error(`${name} must be a 56-hex-char key hash, got "${arg ?? ""}"`);
  }
  return arg.toLowerCase();
}

function parseBigint(arg: string | undefined, name: string): bigint {
  if (!arg || !/^\d+$/.test(arg)) {
    throw new Error(`${name} must be a non-negative integer, got "${arg ?? ""}"`);
  }
  return BigInt(arg);
}

function parseIntArg(arg: string | undefined, name: string): number {
  if (!arg || !/^\d+$/.test(arg)) {
    throw new Error(`${name} must be a non-negative integer (POSIX ms), got "${arg ?? ""}"`);
  }
  return Number(arg);
}

function printDatum(
  beneficiaryHash: string,
  lockerHash: string,
  lovelace: bigint,
  startTime: number,
  endTime: number,
  recoveryTime: number,
): void {
  console.log("Datum:");
  console.log(`  beneficiary: ${beneficiaryHash}`);
  console.log(`  locker:      ${lockerHash}`);
  console.log(`  vesting:     ${lovelace} lovelace`);
  console.log(`  start:       ${startTime} (${new Date(startTime).toISOString()})`);
  console.log(`  end:         ${endTime} (${new Date(endTime).toISOString()})`);
  console.log(`  recovery:    ${recoveryTime} (${new Date(recoveryTime).toISOString()})`);
}

async function lock(
  beneficiaryHash: string,
  lockerHash: string,
  lovelace: bigint,
  endOffsetMs: number,
  recoveryOffsetMs: number,
): Promise<void> {
  if (lovelace < MIN_LOCK_LOVELACE) {
    throw new Error(
      `Lock amount ${lovelace} is below the min-UTxO floor ${MIN_LOCK_LOVELACE} lovelace`,
    );
  }
  const now = Date.now();
  const startTime = now;
  const endTime = now + endOffsetMs;
  const recoveryTime = now + recoveryOffsetMs;
  const datum = makeVestingDatum({
    beneficiaryHash,
    lockerHash,
    vesting: [{ policyId: "", assetName: "", total: lovelace }],
    startTime,
    endTime,
    recoveryTime,
  });

  const env = requireEnv();
  const { contract, wallet, provider } = await createVestingContractFromEnv({ env });

  // On a local devnet, top the wallet up from the faucet so a fresh wallet has
  // funds + collateral. Amount is in ADA. No-op (and not needed) on Blockfrost.
  const address = await wallet.getChangeAddress();
  const topped = await topupOnDevnet(provider, address, "10000"); // 10,000 ADA
  if (topped) console.log(`Funded ${address.slice(0, 20)}... from the devnet faucet.`);

  console.log(`Locking at script address ${contract.vestingAddress()}`);
  const built = await contract.lock(datum);
  await built.sign(); // the wallet signs
  await built.submit();
  const { txHash } = built;

  console.log(`Locked ${lovelace} lovelace for vesting.`);
  console.log(`  tx: ${txHash}`);
  printDatum(beneficiaryHash, lockerHash, lovelace, startTime, endTime, recoveryTime);
  console.log("Claim the vested portion (as beneficiary) with:");
  console.log(`  npx tsx src/cli.ts claim ${txHash} ${beneficiaryHash} ${lockerHash} ${lovelace} ${startTime} ${endTime} ${recoveryTime}`);
  console.log("Recover the remainder after recovery time (as locker) with:");
  console.log(`  npx tsx src/cli.ts cancel ${txHash} ${beneficiaryHash} ${lockerHash} ${lovelace} ${startTime} ${endTime} ${recoveryTime}`);
}

async function spend(
  action: "claim" | "cancel",
  lockTxHash: string,
  beneficiaryHash: string,
  lockerHash: string,
  lovelace: bigint,
  startTime: number,
  endTime: number,
  recoveryTime: number,
): Promise<void> {
  const datum = makeVestingDatum({
    beneficiaryHash,
    lockerHash,
    vesting: [{ policyId: "", assetName: "", total: lovelace }],
    startTime,
    endTime,
    recoveryTime,
  });

  const env = requireEnv();
  const { contract } = await createVestingContractFromEnv({ env });

  const vestingUtxo = await contract.getVestingUtxo(lockTxHash);
  if (vestingUtxo === undefined) {
    throw new Error(
      `No vesting UTxO (output with an inline datum) found in tx ${lockTxHash}.`,
    );
  }

  const built =
    action === "claim"
      ? await contract.claim(vestingUtxo, datum)
      : await contract.cancel(vestingUtxo, datum);
  await built.sign();
  // Preprod validity lag: the ledger validates a claim/cancel against the
  // slot of its latest block, so a tx submitted right after building (with
  // invalidBefore equal to the current slot) is rejected as in the future
  // until the next block lands (about 20 s on preprod; observed 21 s on
  // 11 Dec 2026). Wait 90 s so invalidBefore is safely in the past, then
  // submit the SAME tx. Do not rebuild to retry: a rebuild may select other
  // inputs, and both txs may land. The lock path needs no wait (locks set
  // no validity interval).
  console.log("Waiting 90 s before submitting (preprod validity lag) ...");
  await new Promise((resolve) => setTimeout(resolve, 90_000));
  await built.submit();
  const { txHash } = built;

  console.log(
    action === "claim"
      ? "Claimed the vested portion; the remainder stays locked under the same datum."
      : "Cancelled: the remaining bundle was recovered to the locker.",
  );
  console.log(`  tx: ${txHash}`);
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);

  switch (command) {
    case undefined:
    case "status":
      printStatus();
      break;
    case "lock": {
      if (args.length < 3) {
        throw new Error(
          "usage: lock <beneficiaryHash> <lockerHash> <lovelace> [endOffsetMs=600000] [recoveryOffsetMs=1200000]",
        );
      }
      await lock(
        parseHash(args[0], "beneficiaryHash"),
        parseHash(args[1], "lockerHash"),
        parseBigint(args[2], "lovelace"),
        args[3] === undefined ? 600_000 : parseIntArg(args[3], "endOffsetMs"),
        args[4] === undefined ? 1_200_000 : parseIntArg(args[4], "recoveryOffsetMs"),
      );
      break;
    }
    case "claim":
    case "cancel": {
      if (args.length < 7) {
        throw new Error(
          `usage: ${command} <lockTxHash> <beneficiaryHash> <lockerHash> <lovelace> <startMs> <endMs> <recoveryMs>`,
        );
      }
      await spend(
        command,
        args[0]!,
        parseHash(args[1], "beneficiaryHash"),
        parseHash(args[2], "lockerHash"),
        parseBigint(args[3], "lovelace"),
        parseIntArg(args[4], "startMs"),
        parseIntArg(args[5], "endMs"),
        parseIntArg(args[6], "recoveryMs"),
      );
      break;
    }
    default:
      throw new Error(`Unknown command "${command}". Use: status | lock | claim | cancel`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
