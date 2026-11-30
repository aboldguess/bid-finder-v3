#!/usr/bin/env bash
# Pull the latest code and restart Bid Finder on a Mac mini (a few seconds'
# downtime). The database is upgraded automatically on start; a backup is taken first.
#
#   cd ~/bid-finder-v3 && ./deploy/mac/update.sh
set -euo pipefail
cd "$(dirname "$0")/../.."
NODE_BIN="$(brew --prefix node@22)/bin"
export PATH="$NODE_BIN:$(brew --prefix)/bin:$PATH"
echo "==> Backup"
node --env-file=/etc/bidfinder.env deploy/mac/with-env.js /bin/bash deploy/pi/backup.sh
echo "==> Code"
git pull --ff-only
npm ci --omit=dev --no-audit --no-fund
echo "==> Restart"
sudo launchctl kickstart -k system/com.bidfinder.worker
sudo launchctl kickstart -k system/com.bidfinder.web
deploy/pi/healthcheck.sh 30
