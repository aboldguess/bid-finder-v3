#!/usr/bin/env bash
# Checks Bid Finder is the thing answering on its port.
# Reads PORT from /etc/bidfinder.env (3000 if unset). Waits up to $1 seconds (default 20).
# Exit 0 = Bid Finder answered. Exit 1 = nothing answered, or another app holds the port.
set -uo pipefail
port=$(sed -nE 's/^[[:space:]]*PORT[[:space:]]*=[[:space:]]*([0-9]+).*/\1/p' "${BIDFINDER_ENV:-/etc/bidfinder.env}" 2>/dev/null | tail -1)
port=${port:-3000}
url="http://127.0.0.1:$port/readyz"
body=""
for _ in $(seq 1 "${1:-20}"); do
  body=$(curl -sS --max-time 3 "$url" 2>/dev/null) || body=""
  # Bid Finder's readiness check answers {"ok":true,"version":"..."}.
  [[ "$body" == *'"ok":true'*'"version"'* ]] && { echo "OK: Bid Finder is up on port $port."; exit 0; }
  sleep 1
done
if [[ "$(uname)" == Darwin ]]; then
  logs() { echo "tail -n 50 /usr/local/var/log/bidfinder/$1.log"; }
  holder="sudo lsof -nP -iTCP:$port -sTCP:LISTEN"
else
  logs() { echo "journalctl -u bidfinder-$1 -n 50 --no-pager"; }
  holder="sudo ss -ltnp | grep ':$port '"
fi
if [[ "$body" == *'scheduler stalled'* ]]; then
  echo "The web app is up on port $port, but the worker has stopped. See: $(logs worker)"
elif [[ -n "$body" ]]; then
  echo "Port $port is answered by a different app, not Bid Finder."
  echo "  See what holds it:  $holder"
  echo "  Then stop that app, or set PORT to a free port in /etc/bidfinder.env, restart Bid Finder,"
  echo "  and run deploy/cloudflare/tunnel.js again to point the tunnel at the new port."
else
  echo "Nothing answered on port $port."
fi
echo "  Web app log:  $(logs web)"
exit 1
