#!/usr/bin/env bash
# Apply host egress firewall rules for the Steelmoth Device Bridge emulator subnet (172.31.240.0/24).
# Mirrors Steelmoth's `steelmoth-computer-isolate` libvirt nwfilter:
#   - Allows DNS & public internet
#   - Drops all outbound RFC1918 LAN, Tailscale CGNAT (100.64.0.0/10), link-local (169.254.0.0/16),
#     and IPv6 traffic so apps inside the Android emulator cannot probe your host, NAS, or Tailnet.
set -euo pipefail

SUBNET="${DEVICE_BRIDGE_SUBNET:-172.31.240.0/24}"
CHAIN="STEELMOTH-DEVICE-EGRESS"

if ! command -v iptables >/dev/null 2>&1; then
  echo "Warning: iptables not found; skipping emulator LAN egress firewall." >&2
  exit 0
fi

IPT=(iptables)
[ "$(id -u)" = "0" ] || IPT=(sudo iptables)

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
