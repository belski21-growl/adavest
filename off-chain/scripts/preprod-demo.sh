#!/usr/bin/env bash
# AdaVest preprod demo via the MeshJS CLI (src/cli.ts) + Koios (no Blockfrost key).
# Wallet: off-chain/.env.local MNEMONIC (deploy wallet, box only, mode 600).
# Demo schedule is short by design (CLI defaults): start=now, end=now+10min,
# recovery=now+20min, so a full claim can be watched during the demo.
# The deploy wallet is BOTH locker and beneficiary (same payment key hash).
# Usage (run from off-chain/):
#   ./scripts/preprod-demo.sh lock              # lock 2 ADA, save receipt log
#   ./scripts/preprod-demo.sh claim <receipt>   # wait past end, claim in full
#   ./scripts/preprod-demo.sh cancel <receipt>  # wait past recovery, cancel
#   ./scripts/preprod-demo.sh full              # lock->claim, then lock->cancel
set -euo pipefail
cd "$(dirname "$0")/.."
export CARDANO_NETWORK=preprod
PKH="${DEPLOY_PKH:-2c5220f9d13aa62f31f39aa02f83f7a8f29d8347a8598ced0e6867a1}"
AMOUNT="${LOCK_LOVELACE:-2000000}"
field() { awk -v k="$2" '$1 == k {print $2; exit}' "$1"; }
wait_until() { # =target POSIX ms, =label
  local now_ms delta
  now_ms="$(date +%s%3N)"
  delta=$(( ($1 - now_ms) / 1000 + 45 ))
  if [ "$delta" -gt 0 ]; then echo "waiting ${delta}s until $2 ..."; sleep "$delta"; fi
}
do_lock() {
  local ts receipt
  ts="$(date +%Y%m%d-%H%M%S)"
  receipt="preprod-demo-lock-$ts.log"
  npx tsx src/cli.ts lock "$PKH" "$PKH" "$AMOUNT" 2>&1 | tee "$receipt"
  echo "RECEIPT=$receipt"
}
do_claim() { # =receipt
  local tx start end recovery
  tx="$(field "$1" 'tx:')"; start="$(field "$1" 'start:')"; end="$(field "$1" 'end:')"; recovery="$(field "$1" 'recovery:')"
  [ -n "$tx" ] && [ -n "$end" ] || { echo "cannot parse receipt $1"; exit 1; }
  wait_until "$end" 'end time (full claim)'
  npx tsx src/cli.ts claim "$tx" "$PKH" "$PKH" "$AMOUNT" "$start" "$end" "$recovery" 2>&1 | tee "${1%.log}-claim.log"
}
do_cancel() { # =receipt
  local tx start end recovery
  tx="$(field "$1" 'tx:')"; start="$(field "$1" 'start:')"; end="$(field "$1" 'end:')"; recovery="$(field "$1" 'recovery:')"
  [ -n "$tx" ] && [ -n "$recovery" ] || { echo "cannot parse receipt $1"; exit 1; }
  wait_until "$recovery" 'recovery time (cancel)'
  npx tsx src/cli.ts cancel "$tx" "$PKH" "$PKH" "$AMOUNT" "$start" "$end" "$recovery" 2>&1 | tee "${1%.log}-cancel.log"
}
case "${1:-}" in
  lock) do_lock ;;
  claim) [ -n "${2:-}" ] || { echo 'usage: claim <receipt>'; exit 1; }; do_claim "$2" ;;
  cancel) [ -n "${2:-}" ] || { echo 'usage: cancel <receipt>'; exit 1; }; do_cancel "$2" ;;
  full)
    R1="$(do_lock | awk -F= '/^RECEIPT=/ {print $2}')"
    do_claim "$R1"
    R2="$(do_lock | awk -F= '/^RECEIPT=/ {print $2}')"
    do_cancel "$R2"
    echo 'DEMO DONE. Verify both tx hashes at https://preprod.cardanoscan.io'
    ;;
  *) echo 'usage: preprod-demo.sh lock|claim <receipt>|cancel <receipt>|full'; exit 1 ;;
esac
