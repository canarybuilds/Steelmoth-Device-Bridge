# Steelmoth Device Bridge (Steelmoth Official Plugin #2)

Standalone, zero-bloat companion plugin for [Steelmoth](https://github.com/canarybuilds/steelmoth) providing **isolated mobile app control** (Android emulator with LAN/Tailscale egress firewall, wiped spare physical Android phone over USB ADB, or macOS iOS Simulator) over **Streamable HTTP MCP (`2025-06-18`)**.

## Security Architecture

- **Curated 12-tool MCP surface:** Exposes only safe inspection (`device_status`, `device_list_apps`, `device_get_ui_tree`, `device_screenshot`), UI navigation (`device_tap`, `device_swipe`, `device_press_key`, `device_open_app`), and unconditionally approval-gated inputs (`device_type_text`, `device_open_url`, `device_clear_input`, `device_long_press` marked `alwaysAsk: true`). Dangerous primitives (`adb shell`, `install_apk`, `uninstall`, file push/pull) are never exposed.
- **Built-in Live Human Viewer (`/viewer`) + Human Takeover Lock:** Click **Take Control** before entering passwords, 2FA codes, or solving captchas — every agent MCP call and screenshot capture is immediately blocked until you click **Return Control**.
- **Blocked sensitive packages by default:** Refuses Google Play Store, Google Wallet/Pay, Package Installer, and OS Settings unless overridden.
- **LAN & Tailscale Egress Firewall (`scripts/firewall-init.sh`):** Drops outbound RFC1918 LAN, Tailscale CGNAT (`100.64.0.0/10`), link-local (`169.254.0.0/16`), and IPv6 traffic from the Android emulator container.
- **Per-device Bearer token isolation:** Supports 1-token-per-device mapping (`DEVICE_BRIDGE_TOKENS`) so Steelmoth's per-agent connector binding isolates separate agents to separate virtual or spare devices.

## Quick Start

```bash
curl -fsSL https://raw.githubusercontent.com/canarybuilds/Steelmoth-Device-Bridge/main/install.sh | bash
```

*(Or with a private repo via GitHub CLI:)*
```bash
gh api repos/canarybuilds/Steelmoth-Device-Bridge/contents/install.sh -H "Accept: application/vnd.github.raw" | bash
```

Then open **Steelmoth → Settings → Connections → Plugins**, select **Steelmoth Device Bridge**, paste the Bridge URL and Shared Secret, optionally attach it to one agent, and click **Install Plugin**.

## Running Gateway Tests

```bash
cd gateway
npm install
npm test
```
