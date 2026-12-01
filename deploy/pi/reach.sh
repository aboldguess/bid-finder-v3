# Shared by the Pi and Mac installers: what HOST and BASE_URL to write for each
# --public / --lan / --localhost choice. Sourced, not run. Works in macOS's bash 3.2.

# This machine's address on the home network.
lan_ip() {
  local ip=""
  if [[ "$(uname -s)" == Darwin ]]; then
    ip="$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || true)"
  else
    ip="$(hostname -I 2>/dev/null | awk '{print $1}')"
  fi
  echo "${ip:-$(hostname)}"
}

# reach_host REACH TUNNEL: the interface Bid Finder listens on.
reach_host() {
  case "$1" in
    lan) echo 0.0.0.0 ;;
    localhost) echo 127.0.0.1 ;;
    *) [[ "$2" == 1 ]] && echo 127.0.0.1 || echo 0.0.0.0 ;;
  esac
}

# reach_base_url REACH DOMAIN PORT: the address people open, and that emails link to.
# LAN and localhost installs have no HTTPS in front, so their address is plain
# http:// with the port. That also switches secure-only cookies off, which would
# otherwise make signing in fail over http.
reach_base_url() {
  case "$1" in
    lan) echo "http://$(lan_ip):$3" ;;
    localhost) echo "http://127.0.0.1:$3" ;;
    *) echo "https://$2" ;;
  esac
}

# env_domain FILE: the domain an existing settings file was made for.
env_domain() {
  local d
  d="$(sed -nE 's|^# Domain: *([^ ]+).*|\1|p' "$1" 2>/dev/null | tail -1)"
  [[ -n "$d" ]] || d="$(sed -nE 's|^BASE_URL=https://([^/]+).*|\1|p' "$1" 2>/dev/null | tail -1)"
  echo "$d"
}
