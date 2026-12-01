#!/usr/bin/env bash
# Expose Steelmoth Device Bridge privately on your tailnet with Tailscale Serve:
#
#   scripts/tailscale-serve.sh enable --port 8095 [--env .env] [--usb] [--fallback-bind]
#   scripts/tailscale-serve.sh disable --port 8095 [--env .env]
#   scripts/tailscale-serve.sh status [--port 8095]
#
# Uses dedicated HTTPS port --https=PORT (e.g. https://<machine>.<tailnet>.ts.net:8095) so it
# never collides with Steelmoth's main Tailscale Serve config on port 443, and `disable` runs
# `tailscale serve --https=PORT off` (never `tailscale serve reset`).
set -euo pipefail

say() { printf '==> %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

usage() {
  cat >&2 <<'U'
Usage: scripts/tailscale-serve.sh <command>
  enable --port N [--env FILE] [--usb] [--fallback-bind]
      Serve http://127.0.0.1:N privately on your tailnet at https://<machine>.<tailnet>.ts.net:N
      (or bind the host's 100.x.y.z Tailscale IP when --fallback-bind is passed and operator
      privileges are not set yet). Writes DEVICE_BRIDGE_PUBLIC_URL into FILE if --env is given.
      Prints the Tailscale URL on stdout.
  disable [--port N] [--env FILE]
      Turn off Tailscale Serve for port N only (leaves port 443 and other services untouched).
  status [--port N]
      Show current Tailscale Serve status for port N.
U
}

require_tailscale() {
  command -v tailscale >/dev/null 2>&1 \
    || die "tailscale is not installed on this host"
}

read_ts_status_json() {
  tailscale status --json 2>/dev/null \
    || die "Tailscale is not running or signed in ('tailscale status --json' failed)"
}

extract_backend_state() {
  printf '%s' "$1" | sed -n 's/.*"BackendState"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1
}

extract_dns_name() {
  local name
  name="$(printf '%s' "$1" | tr '\n' ' ' | sed -n 's/.*"Self"[[:space:]]*:[[:space:]]*{[^}]*"DNSName"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)"
  if [ -z "$name" ]; then
    name="$(printf '%s' "$1" | sed -n 's/.*"DNSName"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)"
  fi
  printf '%s' "${name%.}"
}

extract_ts_ipv4() {
  local ip
  ip="$(tailscale ip -4 2>/dev/null | head -n 1 | tr -d '[:space:]' || true)"
  if [ -z "$ip" ]; then
    ip="$(printf '%s' "$1" | grep -Eo '100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.[0-9]{1,3}\.[0-9]{1,3}' | head -n 1 || true)"
  fi
  printf '%s' "$ip"
}

LAST_TS_OUT=""
run_tailscale() {
  local out rc
  set +e
  out="$(tailscale "$@" 2>&1)"
  rc=$?
  set -e
  LAST_TS_OUT="$out"
  if [ "$rc" -ne 0 ] || [ -n "$out" ]; then
    printf '%s\n' "$out" >&2
  fi
  return "$rc"
}

operator_error() {
  case "${LAST_TS_OUT:-}" in
    *[Oo]perator*) return 0 ;;
    *) return 1 ;;
  esac
}

try_ensure_operator() {
  local me="${USER:-$(id -un)}"
  say "Setting Tailscale operator to $me (tailscale set --operator=$me)"
  if command -v sudo >/dev/null 2>&1 && sudo -n tailscale set --operator="$me" </dev/null >/dev/null 2>&1; then
    return 0
  fi
  if [ "${NONINTERACTIVE:-0}" != "1" ] && [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ] && command -v pkexec >/dev/null 2>&1; then
    if pkexec tailscale set --operator="$me" </dev/null >/dev/null 2>&1; then
      return 0
    fi
  fi
  return 1
}

run_serve() {
  run_tailscale "$@" && return 0
  if operator_error; then
    if command -v sudo >/dev/null 2>&1 && sudo -n tailscale "$@" </dev/null >/dev/null 2>&1; then
      return 0
    fi
    if try_ensure_operator; then
      run_tailscale "$@"
      return $?
    fi
  fi
  return 1
}

serve_proxies_port() {
  local port="$1" out
  set +e
  out="$(tailscale serve status --json 2>/dev/null)"
  set -e
  [ -n "$out" ] || return 1
  printf '%s' "$out" | tr -d '[:space:]' | grep -Eq ":\"${port}\"[^}]*\"Proxy\":\"http://127\\.0\\.0\\.1:${port}\"|:${port}\":\\{\"Handlers\":\\{\"/\":\\{\"Proxy\":\"http://127\\.0\\.0\\.1:${port}\""
}

upsert_env_key() {
  local file="$1" key="$2" val="$3" mode
  [ -f "$file" ] || die "--env: no such file: $file"
  mode="$(stat -c '%a' "$file" 2>/dev/null || echo 600)"
  if grep -q "^${key}=" "$file"; then
    sed -i "s#^${key}=.*#${key}=${val}#" "$file"
  else
    printf '%s=%s\n' "$key" "$val" >> "$file"
  fi
  chmod "$mode" "$file"
}

remove_env_key() {
  local file="$1" key="$2" mode
  [ -f "$file" ] || return 0
  mode="$(stat -c '%a' "$file" 2>/dev/null || echo 600)"
  sed -i "/^${key}=/d" "$file"
  chmod "$mode" "$file"
}

cmd_enable() {
  local port="8095" env_file="" use_usb=0 fallback_bind=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --port) [ $# -ge 2 ] || die "--port needs a value"; port="$2"; shift 2 ;;
      --env) [ $# -ge 2 ] || die "--env needs a value"; env_file="$2"; shift 2 ;;
      --usb) use_usb=1; shift ;;
      --fallback-bind) fallback_bind=1; shift ;;
      -h|--help) usage; exit 0 ;;
      *) usage; die "unknown option: $1" ;;
    esac
  done
  case "$port" in ''|*[!0-9]*) die "--port must be a port number, got '$port'" ;; esac

  require_tailscale
  local json state dns ts_ip url
  json="$(read_ts_status_json)"
  state="$(extract_backend_state "$json")"
  [ "$state" = "Running" ] || die "Tailscale BackendState is '${state:-unknown}' (run 'tailscale up' first)"
  dns="$(extract_dns_name "$json")"
  ts_ip="$(extract_ts_ipv4 "$json")"
  [ -n "$dns" ] || [ -n "$ts_ip" ] || die "could not determine Tailscale DNS name or IPv4 address"

  if [ -n "$dns" ]; then
    url="https://${dns}:${port}"
    if serve_proxies_port "$port"; then
      say "Tailscale Serve already proxies ${url} -> http://127.0.0.1:${port}"
      if [ -n "$env_file" ]; then
        upsert_env_key "$env_file" "DEVICE_BRIDGE_PUBLIC_URL" "$url"
        remove_env_key "$env_file" "COMPOSE_FILE"
        rm -f "$(dirname "$env_file")/docker-compose.tailscale.yml" 2>/dev/null || true
      fi
      printf '%s\n' "$url"
      return 0
    fi

    say "Exposing Device Bridge on tailnet at ${url} (tailscale serve --bg --https=${port})"
    if run_serve serve --bg --https="$port" "http://127.0.0.1:$port"; then
      if [ -n "$env_file" ]; then
        upsert_env_key "$env_file" "DEVICE_BRIDGE_PUBLIC_URL" "$url"
        remove_env_key "$env_file" "COMPOSE_FILE"
        rm -f "$(dirname "$env_file")/docker-compose.tailscale.yml" 2>/dev/null || true
      fi
      printf '%s\n' "$url"
      return 0
    fi
  fi

  if [ "$fallback_bind" = "1" ] && [ -n "$ts_ip" ]; then
    local host_for_url="${dns:-$ts_ip}"
    url="http://${host_for_url}:${port}"
    say "Tailscale Serve requires operator privileges; falling back to tailnet-only interface bind (${ts_ip}:${port})"
    say "Tip: run 'sudo tailscale set --operator=${USER:-$(id -un)}' once to upgrade to HTTPS via Tailscale Serve."
    if [ -n "$env_file" ]; then
      local dir base_compose
      dir="$(dirname "$env_file")"
      base_compose="docker-compose.yml"
      [ "$use_usb" = "1" ] && base_compose="docker-compose.usb.yml"
      cat > "${dir}/docker-compose.tailscale.yml" <<EOF
services:
  device-gateway:
    ports:
      - "${ts_ip}:${port}:${port}"
EOF
      upsert_env_key "$env_file" "COMPOSE_FILE" "${base_compose}:docker-compose.tailscale.yml"
      upsert_env_key "$env_file" "DEVICE_BRIDGE_PUBLIC_URL" "$url"
    fi
    printf '%s\n' "$url"
    return 0
  fi

  die "could not configure Tailscale Serve for port ${port} (run 'sudo tailscale set --operator=${USER:-$(id -un)}' once and retry)"
}

cmd_disable() {
  local port="8095" env_file=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --port) [ $# -ge 2 ] || die "--port needs a value"; port="$2"; shift 2 ;;
      --env) [ $# -ge 2 ] || die "--env needs a value"; env_file="$2"; shift 2 ;;
      -h|--help) usage; exit 0 ;;
      *) usage; die "unknown option: $1" ;;
    esac
  done
  require_tailscale
  say "Turning off Tailscale Serve for port ${port} only"
  run_serve serve --https="$port" off || true
  if [ -n "$env_file" ] && [ -f "$env_file" ]; then
    upsert_env_key "$env_file" "DEVICE_BRIDGE_PUBLIC_URL" ""
    remove_env_key "$env_file" "COMPOSE_FILE"
    rm -f "$(dirname "$env_file")/docker-compose.tailscale.yml" 2>/dev/null || true
  fi
}

cmd_status() {
  local port="8095"
  while [ $# -gt 0 ]; do
    case "$1" in
      --port) [ $# -ge 2 ] || die "--port needs a value"; port="$2"; shift 2 ;;
      -h|--help) usage; exit 0 ;;
      *) usage; die "unknown option: $1" ;;
    esac
  done
  require_tailscale
  local json dns
  if json="$(tailscale status --json 2>/dev/null)"; then
    dns="$(extract_dns_name "$json")"
    if serve_proxies_port "$port" && [ -n "$dns" ]; then
      echo "Tailscale Serve (port ${port}): on -> https://${dns}:${port}"
    else
      echo "Tailscale Serve (port ${port}): off"
    fi
  else
    echo "Tailscale: not logged in"
  fi
}

case "${1:-}" in
  enable) shift; cmd_enable "$@" ;;
  disable) shift; cmd_disable "$@" ;;
  status) shift; cmd_status "$@" ;;
  -h|--help) usage; exit 0 ;;
  "") usage; exit 2 ;;
  *) usage; die "unknown command: $1" ;;
esac
