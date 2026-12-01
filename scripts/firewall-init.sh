#!/usr/bin/env bash
# Apply host egress firewall rules for the Steelmoth Device Bridge emulator Docker network.
# Mirrors Steelmoth's `steelmoth-computer-isolate` libvirt nwfilter:
#   - Allows DNS & public internet
#   - Allows intra-subnet ADB communication with device-gateway
#   - Drops all outbound RFC1918 LAN, Tailscale CGNAT (100.64.0.0/10), link-local (169.254.0.0/16),
#     and loopback traffic so apps inside the Android emulator cannot probe your host, NAS, or Tailnet.
set -euo pipefail

CHAIN="STEELMOTH-DEVICE-EGRESS"
SUBNET="${DEVICE_BRIDGE_SUBNET:-}"

DOCKER_CMD=(docker)
if command -v docker >/dev/null 2>&1 && ! docker info >/dev/null 2>&1; then
  if command -v sudo >/dev/null 2>&1 && sudo -n docker info >/dev/null 2>&1; then
    DOCKER_CMD=(sudo -n docker)
  fi
fi

if [ -z "$SUBNET" ] && command -v docker >/dev/null 2>&1; then
  EMU_CID="$("${DOCKER_CMD[@]}" compose ps -q android-emulator 2>/dev/null | head -n 1 || true)"
  if [ -n "$EMU_CID" ]; then
    NET_NAME="$("${DOCKER_CMD[@]}" inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{println $k}}{{end}}' "$EMU_CID" 2>/dev/null | head -n 1 | tr -d '[:space:]')"
    if [ -n "$NET_NAME" ]; then
      SUBNET="$("${DOCKER_CMD[@]}" network inspect -f '{{range .IPAM.Config}}{{.Subnet}}{{end}}' "$NET_NAME" 2>/dev/null | tr -d '[:space:]')"
    fi
  fi
fi

if [ -z "$SUBNET" ]; then
  echo "Note: could not determine emulator Docker subnet yet; skipping host iptables rule." >&2
  exit 0
fi

if ! command -v iptables >/dev/null 2>&1; then
  echo "Warning: iptables not found; skipping emulator LAN egress firewall." >&2
  exit 0
fi

IPT=(iptables)
if [ "$(id -u)" != "0" ]; then
  if [ "${NONINTERACTIVE:-0}" = "1" ] || [ ! -t 0 ]; then
    if command -v sudo >/dev/null 2>&1 && sudo -n iptables -L DOCKER-USER >/dev/null 2>&1; then
      IPT=(sudo -n iptables)
    else
      echo "Note: passwordless sudo is not configured for iptables; skipping host DOCKER-USER rule (run 'sudo ./scripts/firewall-init.sh' once to lock egress)." >&2
      exit 0
    fi
  else
    IPT=(sudo iptables)
  fi
fi

"${IPT[@]}" -N "$CHAIN" 2>/dev/null || "${IPT[@]}" -F "$CHAIN"

# Allow established/related + intra-subnet ADB communication with device-gateway
"${IPT[@]}" -A "$CHAIN" -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
"${IPT[@]}" -A "$CHAIN" -d "$SUBNET" -j ACCEPT

# Drop all private LAN, Tailscale CGNAT, and cloud/link-local metadata ranges
for cidr in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 169.254.0.0/16 127.0.0.0/8; do
  "${IPT[@]}" -A "$CHAIN" -d "$cidr" -j DROP
done

"${IPT[@]}" -A "$CHAIN" -j RETURN

if ! "${IPT[@]}" -C DOCKER-USER -s "$SUBNET" -j "$CHAIN" 2>/dev/null; then
  "${IPT[@]}" -I DOCKER-USER 1 -s "$SUBNET" -j "$CHAIN"
fi

echo "Applied Steelmoth Device Bridge LAN/Tailscale egress firewall for ${SUBNET}."
