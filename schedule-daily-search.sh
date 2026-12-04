#!/usr/bin/env bash
# Adds a daily cron job (macOS and Linux) that searches for new jobs (default 09:00).
# Usage: ./schedule-daily-search.sh [HH:MM]     Remove it: ./unschedule-daily-search.sh
cd "$(dirname "$0")" || exit 1
TIME_AT="${1:-09:00}"
if ! [[ "$TIME_AT" =~ ^([01]?[0-9]|2[0-3]):([0-5][0-9])$ ]]; then echo "Time must look like 09:00"; exit 1; fi
HOUR=$((10#${BASH_REMATCH[1]})); MIN=$((10#${BASH_REMATCH[2]}))
# Release archives carry their own Node.js in runtime/; otherwise take node from PATH.
if [ -f runtime/bin/node ]; then NODE="$PWD/runtime/bin/node"
else NODE="$(command -v node)" || { echo "Node.js not found in PATH."; exit 1; }
fi
DIR="$(pwd)"
MARK="# JobHunter Daily Search ($DIR)"
# cron has a short PATH: give it this one, so claude/codex are found too.
LINE="$MIN $HOUR * * * cd \"$DIR\" && PATH=\"$PATH\" \"$NODE\" search.js >/dev/null 2>&1 $MARK"
{ crontab -l 2>/dev/null | grep -vF "$MARK"; echo "$LINE"; } | crontab - || { echo "Failed to add the cron job."; exit 1; }
echo "Done: the search runs every day at $TIME_AT while the computer is on."
echo "Results appear in the app; log is in data/search.log"
