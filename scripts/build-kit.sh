#!/usr/bin/env bash
# build-kit.sh — compile the mesh TypeScript kit (ts/) into the shipped
# ES modules (js/mesh/). Zero runtime dependencies; nacl-fast.js is vendored.
set -euo pipefail
cd "$(dirname "$0")/.."

mkdir -p js/mesh

# esbuild via bun's bundler, ESM output, minified, browser target.
bun build ts/wallet-kit/index.ts --format=esm --target=browser --minify --outfile=js/mesh/wallet-kit.js
bun build ts/executor.ts       --format=esm --target=browser --minify --outfile=js/mesh/executor.js
bun build ts/geek.ts           --format=esm --target=browser --minify --outfile=js/mesh/geek.js

# Also minify the vendored nacl once (idempotent).
if [ ! -f js/vendor/nacl-fast.min.js ]; then
  bun build js/vendor/nacl-fast.js --format=esm --target=browser --minify --outfile=js/vendor/nacl-fast.min.js
fi

ls -la js/mesh js/vendor
echo "build ok"

# tx module for tests/engine parity
bun build ts/stellar/tx.ts --format=esm --target=browser --minify --outfile=js/mesh/tx.js
