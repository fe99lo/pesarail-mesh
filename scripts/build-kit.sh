#!/usr/bin/env bash
# build-kit.sh — compile the mesh TypeScript kit (ts/) into the shipped
# ES modules (js/mesh/). Zero runtime dependencies; nacl-fast.js is vendored.
#
# SAFETY GATE (the "never break another leg" rule): the shipped js/mesh/
# modules are AHEAD of some TypeScript sources — js/mesh/executor.js carries
# buyInstant, sendAs, activateAccount, swapSmart, the pool lanes and the
# full preflight stack, while ts/executor.ts is still a shorter subset.
# Rebuilding executor.js from a stale source would DESTROY live features.
# The gate below refuses to overwrite a shipped module whose TS source
# lacks the shipped feature markers, and tells you what to do instead.
set -euo pipefail
cd "$(dirname "$0")/.."

mkdir -p js/mesh

feature_guard() {  # $1 = shipped js, $2 = ts source, $3 = required marker
  local js="js/mesh/$1" ts="$2" marker="$3"
  if [ -f "$js" ] && grep -q "$marker" "$js"; then
    if ! grep -q "$marker" "$ts"; then
      echo "SKIP: $js ships '$marker' but $ts does not — rebuilding would delete a live feature."
      echo "      Bring $ts to parity first (see the shipped module), then rerun."
      return 1
    fi
  fi
  return 0
}

if feature_guard executor.js ts/executor.ts "export async function swapSmart"; then
  bun build ts/executor.ts --format=esm --target=browser --minify --outfile=js/mesh/executor.js
fi
bun build ts/wallet-kit/index.ts --format=esm --target=browser --minify --outfile=js/mesh/wallet-kit.js
bun build ts/geek.ts             --format=esm --target=browser --minify --outfile=js/mesh/geek.js

# Also minify the vendored nacl once (idempotent).
if [ ! -f js/vendor/nacl-fast.min.js ]; then
  bun build js/vendor/nacl-fast.js --format=esm --target=browser --minify --outfile=js/vendor/nacl-fast.min.js
fi

ls -la js/mesh js/vendor
echo "build ok"

# tx module for tests/engine parity — ts/stellar/tx.ts is at FULL parity with
# the shipped artifact (verified by ts/tests/tx-parity.test.mjs: byte-identity
# for every legacy op + independent verification of the pool ops and the
# manageBuyOffer protocol fix), so this rebuild is safe.
bun build ts/stellar/tx.ts --format=esm --target=browser --minify --outfile=js/mesh/tx.js
