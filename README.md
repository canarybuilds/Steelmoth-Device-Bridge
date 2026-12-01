# Steelmoth Device Bridge

[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-22%2B-339933.svg)](https://nodejs.org/)
[![Docker](https://img.shields.io/badge/Docker-Compose%20v2-2496ED.svg)](https://docs.docker.com/compose/)
[![MCP](https://img.shields.io/badge/MCP-2025--06--18-6E56CF.svg)](https://modelcontextprotocol.io/)

Standalone, zero-bloat companion plugin for **Steelmoth** providing **isolated mobile app control** — via a clean Android emulator with a LAN/Tailscale egress firewall, a factory-wiped spare physical Android phone over USB ADB, or a macOS iOS Simulator — exposed over **Streamable HTTP MCP (`2025-06-18`)** with a built-in **Live Human Viewer** and **Human Takeover Lock**.

> **Zero core coupling:** Steelmoth never bundles Android/ADB binaries or emulator stacks. Install **Steelmoth Device Bridge** only on hosts where you want agents to inspect and navigate mobile apps inside an isolated sandbox.

---

## Table of Contents

- [Features & Security Architecture](#features--security-architecture)
- [Architecture Overview](#architecture-overview)
- [Prerequisites](#prerequisites)
- [Quick Start](#quick-start)
- [Connecting to Steelmoth](#connecting-to-steelmoth)
- [Configuration Reference](#configuration-reference)
- [Curated 12-Tool MCP Surface & HTTP Endpoints](#curated-12-tool-mcp-surface--http-endpoints)
- [Guides](#guides)
- [Troubleshooting & Operations](#troubleshooting--operations)
- [Development & Testing](#development--testing)
- [Contributing & License](#contributing--license)

---

## Features & Security Architecture

- **Curated 12-tool MCP surface:** Exposes only safe inspection, UI navigation, and unconditionally approval-gated inputs. Dangerous ADB primitives (`adb shell`, `install_apk`, `uninstall`, file push/pull, reboot) do not exist in the gateway.
- **Built-in Live Human Viewer (`/viewer`) + Human Takeover Lock:** Click **Take Control** before entering passwords, 2FA codes, or captchas — every agent MCP call and screenshot request is immediately blocked until you click **Return Control**.
- **Blocked sensitive packages by default:** Refuses Google Play Store, Google Wallet/Pay, Samsung Pay, Android/iOS System Settings, and Package Installer by default (`DEFAULT_BLOCKED_PACKAGES`).
- **Accessibility-tree first:** `device_get_ui_tree` returns a compact indexed list of visible interactive elements (labels, bounds, center coordinates) for fast, low-token navigation before falling back to screenshots (`FLAG_SECURE` banking/password screens render blank).
- **LAN & Tailscale egress firewall (`scripts/firewall-init.sh`):** Drops outbound RFC1918 LAN, Tailscale CGNAT (`100.64.0.0/10`), link-local metadata (`169.254.0.0/16`), and IPv6 traffic from the emulator subnet so mobile apps cannot probe your host or private network.
- **Per-device Bearer token isolation:** Map separate Bearer tokens to separate device serials (`DEVICE_BRIDGE_TOKENS`) so different Steelmoth agents can each be bound strictly to their own virtual or spare device.

---

## Architecture Overview

```text
Steelmoth Server (Bearer token scoped to default or per-agent device)
        │
        │  Loopback / Tailscale / LAN (HTTP/HTTPS, zero host ADB ports)
        ▼
┌────────────────────────────────────────────────────────────────────┐
│ device-gateway (:8095, Node.js 22, zero runtime npm dependencies)  │
│  • GET  /plugin.json         (Steelmoth Plugin Manifest)           │
│  • GET  /health              (Read-only status probe)              │
│  • POST /mcp, DELETE /mcp    (Curated 12-tool Streamable HTTP MCP) │
│  • GET  /viewer              (Live Human Viewer + Takeover Lock)   │
│  • POST /takeover            (Blocks all agent calls immediately)  │
└────────────────────────────────────────────────────────────────────┘
        │  Internal Docker subnet (172.31.240.0/24) or USB ADB
        ▼
┌────────────────────────────────────────────────────────────────────┐
│ Profile A: Isolated Android Emulator (KVM + egress firewall)       │
│ Profile B: Dedicated factory-wiped spare Android phone (USB ADB)   │
└────────────────────────────────────────────────────────────────────┘
```

---

## Prerequisites

- **Profile A (Isolated Android Emulator — default):** Linux host with **Docker Engine 24+**, **Docker Compose v2**, **`/dev/kvm`** hardware virtualization, and ~4 GB free RAM + 10 GB free disk.
- **Profile B (Spare Physical Android Phone — `--usb`):** Linux host with Docker + a **factory-wiped spare Android phone** with USB Debugging enabled (never connect your personal daily-driver phone!).

---

## Quick Start

### One-Liner Install (Recommended)

```bash
curl -fsSL https://raw.githubusercontent.com/canarybuilds/Steelmoth-Device-Bridge/main/install.sh | bash
```

Optional installer flags:

| Flag / Env | Description |
| --- | --- |
| `--yes` / `NONINTERACTIVE=1` | Accept defaults without prompting |
| `--usb` | Use Profile B (wiped spare physical Android phone over USB ADB) instead of the KVM emulator |
| `--dir <path>` | Install directory (default: `$HOME/steelmoth-device-bridge`) |
| `--port <port>` | Gateway HTTP port (default: `8095`) |
| `--tailscale` | Expose privately on your tailnet via Tailscale Serve (`https://<machine>.<tailnet>.ts.net:8095`, enabled automatically when Tailscale is signed in) |
| `--no-tailscale` | Keep loopback-only (`127.0.0.1`) even if Tailscale is active |

### Manual Setup (From Source)

```bash
git clone https://github.com/canarybuilds/Steelmoth-Device-Bridge.git
cd Steelmoth-Device-Bridge
./scripts/init-env.sh
# Apply emulator LAN/Tailscale egress firewall (Profile A):
./scripts/firewall-init.sh
docker compose up -d --build
curl -fsS http://127.0.0.1:8095/health
```

For Profile B (spare physical phone over USB):

```bash
docker compose -f docker-compose.usb.yml up -d --build
```

---

## Connecting to Steelmoth

1. Open **Steelmoth → Settings → Connections → Plugins**.
2. Select **Steelmoth Device Bridge**.
3. Paste your **Bridge URL** (e.g. `http://127.0.0.1:8095`) and **Shared Secret** (or an agent-specific token from `DEVICE_BRIDGE_TOKENS`).
4. Click **Detect**, optionally bind the plugin to a specific agent, and click **Install Plugin**.
5. Open `http://<bridge-host>:8095/viewer` whenever you want to watch the screen live or click **Take Control** to sign in manually.

---

## Configuration Reference

Settings live in `chmod 600 .env` (created by `./scripts/init-env.sh`). See [.env.example](.env.example).

| Variable | Default | Description |
| --- | --- | --- |
| `DEVICE_BRIDGE_PORT` | `8095` | HTTP listening port for `/mcp`, `/viewer`, `/health`, and `/plugin.json` |
| `DEVICE_BRIDGE_HOST_BIND` | `127.0.0.1` | Host interface binding (`127.0.0.1` local; exposed on tailnet via `scripts/tailscale-serve.sh`) |
| `DEVICE_BRIDGE_PUBLIC_URL` | *(auto via Tailscale)* | Tailnet URL advertised to Steelmoth for remote Live Viewer access (e.g. `https://server.tailnet.ts.net:8095`) |
| `DEVICE_BRIDGE_SHARED_SECRET` | *(generated)* | Default Bearer token for MCP and Live Viewer authentication |
| `DEVICE_BRIDGE_TOKENS` | *(empty)* | Optional per-device token map (`tokenA=emulator-5554,tokenB=emulator-5556`) |
| `ANDROID_SERIAL` | `android-emulator:5555` | Default ADB target serial when not overridden by a per-device token |
| `DEVICE_PACKAGE_ALLOWLIST` | *(empty)* | Optional comma-separated package allowlist (restricts `device_open_app` to only listed packages) |
| `ANDROID_EMULATOR_IMAGE` | `budtmo/docker-android:emulator_14.0` | Docker image for Profile A emulator |
| `EMULATOR_DEVICE` | `Samsung Galaxy S10` | Android AVD device profile |
| `EMULATOR_DATA_MB` | `4096` | Emulator userdata partition size in MiB |

---

## Curated 12-Tool MCP Surface & HTTP Endpoints

### MCP Tools (`POST /mcp`)

| Tier | Tool | Approval | Purpose |
| --- | --- | --- | --- |
| Read | `device_status` | Read-only | Device model, platform, screen size, active app, and Take Control lock state |
| Read | `device_list_apps` | Read-only | Lists installed user apps (excludes blocked payment/system packages) |
| Read | `device_get_ui_tree` | Read-only | Compact indexed list of visible interactive elements (bounds + center x/y) |
| Read | `device_screenshot` | Read-only | Compressed screen capture (respects Android `FLAG_SECURE`) |
| Navigate | `device_tap` | Standard | Taps `(x, y)` coordinates |
| Navigate | `device_swipe` | Standard | Swipes from `(startX, startY)` to `(endX, endY)` |
| Navigate | `device_press_key` | Standard | Presses `back`, `home`, `enter`, `tab`, `delete`, `volume_up`, or `volume_down` |
| Navigate | `device_open_app` | Standard | Launches an allowed package name or bundle ID |
| Input | `device_type_text` | **Always Ask** | Types plain text (max 500 chars) into the focused field |
| Input | `device_open_url` | **Always Ask** | Opens a public `https://` URL (blocks `http://`, LAN, Tailscale, `file://`) |
| Input | `device_clear_input` | **Always Ask** | Clears text in the currently focused input field |
| Input | `device_long_press` | **Always Ask** | Long-presses `(x, y)` for 400–3000 ms |

### HTTP Endpoints

| Method & Path | Auth | Description |
| --- | --- | --- |
| `GET /plugin.json` | Public | Steelmoth Runtime Plugin manifest |
| `GET /health` | Optional Bearer | Read-only device and gateway health check |
| `POST /mcp` / `DELETE /mcp` | Bearer | Streamable HTTP MCP (`2025-06-18`) endpoint |
| `GET /viewer` | Public shell | Live Human Viewer web UI (frames & input require Bearer auth) |
| `GET /viewer/frame` | Bearer | Live screenshot frame, dimensions, and takeover lock status |
| `POST /viewer/input` | Bearer | Owner direct tap, key, or text input from the Live Viewer |
| `POST /takeover` | Bearer | Toggles the Human Takeover Lock (blocks all agent MCP calls while active) |

---

## Guides

- **[Deployment Profiles & Multi-Device Guide](docs/setup-profiles.md)** — Profile A (KVM Android Emulator), Profile B (Wiped Spare USB Phone), and per-agent token isolation.
- **[Security, Firewall & Live Viewer Guide](docs/security-and-viewer.md)** — Blocked package defaults, `FLAG_SECURE`, Human Takeover Lock workflow, and iptables egress isolation.

---

## Troubleshooting & Operations

- **Check gateway health:** `curl -fsS http://127.0.0.1:8095/health`
- **View container logs:** `docker compose logs -f device-gateway android-emulator`
- **Verify KVM availability (Profile A):** `ls -l /dev/kvm` (emulator requires hardware virtualization; use `--usb` if `/dev/kvm` is unavailable)
- **Re-apply egress firewall after host reboot:** `./scripts/firewall-init.sh`
- **Update:** `git pull && docker compose up -d --build`

---

## Development & Testing

The MCP gateway (`gateway/`) has zero runtime npm dependencies and runs on Node.js 22+:

```bash
cd gateway
npm install
npm run typecheck
npm test
```

---

## Contributing & License

Contributions and bug reports are welcome — please read [CONTRIBUTING.md](CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) first.

Licensed under the [Apache License 2.0](LICENSE).
