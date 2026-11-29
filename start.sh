#!/usr/bin/env bash
# Starts Job Hunter and opens it in the browser (macOS and Linux). Keep this window open while you use the app.
# Type "restart" (or "r") in this window to restart the server, "exit" (or "q") to stop it.
cd "$(dirname "$0")" || exit 1
# Lets the web page's "Restart server" button work: this script starts the server again.
export JOB_HUNTER_SUPERVISED=1
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js not found. Install it from https://nodejs.org (or: brew install node), then run this again."
  read -r -p "Press Enter to close" _
  exit 1
fi
node server.js --open
code=$?
# Exit code 75 = restart requested.
while [ "$code" -eq 75 ]; do
  node server.js
  code=$?
done
exit "$code"
