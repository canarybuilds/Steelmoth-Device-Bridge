# Security Policy

## Supported Versions

Security updates are applied to the latest release on the `main` branch.

---

## Reporting a Vulnerability

**Please do not open public GitHub issues for security vulnerabilities.**

Use GitHub's private **Security Advisories** workflow (**Security → Advisories → Report a vulnerability**) on this repository and include:

- A description of the issue and affected component (MCP gateway, Live Viewer, ADB driver, or egress firewall)
- Steps to reproduce or proof of concept
- Suggested mitigation, if known

We aim to acknowledge reports within 48 hours.

---

## Security Model Highlights

- **Curated 12-tool surface:** No `adb shell`, APK install/uninstall, or file transfer primitives exist.
- **Human Takeover Lock:** Blocks all agent MCP calls and screen reads while the owner enters passwords, 2FA codes, or captchas in `/viewer`.
- **Network isolation:** Emulator containers run on an IPv4-only Docker subnet (`172.31.240.0/24`) with `scripts/firewall-init.sh` blocking RFC1918 LAN, Tailscale CGNAT (`100.64.0.0/10`), and link-local ranges.
- **Never connect personal devices:** Profile B (`--usb`) is strictly intended for factory-wiped spare devices without banking, payment, or personal 2FA accounts.

---

## Public Issue Hygiene

Before posting logs in public issues, remove `DEVICE_BRIDGE_SHARED_SECRET`, `DEVICE_BRIDGE_TOKENS`, device serial numbers, and private hostnames/IPs.
