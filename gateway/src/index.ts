import { AdbDeviceDriver } from './adb-driver.js';
import { normalizePublicBridgeUrl, parseDeviceTokensEnv } from './policy-core.js';
import { createDeviceBridgeServer } from './server.js';

const port = Number(process.env.DEVICE_BRIDGE_PORT || 8095);
const host = process.env.DEVICE_BRIDGE_BIND || '0.0.0.0';
const sharedSecret = (process.env.DEVICE_BRIDGE_SHARED_SECRET || '').trim();
const deviceTokens = parseDeviceTokensEnv(process.env.DEVICE_BRIDGE_TOKENS);
const defaultDevice = (process.env.ANDROID_SERIAL || '').trim();
const publicUrl = normalizePublicBridgeUrl(process.env.DEVICE_BRIDGE_PUBLIC_URL);
const packageAllowlist = (process.env.DEVICE_PACKAGE_ALLOWLIST || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const driver = new AdbDeviceDriver({ defaultSerial: defaultDevice });
const { server } = createDeviceBridgeServer({
  config: {
    sharedSecret,
    deviceTokens,
    defaultDevice,
    ...(publicUrl ? { publicUrl } : {}),
    ...(packageAllowlist.length ? { packageAllowlist } : {}),
  },
  driver,
});

server.listen(port, host, () => {
  const extra = publicUrl ? `, Tailscale=${publicUrl}` : '';
  console.log(`[steelmoth-device-bridge] listening on http://${host}:${port} (MCP=/mcp, Viewer=/viewer${extra})`);
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    server.close(() => process.exit(0));
  });
}
