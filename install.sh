#!/usr/bin/env bash
# Steelmoth Device Bridge — One-Liner Installer for Steelmoth
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/canarybuilds/Steelmoth-Device-Bridge/main/install.sh | bash
#
# Usage (via GitHub CLI):
#   gh api repos/canarybuilds/Steelmoth-Device-Bridge/contents/install.sh -H "Accept: application/vnd.github.raw" | bash
#
# Flags:
#   --yes | NONINTERACTIVE=1    Accept defaults
#   --usb                       Use wiped spare physical Android phone over USB (Profile B)
#   --dir <path>                Install directory (default: $HOME/steelmoth-device-bridge)
#   --port <port>               Bridge HTTP port (default: 8095)
#   --tailscale                 Expose privately on Tailscale (enabled automatically when Tailscale is signed in)
#   --no-tailscale              Keep loopback-only (127.0.0.1) even if Tailscale is active

set -euo pipefail

REPO_SLUG="${STEELMOTH_DEVICE_BRIDGE_REPO:-canarybuilds/Steelmoth-Device-Bridge}"
REPO_URL="${STEELMOTH_DEVICE_BRIDGE_URL:-https://github.com/${REPO_SLUG}.git}"
INSTALL_DIR="${INSTALL_DIR:-$HOME/steelmoth-device-bridge}"
NONINTERACTIVE="${NONINTERACTIVE:-0}"
USE_USB=0
EXPLICIT_DIR=0
USE_TAILSCALE="${DEVICE_BRIDGE_TAILSCALE:-auto}"
BRIDGE_PORT_ARG="${DEVICE_BRIDGE_PORT:-8095}"

while [ $# -gt 0 ]; do
  case "$1" in
    -y|--yes) NONINTERACTIVE=1; shift ;;
    --usb) USE_USB=1; shift ;;
    --tailscale) USE_TAILSCALE=1; shift ;;
    --no-tailscale) USE_TAILSCALE=0; shift ;;
    --dir) INSTALL_DIR="$2"; EXPLICIT_DIR=1; shift 2 ;;
    --port) BRIDGE_PORT_ARG="$2"; shift 2 ;;
    -h|--help) sed -n '2,17p' "$0"; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

echo ""
echo "================================================================"
echo "  Steelmoth Device Bridge — Isolated Mobile App Control Plugin"
echo "================================================================"
echo ""

if ! command -v docker >/dev/null 2>&1; then
  echo "Error: Docker is required. Install Docker first: https://docs.docker.com/engine/install/" >&2
  exit 1
fi
DOCKER_CMD=(docker)
if ! docker info >/dev/null 2>&1; then
  if command -v sudo >/dev/null 2>&1 && sudo -n docker info >/dev/null 2>&1; then
    DOCKER_CMD=(sudo -n docker)
  elif [ "$NONINTERACTIVE" != "1" ] && command -v sudo >/dev/null 2>&1 && sudo docker info >/dev/null 2>&1; then
    DOCKER_CMD=(sudo docker)
  else
    echo "Error: cannot connect to Docker daemon." >&2
    exit 1
  fi
fi

if [ "$USE_USB" = "0" ] && [ ! -e /dev/kvm ]; then
  echo "Warning: /dev/kvm was not detected. An Android emulator needs KVM hardware acceleration; consider --usb with a wiped spare phone or enable virtualization." >&2
fi

if [ "$EXPLICIT_DIR" = "0" ] && [ -f "./docker-compose.yml" ] && [ -d "./gateway" ] && [ "${INSTALL_DIR}" = "$HOME/steelmoth-device-bridge" ]; then
  TARGET_DIR="$(pwd)"
else
  TARGET_DIR="${INSTALL_DIR}"
  if [ -d "${TARGET_DIR}/.git" ]; then
    echo "STEP: Updating existing Steelmoth Device Bridge checkout…"
    git -C "${TARGET_DIR}" fetch origin main >/dev/null 2>&1 && git -C "${TARGET_DIR}" pull --ff-only || true
  elif [ ! -f "${TARGET_DIR}/docker-compose.yml" ]; then
    if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
      gh repo clone "${REPO_SLUG}" "${TARGET_DIR}"
    else
      git clone "${REPO_URL}" "${TARGET_DIR}"
    fi
  fi
fi

cd "${TARGET_DIR}"
OVERRIDE_BRIDGE_PORT="${BRIDGE_PORT_ARG}" bash ./scripts/init-env.sh
chmod +x ./scripts/firewall-init.sh ./scripts/init-env.sh
[ -f ./scripts/tailscale-serve.sh ] && chmod +x ./scripts/tailscale-serve.sh

PORT_FINAL="$(grep -E '^DEVICE_BRIDGE_PORT=' .env | head -n1 | cut -d= -f2- | tr -d '[:space:]')"
PORT_FINAL="${PORT_FINAL:-8095}"
SECRET_FINAL="$(grep -E '^DEVICE_BRIDGE_SHARED_SECRET=' .env | head -n1 | cut -d= -f2- | tr -d '[:space:]')"

TS_PUBLIC_URL=""
if [ "$USE_TAILSCALE" != "0" ] && [ -f ./scripts/tailscale-serve.sh ] && command -v tailscale >/dev/null 2>&1; then
  if tailscale status --json 2>/dev/null | grep -q '"BackendState"[[:space:]]*:[[:space:]]*"Running"'; then
    echo "STEP: Configuring private Tailscale address for remote access…"
    TS_ARGS=(enable --port "$PORT_FINAL" --env .env --fallback-bind)
    [ "$USE_USB" = "1" ] && TS_ARGS+=(--usb)
    TS_PUBLIC_URL="$(NONINTERACTIVE="$NONINTERACTIVE" bash ./scripts/tailscale-serve.sh "${TS_ARGS[@]}" || true)"
  elif [ "$USE_TAILSCALE" = "1" ]; then
    echo "Warning: Tailscale is not signed in ('tailscale up'); keeping loopback address only." >&2
  fi
fi

echo "STEP: Building and starting Device Bridge containers…"
if grep -q '^COMPOSE_FILE=' .env 2>/dev/null; then
  "${DOCKER_CMD[@]}" compose up -d --build
elif [ "$USE_USB" = "1" ]; then
  "${DOCKER_CMD[@]}" compose -f docker-compose.usb.yml up -d --build
else
  "${DOCKER_CMD[@]}" compose up -d --build
fi

if [ "$USE_USB" = "0" ]; then
  NONINTERACTIVE="$NONINTERACTIVE" bash ./scripts/firewall-init.sh || true
fi

if [ -z "$TS_PUBLIC_URL" ]; then
  TS_PUBLIC_URL="$(grep -E '^DEVICE_BRIDGE_PUBLIC_URL=' .env 2>/dev/null | head -n1 | cut -d= -f2- | tr -d '[:space:]' || true)"
fi

echo ""
echo "================================================================"
echo "  Steelmoth Device Bridge is RUNNING!"
echo "================================================================"
echo ""
echo "  Local URL:      http://127.0.0.1:${PORT_FINAL}"
if [ -n "$TS_PUBLIC_URL" ]; then
  echo "  Tailscale URL:  ${TS_PUBLIC_URL}"
  echo "  Live Viewer:    ${TS_PUBLIC_URL}/viewer"
else
  echo "  Live Viewer:    http://127.0.0.1:${PORT_FINAL}/viewer"
fi
echo "  MCP Endpoint:   http://127.0.0.1:${PORT_FINAL}/mcp"
echo "  Shared Secret:  ${SECRET_FINAL}"
echo ""
echo "  Next steps in Steelmoth UI:"
echo "    1. Open Steelmoth -> Settings -> Connections -> Plugins"
echo "    2. Find 'Steelmoth Device Bridge' and click 'Connect' (or paste the Tailscale URL"
echo "       & Shared Secret if connecting from another Steelmoth server)."
echo ""
