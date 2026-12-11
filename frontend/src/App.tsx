import { useCallback, useEffect, useMemo, useState } from "react";
import {
  BrowserWallet,
  resolvePaymentKeyHash,
  type BuiltTx,
} from "@meshsdk/core";
import {
  makeVestingDatum,
  VestingContract,
} from "adavest-off-chain";
import {
  NETWORK,
  POLICY_ID,
  SCRIPT_ADDRESS,
} from "./lib/config";
import {
  BrowserProvider,
  settleTrackedLock,
  trackBuiltLock,
} from "./lib/provider";
import { fetchLocks, type LockView } from "./lib/vesting";

const EXPLORER = "https://preprod.cardanoscan.io";
const WAIT_SECONDS = 90;

function ada(lovelace: bigint): string {
  const whole = lovelace / 1_000_000n;
  const frac = lovelace % 1_000_000n;
  return `${whole}.${frac.toString().padStart(6, "0")}`;
}

function fmtTime(ms: number): string {
  return new Date(ms).toLocaleString();
}

function shortHash(hash: string): string {
  return hash.length > 16 ? `${hash.slice(0, 8)}...${hash.slice(-8)}` : hash;
}

function toLocalInput(date: Date): string {
  const pad = (n: number) => n.toString().padStart(2, "0");
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}`
  );
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

type PendingSpend = {
  kind: "claim" | "cancel";
  built: BuiltTx;
  lockTx: string;
  lockIndex: number;
};

export default function App() {
  const provider = useMemo(() => new BrowserProvider(), []);
  const [wallet, setWallet] = useState<BrowserWallet | null>(null);
  const [walletName, setWalletName] = useState("");
  const [walletAddress, setWalletAddress] = useState("");
  const [walletPkh, setWalletPkh] = useState("");
  const [walletNetworkId, setWalletNetworkId] = useState<number | null>(null);
  const [installed, setInstalled] = useState<
    { id: string; name: string; icon: string }[]
  >([]);
  const [locks, setLocks] = useState<LockView[]>([]);
  const [locksLoading, setLocksLoading] = useState(false);
  const [locksError, setLocksError] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState("");
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [lastTx, setLastTx] = useState("");
  const [pendingSpend, setPendingSpend] = useState<PendingSpend | null>(null);
  const [waitLeft, setWaitLeft] = useState(0);

  const [amountAda, setAmountAda] = useState("2");
  const [beneficiary, setBeneficiary] = useState("");
  const [startInput, setStartInput] = useState(() =>
    toLocalInput(new Date(Date.now() + 60_000)),
  );
  const [endInput, setEndInput] = useState(() =>
    toLocalInput(new Date(Date.now() + 10 * 60_000)),
  );
  const [recoveryInput, setRecoveryInput] = useState(() =>
    toLocalInput(new Date(Date.now() + 20 * 60_000)),
  );

  const contract = useMemo(
    () =>
      wallet
        ? new VestingContract({
            provider,
            network: NETWORK,
            networkId: 0,
            wallet,
          })
        : null,
    [provider, wallet],
  );

  const refreshLocks = useCallback(async () => {
    setLocksLoading(true);
    setLocksError("");
    try {
      setLocks(await fetchLocks(provider, SCRIPT_ADDRESS));
    } catch (e) {
      setLocksError(`Could not load locks: ${errorMessage(e)}`);
    } finally {
      setLocksLoading(false);
    }
  }, [provider]);

  useEffect(() => {
    setInstalled(BrowserWallet.getInstalledWallets());
    void refreshLocks();
  }, [refreshLocks]);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(t);
  }, []);

  // Validity lag (proven on preprod 11 Dec 2026): the ledger validates a
  // claim/cancel against the slot of its latest block, so a transaction
  // submitted right after building is rejected as in the future until the
  // next block lands (about 20 s on preprod). Wait 90 s after signing, then
  // submit the SAME transaction. Never rebuild to retry.
  useEffect(() => {
    if (!pendingSpend) return;
    if (waitLeft > 0) {
      const t = setTimeout(() => setWaitLeft((s) => s - 1), 1000);
      return () => clearTimeout(t);
    }
    let cancelled = false;
    (async () => {
      setStatus("Wait over. Submitting the same signed transaction...");
      try {
        await pendingSpend.built.submit();
        settleTrackedLock(
          pendingSpend.lockTx,
          pendingSpend.lockIndex,
          pendingSpend.built,
        );
        if (cancelled) return;
        setLastTx(pendingSpend.built.txHash);
        setStatus(
          pendingSpend.kind === "claim"
            ? "Claim submitted."
            : "Cancel submitted. The remainder was recovered to the locker.",
        );
        setPendingSpend(null);
        void refreshLocks();
      } catch (e) {
        if (cancelled) return;
        setError(`Submit failed: ${errorMessage(e)}`);
        setStatus("");
        setPendingSpend(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [pendingSpend, waitLeft, refreshLocks]);

  async function connect(walletId: string) {
    setError("");
    setStatus("");
    setBusy("connect");
    try {
      const w = await BrowserWallet.enable(walletId);
      provider.setWallet(w);
      const address = await w.getChangeAddress();
      const networkId = await w.getNetworkId();
      const pkh = resolvePaymentKeyHash(address);
      setWallet(w);
      setWalletName(walletId);
      setWalletAddress(address);
      setWalletPkh(pkh.toLowerCase());
      setWalletNetworkId(networkId);
      if (!beneficiary) setBeneficiary(address);
      if (networkId !== 0) {
        setError(
          "Wallet is not on a testnet (network id is not 0). Switch the wallet to Preprod before locking, claiming, or cancelling.",
        );
      }
      setStatus(`Connected to ${walletId}.`);
    } catch (e) {
      setError(`Could not connect wallet: ${errorMessage(e)}`);
    } finally {
      setBusy("");
    }
  }

  function disconnect() {
    provider.setWallet(null);
    setWallet(null);
    setWalletName("");
    setWalletAddress("");
    setWalletPkh("");
    setWalletNetworkId(null);
    setStatus("Disconnected.");
  }

  async function doLock() {
    if (!contract || !walletPkh) return;
    setError("");
    setStatus("");
    setLastTx("");
    setBusy("lock");
    try {
      if (!/^\d+(\.\d{1,6})?$/.test(amountAda.trim())) {
        throw new Error("Amount must be a number with at most 6 decimals.");
      }
      const lovelace = BigInt(
        Math.round(parseFloat(amountAda.trim()) * 1_000_000),
      );
      if (lovelace <= 0n) throw new Error("Amount must be greater than 0.");
      const beneficiaryHash = resolvePaymentKeyHash(beneficiary.trim());
      const startTime = new Date(startInput).getTime();
      const endTime = new Date(endInput).getTime();
      const recoveryTime = new Date(recoveryInput).getTime();
      if ([startTime, endTime, recoveryTime].some((t) => Number.isNaN(t))) {
        throw new Error("All three dates must be filled in.");
      }
      const datum = makeVestingDatum({
        beneficiaryHash,
        lockerHash: walletPkh,
        vesting: [{ policyId: "", assetName: "", total: lovelace }],
        startTime,
        endTime,
        recoveryTime,
      });
      setStatus("Building lock transaction...");
      const built = await contract.lock(datum);
      setStatus("Please sign the lock transaction in your wallet...");
      await built.sign();
      await built.submit();
      trackBuiltLock(built);
      setLastTx(built.txHash);
      setStatus(`Locked ${ada(lovelace)} tADA.`);
      void refreshLocks();
    } catch (e) {
      setError(`Lock failed: ${errorMessage(e)}`);
    } finally {
      setBusy("");
    }
  }

  async function doSpend(kind: "claim" | "cancel", lock: LockView) {
    if (!contract) return;
    setError("");
    setStatus("");
    setLastTx("");
    setBusy(kind);
    try {
      setStatus(`Building ${kind} transaction...`);
      const built =
        kind === "claim"
          ? await contract.claim(lock.utxo, lock.datum)
          : await contract.cancel(lock.utxo, lock.datum);
      setStatus(
        `Please sign the ${kind} transaction in your wallet. After signing, this page waits 90 seconds before submitting (preprod validity lag).`,
      );
      await built.sign();
      setPendingSpend({ kind, built, lockTx: lock.txHash, lockIndex: lock.outputIndex });
      setWaitLeft(WAIT_SECONDS);
      setStatus(
        `Signed. Waiting ${WAIT_SECONDS} s before submitting the same transaction...`,
      );
    } catch (e) {
      setError(`${kind === "claim" ? "Claim" : "Cancel"} failed: ${errorMessage(e)}`);
    } finally {
      setBusy("");
    }
  }

  const isWrongNetwork = walletNetworkId !== null && walletNetworkId !== 0;

  return (
    <main>
      <header>
        <h1>AdaVest</h1>
        <p>
          Lock team and advisor tokens on Cardano, release them linearly,
          claimable on-chain. No one can run with the funds early.
        </p>
        <p>
          Network: <strong>preprod</strong> (testnet, no real funds). Script
          address:{" "}
          <span className="mono">{SCRIPT_ADDRESS}</span>
        </p>
      </header>

      <section>
        <h2>Wallet</h2>
        {wallet ? (
          <>
            <p>
              Connected: <strong>{walletName}</strong>
              <br />
              Address: <span className="mono">{walletAddress}</span>
              <br />
              Payment key hash: <span className="mono">{walletPkh}</span>
              <br />
              Wallet network id: {walletNetworkId}
              {isWrongNetwork ? " (expected 0 for preprod)" : ""}
            </p>
            <button
              type="button"
              className="secondary"
              onClick={disconnect}
              disabled={busy !== "" || pendingSpend !== null}
            >
              Disconnect
            </button>
          </>
        ) : (
          <>
            <p>
              Connect a CIP-30 wallet on preprod (Eternl or Lace). No wallet
              is connected yet.
            </p>
            {installed.length === 0 ? (
              <p>
                No CIP-30 wallet detected in this browser. Install Eternl or
                Lace, switch it to Preprod, then reload this page.
              </p>
            ) : (
              installed.map((w) => (
                <button
                  key={w.id}
                  type="button"
                  onClick={() => void connect(w.id)}
                  disabled={busy !== ""}
                >
                  Connect {w.name}
                </button>
              ))
            )}
          </>
        )}
      </section>

      <section>
        <h2>Lock tokens</h2>
        <p>
          Locks tADA for one beneficiary. It vests linearly from start to
          end; after the recovery time the locker (you) can recover whatever
          is left unclaimed. Locking submits right away and needs no wait.
        </p>
        <label htmlFor="amount">Amount (tADA)</label>
        <input
          id="amount"
          inputMode="decimal"
          value={amountAda}
          onChange={(e) => setAmountAda(e.target.value)}
          disabled={!wallet || busy !== "" || pendingSpend !== null}
        />
        <label htmlFor="beneficiary">Beneficiary address (addr_test1...)</label>
        <input
          id="beneficiary"
          value={beneficiary}
          onChange={(e) => setBeneficiary(e.target.value)}
          disabled={!wallet || busy !== "" || pendingSpend !== null}
          placeholder="addr_test1..."
        />
        <div className="row">
          <div>
            <label htmlFor="start">Vesting start</label>
            <input
              id="start"
              type="datetime-local"
              value={startInput}
              onChange={(e) => setStartInput(e.target.value)}
              disabled={!wallet || busy !== "" || pendingSpend !== null}
            />
          </div>
          <div>
            <label htmlFor="end">Vesting end</label>
            <input
              id="end"
              type="datetime-local"
              value={endInput}
              onChange={(e) => setEndInput(e.target.value)}
              disabled={!wallet || busy !== "" || pendingSpend !== null}
            />
          </div>
          <div>
            <label htmlFor="recovery">Recovery time</label>
            <input
              id="recovery"
              type="datetime-local"
              value={recoveryInput}
              onChange={(e) => setRecoveryInput(e.target.value)}
              disabled={!wallet || busy !== "" || pendingSpend !== null}
            />
          </div>
        </div>
        <button
          type="button"
          onClick={() => void doLock()}
          disabled={
            !wallet ||
            isWrongNetwork ||
            busy !== "" ||
            pendingSpend !== null
          }
        >
          {busy === "lock" ? "Locking..." : "Lock"}
        </button>
        {!wallet && <p>Connect a wallet to lock.</p>}
      </section>

      <section>
        <h2>Active locks</h2>
        <button
          type="button"
          className="secondary"
          onClick={() => void refreshLocks()}
          disabled={locksLoading}
        >
          {locksLoading ? "Loading..." : "Refresh"}
        </button>
        {locksError && <p className="error">{locksError}</p>}
        {!locksLoading && locks.length === 0 && !locksError && (
          <p>
            {provider.hasIndexer
              ? "No live locks at the script address right now."
              : "No locks tracked in this browser yet. Locks you create here " +
                "appear here and can be claimed or cancelled from this page."}
          </p>
        )}
        {locks.map((lock) => {
          const d = lock.datum;
          const isBeneficiary =
            walletPkh !== "" &&
            walletPkh === d.beneficiary.hash.toLowerCase();
          const isLocker =
            walletPkh !== "" && walletPkh === d.locker.hash.toLowerCase();
          const canClaim =
            isBeneficiary &&
            now >= d.startTime &&
            lock.claimableLovelace > 0n;
          const canCancel = isLocker && now > d.recoveryTime;
          const phase =
            now < d.startTime
              ? "Not started"
              : now < d.endTime
                ? "Vesting"
                : now <= d.recoveryTime
                  ? "Fully vested"
                  : "Recoverable by locker";
          return (
            <div className="lock" key={`${lock.txHash}#${lock.outputIndex}`}>
              <dl>
                <dt>Lock tx</dt>
                <dd>
                  <a
                    href={`${EXPLORER}/transaction/${lock.txHash}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    <span className="mono">{shortHash(lock.txHash)}</span>
                  </a>
                </dd>
                <dt>Beneficiary</dt>
                <dd>
                  <span className="mono">{shortHash(d.beneficiary.hash)}</span>
                  {isBeneficiary ? " (you)" : ""}
                </dd>
                <dt>Locker</dt>
                <dd>
                  <span className="mono">{shortHash(d.locker.hash)}</span>
                  {isLocker ? " (you)" : ""}
                </dd>
                <dt>Schedule</dt>
                <dd>
                  {fmtTime(d.startTime)} to {fmtTime(d.endTime)}, recovery{" "}
                  {fmtTime(d.recoveryTime)} ({phase})
                </dd>
                <dt>Locked now</dt>
                <dd>{ada(lock.lovelaceLocked)} tADA</dd>
                <dt>Vested so far</dt>
                <dd>{ada(lock.vestedLovelace)} tADA</dd>
                <dt>Already claimed</dt>
                <dd>{ada(lock.claimedLovelace)} tADA</dd>
                <dt>Claimable now</dt>
                <dd>
                  <strong>{ada(lock.claimableLovelace)} tADA</strong>
                </dd>
                {lock.otherAssets.length > 0 && (
                  <>
                    <dt>Other assets</dt>
                    <dd>
                      {lock.otherAssets.map((a) => (
                        <span key={a.unit} className="mono">
                          {a.unit.slice(0, 16)}...:{" "}
                          {a.quantity.toString()}
                          <br />
                        </span>
                      ))}
                    </dd>
                  </>
                )}
              </dl>
              <button
                type="button"
                onClick={() => void doSpend("claim", lock)}
                disabled={
                  !canClaim || busy !== "" || pendingSpend !== null
                }
              >
                Claim
              </button>
              <button
                type="button"
                className="secondary"
                onClick={() => void doSpend("cancel", lock)}
                disabled={
                  !canCancel || busy !== "" || pendingSpend !== null
                }
              >
                Cancel
              </button>
              {!wallet && <p>Connect a wallet to claim or cancel.</p>}
              {wallet && !isBeneficiary && !isLocker && (
                <p>This lock is not yours to claim or cancel.</p>
              )}
              {wallet && isBeneficiary && !canClaim && (
                <p>
                  Claim unlocks after the vesting start, once something has
                  vested.
                </p>
              )}
              {wallet && isLocker && !canCancel && (
                <p>Cancel unlocks after the recovery time.</p>
              )}
            </div>
          );
        })}
      </section>

      {pendingSpend && (
        <p className="waiting">
          Transaction signed. Waiting {waitLeft} s before submitting (preprod
          validity lag). The same transaction will be submitted, do not close
          this tab.
        </p>
      )}
      {status && <p className="status">{status}</p>}
      {lastTx && (
        <p className="status">
          Transaction:{" "}
          <a
            href={`${EXPLORER}/transaction/${lastTx}`}
            target="_blank"
            rel="noreferrer"
          >
            <span className="mono">{lastTx}</span>
          </a>
        </p>
      )}
      {error && <p className="error">{error}</p>}

      <footer>
        <p>
          Validator: Plutus V3. Policy ID:{" "}
          <span className="mono">{POLICY_ID}</span>. Explorer:{" "}
          <a
            href={`${EXPLORER}/address/${SCRIPT_ADDRESS}`}
            target="_blank"
            rel="noreferrer"
          >
            script address on Cardanoscan
          </a>
          . Source:{" "}
          <a
            href="https://github.com/belski21-growl/adavest"
            target="_blank"
            rel="noreferrer"
          >
            belski21-growl/adavest
          </a>
          .
        </p>
      </footer>
    </main>
  );
}
