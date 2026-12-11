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
#
# Failure handling (fixed 11 Dec 2026): a failed lock/claim/cancel MUST stop
# the script with a non-zero exit. Three mechanisms guarantee it:
#   (a) `set -euo pipefail` makes a failing `npx ... | tee ...` pipeline
#       return the CLI exit code (pipefail), and `set -e` stops the script.
#       The old verdict claim that "tee swallows the exit code" was wrong
#       for the direct lock/claim/cancel modes: reproduced 11 Dec 2026, a
#       failing direct claim exits 1.
#   (b) The real hole was `full` mode: `R1="$(do_lock | awk ...)"` ran
#       do_lock as a non-last element of a pipeline inside a command
#       substitution, where bash ignores `set -e` for the whole function
#       body, so a failed lock still printed RECEIPT= and the script marched
#       on to claim against an empty receipt (reproduced 11 Dec 2026 with
#       LOCK_LOVELACE=notanumber). `full` now calls do_lock directly and
#       reads the receipt from $LAST_RECEIPT; no command substitution, no awk
#       pipe around a step that can fail.
#   (c) Each step captures its pipeline status explicitly with
#       `pipeline || cli_status=$?` (the `||` keeps `set -e` from firing
#       first, so the FAILED line always prints) and exits with the CLI
#       code, so propagation no longer depends on pipefail alone.
set -euo pipefail
cd "$(dirname "$0")/.."
export CARDANO_NETWORK=preprod
PKH="${DEPLOY_PKH:-2c5220f9d13aa62f31f39aa02f83f7a8f29d8347a8598ced0e6867a1}"
AMOUNT="${LOCK_LOVELACE:-2000000}"
LAST_RECEIPT=""
field() { awk -v k="$2" '$1 == k {print $2; exit}' "$1"; }
wait_until() { # =target POSIX ms, =label
  local now_ms delta
  now_ms="$(date +%s%3N)"
  delta=$(( ($1 - now_ms) / 1000 + 45 ))
  if [ "$delta" -gt 0 ]; then echo "waiting ${delta}s until $2 ..."; sleep "$delta"; fi
}
# Stop the script if the CLI step failed. Call with the status captured by
# `pipeline || cli_status=$?` right after the pipeline.
check_cli_status() { # =CLI exit code, =step name
  if [ "$1" -ne 0 ]; then echo "FAILED: $2 (exit $1)"; exit "$1"; fi
}
do_lock() {
  local ts receipt cli_status
  ts="$(date +%Y%m%d-%H%M%S)"
  receipt="preprod-demo-lock-$ts.log"
  cli_status=0
  npx tsx src/cli.ts lock "$PKH" "$PKH" "$AMOUNT" 2>&1 | tee "$receipt" || cli_status=$?
  check_cli_status "$cli_status" "lock"
  LAST_RECEIPT="$receipt"
  echo "RECEIPT=$receipt"
}
do_claim() { # =receipt
  local tx start end recovery cli_status
  tx="$(field "$1" 'tx:')"; start="$(field "$1" 'start:')"; end="$(field "$1" 'end:')"; recovery="$(field "$1" 'recovery:')"
  [ -n "$tx" ] && [ -n "$end" ] || { echo "cannot parse receipt $1"; exit 1; }
  wait_until "$end" 'end time (full claim)'
  cli_status=0
  npx tsx src/cli.ts claim "$tx" "$PKH" "$PKH" "$AMOUNT" "$start" "$end" "$recovery" 2>&1 | tee "${1%.log}-claim.log" || cli_status=$?
  check_cli_status "$cli_status" "claim"
}
do_cancel() { # =receipt
  local tx start end recovery cli_status
  tx="$(field "$1" 'tx:')"; start="$(field "$1" 'start:')"; end="$(field "$1" 'end:')"; recovery="$(field "$1" 'recovery:')"
  [ -n "$tx" ] && [ -n "$recovery" ] || { echo "cannot parse receipt $1"; exit 1; }
  wait_until "$recovery" 'recovery time (cancel)'
  cli_status=0
  npx tsx src/cli.ts cancel "$tx" "$PKH" "$PKH" "$AMOUNT" "$start" "$end" "$recovery" 2>&1 | tee "${1%.log}-cancel.log" || cli_status=$?
  check_cli_status "$cli_status" "cancel"
}
case "${1:-}" in
  lock) do_lock ;;
  claim) [ -n "${2:-}" ] || { echo 'usage: claim <receipt>'; exit 1; }; do_claim "$2" ;;
  cancel) [ -n "${2:-}" ] || { echo 'usage: cancel <receipt>'; exit 1; }; do_cancel "$2" ;;
  full)
    do_lock
    [ -n "$LAST_RECEIPT" ] || { echo 'FAILED: lock produced no receipt'; exit 1; }
    do_claim "$LAST_RECEIPT"
    do_lock
    [ -n "$LAST_RECEIPT" ] || { echo 'FAILED: lock produced no receipt'; exit 1; }
    do_cancel "$LAST_RECEIPT"
    echo 'DEMO DONE. Verify both tx hashes at https://preprod.cardanoscan.io'
    ;;
  *) echo 'usage: preprod-demo.sh lock|claim <receipt>|cancel <receipt>|full'; exit 1 ;;
esac
