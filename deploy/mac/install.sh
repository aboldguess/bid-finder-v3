#!/usr/bin/env bash
# One-time setup of hosted Bid Finder on a Mac mini (Apple Silicon or Intel,
# macOS 13 or later), reachable at your own address through Cloudflare Zero
# Trust with nothing opened on your router. Installs Homebrew, Node.js and
# cloudflared if needed, the web app, worker and nightly backup as services
# that start at boot (no one needs to sign in), outgoing email, the Cloudflare
# Tunnel with its DNS record, and an optional Cloudflare Access lock on /admin.
# Safe to run again: an existing /etc/bidfinder.env is kept.
#
# Run it as yourself, not with sudo (Homebrew refuses root); it asks for your
# password when it needs it:
#
#   cd ~/bid-finder-v3 && ./deploy/mac/install.sh --domain bids.example.co.uk --admin-email you@example.co.uk
#
# Options
#   --domain <name>        Your public address (asked for if not given)
#   -p, --port <n>         Port for Bid Finder (default: 3000, or the next free one if 3000
#                          is taken). Kept in /etc/bidfinder.env.
#   --admin-email <email>  Lock https://<domain>/admin with Cloudflare Access so only this
#                          address gets in (repeat, or separate with commas, for more people)
#   --public               Reachable from the internet (the default). With a Cloudflare token
#                          that is through the tunnel, and Bid Finder only listens on this Mac.
#                          Without one, it listens on every network interface, for your own
#                          port forwarding.
#   --lan                  Only other devices on your home network (no tunnel)
#   --localhost            Only this Mac (no tunnel)
#   --no-mail              Skip the email step
#   --no-tunnel            Skip the Cloudflare step (run deploy/cloudflare/tunnel.js later)
#   --no-power             Leave the Mac's sleep and power-failure settings alone
#
# Keys are asked for, or read from RESEND_API_KEY and CLOUDFLARE_API_TOKEN.
# Only the Resend key is stored (inside SMTP_URL in /etc/bidfinder.env).
set -euo pipefail

DOMAIN="" PORT_ARG="" MAIL=1 TUNNEL=1 POWER=1 REACH=public ADMIN_EMAILS=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --domain) DOMAIN="${2:-}"; shift 2 ;;
    --domain=*) DOMAIN="${1#*=}"; shift ;;
    --port|-port|-p) PORT_ARG="${2:-}"; shift 2 ;;
    --port=*|-port=*) PORT_ARG="${1#*=}"; shift ;;
    --admin-email) ADMIN_EMAILS="${ADMIN_EMAILS:+$ADMIN_EMAILS,}${2:-}"; shift 2 ;;
    --admin-email=*) ADMIN_EMAILS="${ADMIN_EMAILS:+$ADMIN_EMAILS,}${1#*=}"; shift ;;
    --public) REACH=public; shift ;;
    --lan) REACH=lan; TUNNEL=0; shift ;;
    --localhost|--local) REACH=localhost; TUNNEL=0; shift ;;
    --no-mail) MAIL=0; shift ;;
    --no-tunnel) TUNNEL=0; shift ;;
    --no-power) POWER=0; shift ;;
    -h|--help) sed -n '2,36p' "$0"; exit 0 ;;
    *) echo "Unknown option: $1 (try --help)" >&2; exit 1 ;;
  esac
done

[[ "$(uname)" == Darwin ]] || { echo "This installer is for macOS. On a Raspberry Pi or Linux use deploy/pi/install.sh." >&2; exit 1; }
[[ $EUID -ne 0 ]] || { echo "Run this as yourself, without sudo. It asks for your password when it needs it." >&2; exit 1; }
if [[ -n "$PORT_ARG" ]] && ! [[ "$PORT_ARG" =~ ^[0-9]+$ && "$PORT_ARG" -ge 1 && "$PORT_ARG" -le 65535 ]]; then
  echo "Port must be a number from 1 to 65535, got: $PORT_ARG" >&2; exit 1
fi

APP_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
# shellcheck source=../pi/reach.sh
. "$APP_DIR/deploy/pi/reach.sh"
RUN_USER="$(id -un)"
RUN_GROUP="$(id -gn)"
ENV_FILE=/etc/bidfinder.env
DATA_DIR=/usr/local/var/bidfinder
LOG_DIR=/usr/local/var/log/bidfinder
DAEMONS=/Library/LaunchDaemons
sudo -v  # ask for the password once, up front

echo "==> Homebrew"
if ! command -v brew >/dev/null; then
  for b in /opt/homebrew/bin/brew /usr/local/bin/brew; do [[ -x "$b" ]] && eval "$("$b" shellenv)" && break; done || true
fi
if ! command -v brew >/dev/null; then
  /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
  for b in /opt/homebrew/bin/brew /usr/local/bin/brew; do [[ -x "$b" ]] && eval "$("$b" shellenv)" && break; done || true
fi
BREW_PREFIX="$(brew --prefix)"
echo "    $BREW_PREFIX"

echo "==> Node.js 22 and cloudflared"
brew list node@22 >/dev/null 2>&1 || brew install node@22
NODE_BIN="$(brew --prefix node@22)/bin"
NODE="$NODE_BIN/node"
if [[ "$TUNNEL" == 1 ]]; then brew list cloudflared >/dev/null 2>&1 || brew install cloudflared; fi
# The services run with this PATH: Node for npm and scripts, Homebrew for rclone and cloudflared.
SERVICE_PATH="$NODE_BIN:$BREW_PREFIX/bin:/usr/bin:/bin:/usr/sbin:/sbin"
echo "    $("$NODE" --version)"

echo "==> Packages"
PATH="$NODE_BIN:$PATH" npm --prefix "$APP_DIR" ci --omit=dev --no-audit --no-fund

port_busy() { sudo lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1; }
ours_running() { sudo launchctl print system/com.bidfinder.web >/dev/null 2>&1; }

echo "==> Settings file $ENV_FILE"
HOST="$(reach_host "$REACH" "$TUNNEL")"
if [[ ! -f "$ENV_FILE" ]]; then
  [[ -n "$DOMAIN" ]] || read -rp "    Public address for Bid Finder (for example bids.example.co.uk): " DOMAIN
  DOMAIN="${DOMAIN#https://}"; DOMAIN="${DOMAIN%%/*}"
  [[ "$DOMAIN" =~ ^[A-Za-z0-9.-]+\.[A-Za-z]{2,}$ ]] || { echo "That does not look like a domain name: $DOMAIN" >&2; exit 1; }
  PORT="${PORT_ARG:-3000}"
  if [[ -z "$PORT_ARG" ]]; then
    while port_busy "$PORT"; do PORT=$((PORT + 1)); done
    [[ "$PORT" == 3000 ]] || echo "    Port 3000 is taken, so Bid Finder will use $PORT."
  elif port_busy "$PORT"; then
    echo "Port $PORT is already in use. Pick another with --port, or leave it out to find a free one." >&2; exit 1
  fi
  secret() { od -An -tx1 -N32 /dev/urandom | tr -d ' \n'; }
  tmp="$(mktemp)"
  sed -e "s|@DOMAIN@|$DOMAIN|g" -e "s|@PORT@|$PORT|" -e "s|@SESSION_SECRET@|$(secret)|" \
      -e "s|@SECRET_KEY@|$(secret)|" -e "s|@METRICS_TOKEN@|$(secret)|" \
      -e "s|^DATA_DIR=.*|DATA_DIR=$DATA_DIR|" -e "s|^HOST=.*|HOST=$HOST|" -e "s|^BASE_URL=.*|BASE_URL=$(reach_base_url "$REACH" "$DOMAIN" "$PORT")|" \
      -e "s|^# Localhost only:.*|# Who can reach it: 127.0.0.1 = this Mac only (the tunnel runs here), 0.0.0.0 = your network too.|" \
      -e "s|for the Pi,|for this Mac,|" -e "s|on this Pi|on this Mac|" -e "s|kept on the Pi|kept on this Mac|" \
      -e "s|sudo systemctl restart bidfinder-web bidfinder-worker|sudo launchctl kickstart -k system/com.bidfinder.web; sudo launchctl kickstart -k system/com.bidfinder.worker|" \
      "$APP_DIR/deploy/pi/bidfinder.env.example" > "$tmp"
  sudo install -m 640 -o root -g "$RUN_GROUP" "$tmp" "$ENV_FILE"
  rm -f "$tmp"
  echo "    Created it with new secrets. Keep a copy somewhere safe (not with the backups):"
  echo "      sudo cat $ENV_FILE"
else
  echo "    Already exists, keeping it."
  DOMAIN="$(env_domain "$ENV_FILE")"
  [[ -n "$PORT_ARG" ]] && sudo sed -i '' -E -e "s/^#? ?PORT=.*/PORT=$PORT_ARG/" -e "s|^(BASE_URL=http://[^:/]+):[0-9]+|\\1:$PORT_ARG|" "$ENV_FILE" && echo "    Port set to $PORT_ARG."
fi
PORT="$(sed -nE 's/^PORT=([0-9]+).*/\1/p' "$ENV_FILE" | tail -1)"
if ! ours_running && port_busy "$PORT"; then
  echo "Port $PORT is already used by another program. Re-run with --port <free port>." >&2; exit 1
fi
sudo mkdir -p "$DATA_DIR" "$LOG_DIR"
sudo chown "$RUN_USER:$RUN_GROUP" "$DATA_DIR" "$LOG_DIR"
sudo chmod 750 "$DATA_DIR"
# Rotate the logs: keep 7 old ones of up to 10 MB each, compressed.
printf '# Bid Finder logs (deploy/mac/install.sh)\n%s/*.log  %s:%s  640  7  10240  *  JG\n' "$LOG_DIR" "$RUN_USER" "$RUN_GROUP" \
  | sudo tee /etc/newsyslog.d/bidfinder.conf >/dev/null

if [[ "$MAIL" == 1 ]] && ! grep -q '^SMTP_URL=' "$ENV_FILE"; then
  echo "==> Email"
  echo "    A Mac on a home connection can't deliver email itself (home addresses are on spam"
  echo "    blocklists and most ISPs block port 25), so mail goes out through Resend."
  echo "    Free for 3,000 emails a month. Create a Full access key at https://resend.com/api-keys"
  echo "    Press Enter to skip; you can run deploy/pi/setup-mail.js later."
  RESEND_API_KEY="${RESEND_API_KEY:-}"
  [[ -n "$RESEND_API_KEY" ]] || { read -rsp "    Resend API key: " RESEND_API_KEY; echo; }
  if [[ -n "$RESEND_API_KEY" ]]; then
    [[ -n "${CLOUDFLARE_API_TOKEN:-}" ]] || { read -rsp "    Cloudflare API token (see deploy/mac/README.md; Enter to add the DNS records by hand): " CLOUDFLARE_API_TOKEN; echo; }
    sudo RESEND_API_KEY="$RESEND_API_KEY" CLOUDFLARE_API_TOKEN="${CLOUDFLARE_API_TOKEN:-}" \
      "$NODE" "$APP_DIR/deploy/pi/setup-mail.js" --domain "$DOMAIN" --env "$ENV_FILE" \
      || echo "    Email setup did not finish. Fix the problem above, then run it again (see deploy/mac/README.md)."
  else
    echo "    Skipped. Until email is set up, new customers cannot confirm their address or reset a password."
  fi
fi

echo "==> Services (launchd)"
for kind in web worker backup; do
  label="com.bidfinder.$kind"
  tmp="$(mktemp)"
  sed -e "s|@USER@|$RUN_USER|g" -e "s|@APP_DIR@|$APP_DIR|g" -e "s|@NODE@|$NODE|g" \
      -e "s|@PATH@|$SERVICE_PATH|g" -e "s|@LOG_DIR@|$LOG_DIR|g" "$APP_DIR/deploy/mac/$label.plist" > "$tmp"
  plutil -lint -s "$tmp"
  sudo install -m 644 -o root -g wheel "$tmp" "$DAEMONS/$label.plist"
  rm -f "$tmp"
  sudo launchctl bootout "system/$label" 2>/dev/null || true
  sudo launchctl bootstrap system "$DAEMONS/$label.plist"
done

if [[ "$POWER" == 1 ]]; then
  echo "==> Power settings: never sleep, start again by itself after a power cut"
  sudo pmset -a sleep 0 disksleep 0 autorestart 1 womp 1
  sudo pmset -a powernap 0 2>/dev/null || true
  if fdesetup isactive >/dev/null 2>&1; then
    echo "    Note: FileVault is on. After a power cut the Mac waits at the unlock screen and Bid Finder"
    echo "    stays down until someone types the password. See 'Power cuts' in deploy/mac/README.md."
  fi
fi

echo "==> Checking Bid Finder answers"
if ! BIDFINDER_ENV="$ENV_FILE" "$APP_DIR/deploy/pi/healthcheck.sh" 30 | sed 's/^/    /'; then
  echo "    Logs: tail -n 50 $LOG_DIR/web.log"
  exit 1
fi

if [[ "$TUNNEL" == 1 ]]; then
  echo "==> Cloudflare Zero Trust"
  if [[ -z "${CLOUDFLARE_API_TOKEN:-}" ]]; then
    echo "    One Cloudflare API token sets up the tunnel, its DNS record and the /admin lock."
    echo "    How to make one: deploy/mac/README.md, step 3. Press Enter to skip and do it later."
    read -rsp "    Cloudflare API token: " CLOUDFLARE_API_TOKEN; echo
  fi
  if [[ -n "$CLOUDFLARE_API_TOKEN" ]]; then
    set -- --domain "$DOMAIN" --port "$PORT" --install-service
    [[ -n "$ADMIN_EMAILS" ]] && set -- "$@" --admin-email "$ADMIN_EMAILS"
    PATH="$SERVICE_PATH" CLOUDFLARE_API_TOKEN="$CLOUDFLARE_API_TOKEN" "$NODE" "$APP_DIR/deploy/cloudflare/tunnel.js" "$@" \
      || echo "    The Cloudflare step did not finish. Fix the problem above, then run it again (deploy/mac/README.md)."
  else
    echo "    Skipped. Run it later with: CLOUDFLARE_API_TOKEN=... $NODE deploy/cloudflare/tunnel.js --domain $DOMAIN --install-service"
  fi
fi

echo
case "$REACH" in
  public) [[ "$TUNNEL" == 1 ]] && echo "Done. Bid Finder is at https://$DOMAIN (through the Cloudflare Tunnel)." \
                                || echo "Done. Bid Finder listens on port $PORT on every interface. Forward that port on your router to reach it from the internet." ;;
  lan) echo "Done. Bid Finder is on your home network at http://$(lan_ip):$PORT" ;;
  localhost) echo "Done. Bid Finder is on this Mac only, at http://127.0.0.1:$PORT" ;;
esac
echo "Next, create your administrator account:"
echo "  $APP_DIR/deploy/pi/bidfinder create-user you@example.com --org \"Your Company\" --admin"
