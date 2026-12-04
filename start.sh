#!/usr/bin/env bash
# Starts Job Hunter and opens it in the browser (macOS and Linux). Keep this window open while you use the app.
# Type "restart" (or "r") in this window to restart the server, "exit" (or "q") to stop it.
cd "$(dirname "$0")" || exit 1
# Lets the web page's "Restart server" button work: this script starts the server again.
export JOB_HUNTER_SUPERVISED=1
# Release archives carry their own Node.js in runtime/; a git clone uses the Node.js installed on this computer.
if [ -f runtime/bin/node ]; then
  chmod +x runtime/bin/node 2>/dev/null
  NODE="$PWD/runtime/bin/node"
  # macOS quarantines unpacked downloads; clear that if the bundled node does not start.
  "$NODE" -v >/dev/null 2>&1 || xattr -dr com.apple.quarantine "$PWD/runtime" 2>/dev/null || true
else
  NODE=node
  if ! command -v node >/dev/null 2>&1; then
    echo "Node.js not found. Install it from https://nodejs.org (or: brew install node), then run this again."
    read -r -p "Press Enter to close" _
    exit 1
  fi
fi
# First run on Node.js 20+: adds the optional form-filling engine (Playwright, no browser download).
# Release archives already have it. A failure (offline, no npm) never blocks the start.
if [ ! -d node_modules/playwright-core ] && command -v npm >/dev/null 2>&1 \
  && "$NODE" -e "process.exit(+process.versions.node.split('.')[0]>=20?0:1)" >/dev/null 2>&1; then
  echo "Installing the form-filling engine (one time, ~8 MB)..."
  # npm exits 0 when an optional package fails to install, so check the folder too.
  npm install --omit=dev --no-audit --no-fund --no-package-lock --loglevel=error >/dev/null 2>&1
  [ -d node_modules/playwright-core ] || echo "Could not install it; forms will be filled by the built-in engine."
fi
"$NODE" server.js --open
code=$?
# Exit code 75 = restart requested.
while [ "$code" -eq 75 ]; do
  "$NODE" server.js
  code=$?
done
exit "$code"
