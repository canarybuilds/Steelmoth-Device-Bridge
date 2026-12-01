# Security Architecture & Live Human Viewer Guide

**Steelmoth Device Bridge** is designed around fail-closed least privilege so mobile automation never exposes sensitive host networks, payment apps, or owner credentials.

---

## 1. Curated 12-Tool Boundary

The gateway deliberately omits raw ADB execution primitives:
- **Never exposed:** `adb shell`, `adb install`, `adb uninstall`, `adb push`, `adb pull`, `adb reboot`, raw screencap stream dumps without lock checks.
- **Unconditionally gated (`alwaysAsk: true`):** `device_type_text`, `device_open_url`, `device_clear_input`, and `device_long_press` always prompt the human owner in Steelmoth before execution.
- **Public URL guard:** `device_open_url` only allows `https://` public hosts and rejects `http://`, `file://`, `localhost`, RFC1918 LAN IPs, `.local`, `.internal`, `.lan`, and `.ts.net` addresses.

---

## 2. Default Blocked Packages

`device_open_app` and `device_list_apps` block high-risk store, wallet, and OS settings packages by default:

- `com.android.vending` (Google Play Store)
- `com.google.android.apps.walletnfcrel` / `com.google.android.gms.tapandpay` (Google Wallet / Tap & Pay)
- `com.samsung.android.spay` (Samsung Pay)
- `com.android.settings` / `com.android.packageinstaller` (Android System Settings & Package Installer)
- `com.apple.Preferences` / `com.apple.Passbook` (iOS Settings & Apple Wallet)

To lock the device down even further to only specific apps, set `DEVICE_PACKAGE_ALLOWLIST` in `.env` (for example `DEVICE_PACKAGE_ALLOWLIST=com.example.reader,com.example.notes`).

---

## 3. Live Human Viewer & Human Takeover Lock

Open `http://<bridge-host>:8095/viewer` in your browser and enter your Bearer token (`DEVICE_BRIDGE_SHARED_SECRET` or per-device token).

### Safe Login & 2FA Workflow

1. When an app asks for a password, passkey, 2FA code, or captcha, **never** type your password into chat or let an agent enter it via `device_type_text`.
2. Open `/viewer` and click **Take Control** (`POST /takeover`).
3. While **Take Control** is active:
   - Every agent `POST /mcp` tool call — including `device_screenshot` and `device_get_ui_tree` — is immediately refused with a clear lock message.
   - You can tap, scroll, and enter credentials directly through the Live Viewer.
4. Once signed in, click **Return Control** so the agent can resume navigating the app.

> **Android `FLAG_SECURE`:** Banking and password fields marked `FLAG_SECURE` by Android automatically render blank in screenshots (`device_screenshot`) as an additional OS-level safeguard.
