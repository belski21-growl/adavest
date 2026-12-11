// Browser chain provider.
//
// Why not KoiosProvider directly? The public Koios REST API
// (preprod.koios.rest) answers browser requests WITHOUT an
// Access-Control-Allow-Origin header on the actual response, so the browser
// blocks every read: the lock list came back empty and building a lock died
// with "fetching the protocol parameters failed: Network Error" (proven live
// 11 Dec 2026; the same calls work from Node, where CORS does not apply).
//
// What does work from a browser, all verified live 11 Dec 2026:
// - Ogmios JSON-RPC on the same Koios host (POST /api/v1/ogmios) sends
//   Access-Control-Allow-Origin: *, and protocolParameters,
//   evaluateTransaction, and submitTransaction are allowed on the public
//   tier. Only queryLedgerState/utxo is refused (403, anti-DDoS).
// - The CIP-30 wallet itself: UTxOs, signing, and submission.
//
// So this provider reads protocol parameters and cost models from Ogmios,
// submits through the connected wallet (Ogmios as fallback), and lists locks
// from the ones this browser created and tracked locally. Set
// VITE_BLOCKFROST_PROJECT_ID to list every lock at the script address
// through Blockfrost instead (its API is CORS-enabled).

import {
  BlockfrostProvider,
  KoiosProvider,
  castProtocol,
  toMeshUtxo,
  type BrowserWallet,
  type BuiltTx,
  type Protocol,
  type UTxO,
} from "@meshsdk/core";
import {
  BLOCKFROST_PROJECT_ID,
  NETWORK,
  OGMIOS_URL,
  SCRIPT_ADDRESS,
} from "./config";

const TRACKED_KEY = "adavest-tracked-locks-v1";

type OgmiosParams = Record<string, unknown>;

function ratio(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.includes("/")) {
    const [a, b] = value.split("/").map(Number);
    return b ? a / b : 0;
  }
  return Number(value ?? 0);
}

function lovelaceOf(value: unknown): number {
  const ada = (value as { ada?: { lovelace?: number } } | undefined)?.ada;
  return ada?.lovelace ?? 0;
}

function bytesOf(value: unknown): number {
  return (value as { bytes?: number } | undefined)?.bytes ?? 0;
}

async function ogmios<T>(method: string, params: unknown): Promise<T> {
  const response = await fetch(OGMIOS_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", method, params, id: 1 }),
  });
  const body = (await response.json()) as {
    result?: T;
    error?: { message?: string };
  };
  if (!response.ok || body.error || body.result === undefined) {
    throw new Error(
      `Ogmios ${method} failed: ${body.error?.message ?? response.status}`,
    );
  }
  return body.result;
}

/** Locks this browser created, kept so claim/cancel work without an indexer. */
export function loadTrackedLocks(): UTxO[] {
  try {
    if (typeof localStorage === "undefined") return [];
    const raw = localStorage.getItem(TRACKED_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as UTxO[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveTrackedLocks(locks: UTxO[]): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(TRACKED_KEY, JSON.stringify(locks));
  } catch {
    // Tracking is best-effort; a full/blocked storage must not break locking.
  }
}

function scriptOutputs(built: BuiltTx): UTxO[] {
  return built.outputs
    .filter((o) => o.address === SCRIPT_ADDRESS)
    .map((o) => toMeshUtxo(o));
}

/** Remember the script output(s) of a submitted lock/claim transaction. */
export function trackBuiltLock(built: BuiltTx): void {
  const tracked = loadTrackedLocks();
  for (const output of scriptOutputs(built)) {
    const exists = tracked.some(
      (t) =>
        t.input.txHash === output.input.txHash &&
        t.input.outputIndex === output.input.outputIndex,
    );
    if (!exists) tracked.push(output);
  }
  saveTrackedLocks(tracked);
}

/**
 * After a claim/cancel lands: drop the spent lock and remember the
 * continuation output a partial claim leaves behind, if any.
 */
export function settleTrackedLock(
  spentTxHash: string,
  spentIndex: number,
  built: BuiltTx,
): void {
  const tracked = loadTrackedLocks().filter(
    (t) =>
      !(
        t.input.txHash === spentTxHash && t.input.outputIndex === spentIndex
      ),
  );
  for (const output of scriptOutputs(built)) {
    tracked.push(output);
  }
  saveTrackedLocks(tracked);
}

export class BrowserProvider extends KoiosProvider {
  private wallet: BrowserWallet | null = null;
  private readonly blockfrost: BlockfrostProvider | null;
  private paramsCache: { params: Protocol; costModels: number[][] } | null =
    null;

  constructor() {
    super(NETWORK);
    this.blockfrost = BLOCKFROST_PROJECT_ID
      ? new BlockfrostProvider(BLOCKFROST_PROJECT_ID)
      : null;
  }

  setWallet(wallet: BrowserWallet | null): void {
    this.wallet = wallet;
  }

  /** True when an indexer key is configured and every lock can be listed. */
  get hasIndexer(): boolean {
    return this.blockfrost !== null;
  }

  private async loadParams(): Promise<{
    params: Protocol;
    costModels: number[][];
  }> {
    if (this.paramsCache) return this.paramsCache;
    const [raw, epoch] = await Promise.all([
      ogmios<OgmiosParams>("queryLedgerState/protocolParameters", {}),
      ogmios<number>("queryLedgerState/epoch", {}),
    ]);
    const prices = raw.scriptExecutionPrices as
      | { memory?: unknown; cpu?: unknown }
      | undefined;
    const maxTx = raw.maxExecutionUnitsPerTransaction as
      | { memory?: number; cpu?: number }
      | undefined;
    const maxBlock = raw.maxExecutionUnitsPerBlock as
      | { memory?: number; cpu?: number }
      | undefined;
    const refScript = raw.minFeeReferenceScripts as
      | { base?: number }
      | undefined;
    const params = castProtocol({
      epoch,
      minFeeA: raw.minFeeCoefficient,
      minFeeB: lovelaceOf(raw.minFeeConstant),
      maxBlockSize: bytesOf(raw.maxBlockBodySize),
      maxTxSize: bytesOf(raw.maxTransactionSize),
      maxBlockHeaderSize: bytesOf(raw.maxBlockHeaderSize),
      keyDeposit: lovelaceOf(raw.stakeCredentialDeposit),
      poolDeposit: lovelaceOf(raw.stakePoolDeposit),
      decentralisation: 0,
      minPoolCost: String(lovelaceOf(raw.minStakePoolCost)),
      priceMem: ratio(prices?.memory),
      priceStep: ratio(prices?.cpu),
      maxTxExMem: String(maxTx?.memory ?? 0),
      maxTxExSteps: String(maxTx?.cpu ?? 0),
      maxBlockExMem: String(maxBlock?.memory ?? 0),
      maxBlockExSteps: String(maxBlock?.cpu ?? 0),
      maxValSize: bytesOf(raw.maxValueSize),
      collateralPercent: raw.collateralPercentage,
      maxCollateralInputs: raw.maxCollateralInputs,
      coinsPerUtxoSize: raw.minUtxoDepositCoefficient,
      minFeeRefScriptCostPerByte: refScript?.base ?? 0,
    });
    const models = raw.plutusCostModels as
      | Record<string, number[]>
      | undefined;
    const costModels = [
      models?.["plutus:v1"] ?? [],
      models?.["plutus:v2"] ?? [],
      models?.["plutus:v3"] ?? [],
    ];
    this.paramsCache = { params, costModels };
    return this.paramsCache;
  }

  override async fetchProtocolParameters(
    _epoch?: number,
  ): Promise<Protocol> {
    if (this.blockfrost) {
      return this.blockfrost.fetchProtocolParameters();
    }
    return (await this.loadParams()).params;
  }

  override async fetchCostModels(_epoch?: number): Promise<number[][]> {
    if (this.blockfrost) {
      return this.blockfrost.fetchCostModels();
    }
    return (await this.loadParams()).costModels;
  }

  override async fetchAddressUTxOs(
    address: string,
    asset?: string,
  ): Promise<UTxO[]> {
    if (this.blockfrost) {
      return this.blockfrost.fetchAddressUTxOs(address, asset);
    }
    if (address === SCRIPT_ADDRESS) {
      const tracked = loadTrackedLocks();
      return asset
        ? tracked.filter((t) =>
            t.output.amount.some((a) => a.unit === asset),
          )
        : tracked;
    }
    // Wallet UTxOs come from the CIP-30 wallet, not from this provider.
    return [];
  }

  override async fetchUTxOs(
    hash: string,
    index?: number,
  ): Promise<UTxO[]> {
    if (this.blockfrost) {
      return this.blockfrost.fetchUTxOs(hash, index);
    }
    return loadTrackedLocks().filter(
      (t) =>
        t.input.txHash === hash &&
        (index === undefined || t.input.outputIndex === index),
    );
  }

  override async submitTx(tx: string): Promise<string> {
    if (this.wallet) {
      return this.wallet.submitTx(tx);
    }
    const result = await ogmios<{ transaction: { id: string } }>(
      "submitTransaction",
      { transaction: { cbor: tx } },
    );
    return result.transaction.id;
  }
}
