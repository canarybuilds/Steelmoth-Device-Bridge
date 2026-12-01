# Deployment Profiles & Multi-Device Isolation

**Steelmoth Device Bridge** supports isolated virtual emulators and dedicated spare physical devices, plus 1-token-per-device scoping when multiple Steelmoth agents each need their own mobile sandbox.

---

## Profile A: Isolated Android Emulator (Default)

Best for most self-hosted Linux setups with `/dev/kvm` enabled.

### Architecture
- Runs `budtmo/docker-android:emulator_14.0` on a private IPv4-only Docker bridge (`172.31.240.0/24`, IPv6 disabled).
- Zero ADB ports are published to the host network — only `device-gateway` reaches `172.31.240.10:5555` inside the Docker bridge.
- `scripts/firewall-init.sh` installs a `DOCKER-USER` iptables chain (`STEELMOTH-DEVICE-EGRESS`) dropping all outbound traffic from `172.31.240.0/24` to RFC1918 LAN, Tailscale CGNAT (`100.64.0.0/10`), link-local (`169.254.0.0/16`), and loopback ranges.

### Setup

```bash
./scripts/init-env.sh
./scripts/firewall-init.sh
docker compose up -d --build
```

> **Reboot persistence:** Run `./scripts/firewall-init.sh` from a systemd oneshot service or after host restarts so the `DOCKER-USER` egress rules stay active across reboots.

---

## Profile B: Dedicated Wiped Spare Physical Android Phone (USB ADB)

Use when `/dev/kvm` is unavailable or when an app refuses to run inside an Android emulator.

> **Important safety rule:** Never plug in your personal daily-driver phone. Use only a **factory-wiped spare Android device** with zero banking apps, zero payment cards, and zero personal 2FA accounts.

### Setup

1. Factory-reset the spare Android phone, skip personal Google/backup sign-in, and enable **Developer Options → USB Debugging**.
2. Connect the phone over USB to the bridge host.
3. Start the USB Compose stack:
   ```bash
   ./scripts/init-env.sh
   docker compose -f docker-compose.usb.yml up -d --build
   ```
4. Accept the **Allow USB debugging** RSA prompt on the phone screen (check **Always allow from this computer**).
5. Verify `curl -fsS http://127.0.0.1:8095/health` reports the device connected.

---

## Multi-Device Per-Agent Token Isolation

To bind separate Steelmoth agents to separate devices without allowing cross-device access:

1. Set `DEVICE_BRIDGE_TOKENS` in `.env` as comma-separated `token=serial` pairs:
   ```bash
   DEVICE_BRIDGE_TOKENS=token-for-agent-alpha=172.31.240.10:5555,token-for-agent-beta=R58M12345AB
   ```
2. Restart `device-gateway` (`docker compose up -d`).
3. In **Steelmoth → Settings → Connections → Plugins**, create a plugin instance per agent using its respective token. Each Bearer token is pinned strictly to its mapped ADB serial.
