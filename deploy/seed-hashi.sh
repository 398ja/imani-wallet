#!/usr/bin/env bash
# Load the test mint's preload keyset private keys into the dev HashiCorp Vault
# (hashicorp-vault-local, KV v2 mount `cashu`) at the exact paths the vault
# database's t_key.vault_path names. The dev vault is in memory, so this runs
# after every start; deploy/up.sh calls it. Idempotent.
set -euo pipefail
PRELOAD="${PRELOAD:-$(cd "$(dirname "$0")/../.." && pwd)/imani-deploy/config/test/preload-test-data.json}"
H="${HASHI_CONTAINER:-hashicorp-vault-local}"
v() { docker exec -e VAULT_ADDR=http://127.0.0.1:8200 -e VAULT_TOKEN=dev-root-token "$H" vault "$@"; }

for _ in $(seq 1 30); do v status >/dev/null 2>&1 && break; sleep 1; done
v secrets list | grep -q '^cashu/' || v secrets enable -path=cashu kv-v2 >/dev/null

declare -A path
while IFS='|' read -r amount p; do path[$amount]="$p"; done < <(
  docker exec mint-db-test psql -U postgres -d imani_vault -tAc "select amount, vault_path from t_key")

n=0
while IFS=' ' read -r amount priv; do
  p="${path[$amount]:-}"; [ -z "$p" ] && continue
  # Both with and without the mount prefix: clients disagree on whether
  # vault_path includes it.
  v kv put -mount=cashu "${p#cashu/}" private_key="$priv" >/dev/null
  v kv put -mount=cashu "$p" private_key="$priv" >/dev/null
  n=$((n+1))
done < <(python3 -c "import json;[print(k['amount'],k['privateKeyHex']) for k in json.load(open('$PRELOAD'))['keys']]")
echo "hashi: seeded $n of ${#path[@]} keys"
[ "$n" -eq "${#path[@]}" ] || { echo "hashi: the vault holds keys the preload file does not; the mint will fail to sign them" >&2; exit 1; }
