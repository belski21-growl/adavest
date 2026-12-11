#!/usr/bin/env bash
# AdaVest preprod deploy step 1 (READ-ONLY): derive the vesting script address
# + script hash (policy ID) from the bundled blueprint. No transaction is sent.
# Requires: just build already ran (blueprint/plutus.json exists), cardano-cli 11
# (era-prefixed subcommands: 'conway transaction policyid').
# Verified 11 Des 2026: cardano-cli policyid + address + Mesh serializePlutusScript
# + bech32 decode of the address all agree on the same script hash.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
BLUEPRINT="$ROOT/blueprint/plutus.json"
OUT="$ROOT/off-chain/validator.plutus"
CARDANO_CLI="${CARDANO_CLI:-$HOME/.yaci-cli/cardano-node/bin/cardano-cli}"
[ -f "$BLUEPRINT" ] || { echo "missing $BLUEPRINT (run just build first)"; exit 1; }
python3 - "$BLUEPRINT" "$OUT" <<'PYEOF'
import json, sys
b = json.load(open(sys.argv[1]))
spend = [v for v in b['validators'] if v['title'].endswith('.spend')][0]
raw = bytes.fromhex(spend['compiledCode'])
def hdr(n):
    if n < 24: return bytes([0x40+n])
    if n < 256: return bytes([0x58, n])
    if n < 65536: return bytes([0x59, n>>8, n&0xff])
    return bytes([0x5a, (n>>24)&0xff, (n>>16)&0xff, (n>>8)&0xff, n&0xff])
dbl = hdr(len(raw)) + raw
json.dump({'type': 'PlutusScriptV3', 'description': 'AdaVest linear vesting (spend)', 'cborHex': dbl.hex()}, open(sys.argv[2], 'w'))
print('validator: %s (%d hex chars)' % (spend['title'], len(spend['compiledCode'])))
PYEOF
SCRIPT_ADDRESS="$("$CARDANO_CLI" address build --payment-script-file "$OUT" --testnet-magic 1)"
POLICY_ID="$("$CARDANO_CLI" conway transaction policyid --script-file "$OUT")"
echo "SCRIPT_ADDRESS=$SCRIPT_ADDRESS"
echo "POLICY_ID=$POLICY_ID"
echo 'Put both in README.md (Tahap B, after the on-chain deploy is verified).'
