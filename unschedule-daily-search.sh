#!/usr/bin/env bash
# Removes the daily cron job added by schedule-daily-search.sh.
cd "$(dirname "$0")" || exit 1
MARK="# JobHunter Daily Search ($(pwd))"
crontab -l 2>/dev/null | grep -vF "$MARK" | crontab - && echo "Removed."
