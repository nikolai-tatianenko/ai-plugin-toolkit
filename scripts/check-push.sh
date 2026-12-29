#!/usr/bin/env bash
# Full local gate, run by the pre-push hook. Mirrors .github/workflows/ci.yml,
# which starts only by hand. Uses the current Node version, not the CI matrix.
set -euo pipefail
cd "$(dirname "$0")/.."

pnpm secrets:scan
pnpm licenses:audit
pnpm build
pnpm test

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
demo="$tmp/loom-demo"
bash examples/synthetic/demo.sh "$demo"
echo "Checking that a rerun is idempotent"
node apps/cli/dist/main.js --dir "$demo" ingest examples/synthetic/kickoff-conversation.json --json | grep '"existing": 1' >/dev/null
node apps/cli/dist/main.js --dir "$demo" generate --json | grep '"conflicts": 0' >/dev/null

pnpm eval
pnpm release:check --allow-pending=upstream,live,macos
if [ "$(uname)" = Darwin ]; then
  pnpm verify:release -- macos
fi
echo "All pre-push checks passed."
