# Contributing to Steelmoth Device Bridge

Thank you for helping improve **Steelmoth Device Bridge**! Contributions, bug reports, device driver improvements, and security reviews are welcome.

---

## Development Setup

### Prerequisites
- Node.js 22+
- Docker Engine 24+ and Docker Compose v2 (for emulator/USB container testing)
- Bash (for `install.sh`, `scripts/init-env.sh`, and `scripts/firewall-init.sh`)

### Local Workflow

```bash
git clone https://github.com/canarybuilds/Steelmoth-Device-Bridge.git
cd Steelmoth-Device-Bridge/gateway
npm install
npm run typecheck
npm test
```

Verify shell scripts after any script edits:

```bash
bash -n install.sh scripts/init-env.sh scripts/firewall-init.sh
```

---

## Security & Architecture Guardrails

All pull requests must preserve these core invariants:

1. **Zero runtime npm dependencies** in `gateway/` — rely exclusively on Node.js 22+ built-in modules.
2. **Never expose raw shell/APK primitives** — `adb shell`, `install_apk`, `uninstall`, file push/pull, and `reboot` must never be added to `DEVICE_MCP_TOOLS`.
3. **Human Takeover Lock must fail closed** — while takeover mode is active, every agent `/mcp` tool call (including `device_screenshot` and `device_get_ui_tree`) must be refused immediately.
4. **Preserve blocked packages & URL restrictions** — keep payment/store/settings apps blocked by default and keep `device_open_url` limited to public `https://` URLs.
5. **No private data in commits** — never commit real ADB serials, Bearer tokens, private hostnames, or `.env` files.

---

## Submitting a Pull Request

1. Fork the repository and create a branch (`git checkout -b feat/my-improvement`).
2. Keep pure policy, parsing, and manifest logic in `gateway/src/policy-core.ts` with unit tests in `gateway/test/`.
3. Verify `npm run typecheck`, `npm test`, and `bash -n` on modified scripts all pass.
4. Open a pull request explaining the change, security considerations, and test results.
