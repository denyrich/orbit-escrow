#!/usr/bin/env bash
# Build + deploy OrbitEscrow to Stellar testnet and write deployment.json.
#
# Prerequisites: Rust + wasm32v1-none target, Stellar CLI (build only),
# Node >= 20, and a funded testnet key whose secret lives in a mode-600 file:
#   node cli/orbit.mjs keygen --out ~/.orbit-payer.secret
#   node cli/orbit.mjs fund --secret-file ~/.orbit-payer.secret
#
# Deployment itself runs through the JS SDK (scripts/deploy.mjs) so the
# secret never leaves its mode-600 file and no CLI identity store is needed.
#
# Usage: ORBIT_SECRET_FILE=~/.orbit-payer.secret ./scripts/deploy-testnet.sh
set -euo pipefail
cd "$(dirname "$0")/.."

SECRET_FILE="${ORBIT_SECRET_FILE:-$HOME/.stellar-full-orbit-secret}"
if [[ ! -f "$SECRET_FILE" ]]; then
  echo "secret file not found: $SECRET_FILE (set ORBIT_SECRET_FILE)" >&2
  exit 1
fi
export ORBIT_SECRET_FILE="$SECRET_FILE"

export PATH="$HOME/.cargo/bin:$HOME/.local/bin:$PATH"

echo "==> cargo test" >&2
cargo test --quiet

echo "==> stellar contract build" >&2
stellar contract build
ls -l target/wasm32v1-none/release/orbit_escrow.wasm >&2

echo "==> deploy to testnet (JS SDK)" >&2
node scripts/deploy.mjs
