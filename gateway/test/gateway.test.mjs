import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  authorizeToken,
  checkPackageAllowed,
  DEVICE_MCP_TOOLS,
  parseUiDumpXml,
  validatePublicDeviceUrl,
} from '../dist/policy-core.js';
import { createDeviceBridgeServer } from '../dist/server.js';

const OWNER_SECRET = 'c'.repeat(48);
const AGENT_B_TOKEN = 'd'.repeat(48);

function createMockDriver() {
  const calls = [];
  return {
    calls,
    driver: {
      backend: 'android-adb',
      status: async (serial) => ({
        platform: 'android',
        serial: serial || 'emulator-5554',
        model: 'Steelmoth AOSP Emulator',
        osVersion: '14',
        width: 1080,
        height: 1920,
        connected: true,
      }),
      listApps: async () => ['com.example.shop', 'com.android.vending', 'com.google.android.apps.walletnfcrel', 'org.mozilla.firefox'],
      getUiTree: async () => [
        { index: 1, text: 'Search', label: '', resourceId: 'search_box', className: 'EditText', clickable: true, editable: true, bounds: [100, 200, 900, 300], center: [500, 250] },
      ],
      screenshot: async () => ({ mimeType: 'image/png', dataBase64: 'iVBORw0KGgo=' }),
      tap: async (x, y, serial) => { calls.push({ op: 'tap', x, y, serial }); },
      longPress: async (x, y, d, serial) => { calls.push({ op: 'longPress', x, y, d, serial }); },
      swipe: async (...args) => { calls.push({ op: 'swipe', args }); },
      pressKey: async (key, serial) => { calls.push({ op: 'key', key, serial }); },
      typeText: async (text, submit, serial) => { calls.push({ op: 'type', text, submit, serial }); },
      clearInput: async (serial) => { calls.push({ op: 'clear', serial }); },
      openApp: async (pkg, serial) => { calls.push({ op: 'openApp', pkg, serial }); },
      openUrl: async (url, serial) => { calls.push({ op: 'openUrl', url, serial }); },
    },
  };
}

describe('Steelmoth Device Bridge — security policy & MCP gateway', () => {
  it('exposes exactly 12 curated tools with zero adb shell / apk install primitives', () => {
    assert.equal(DEVICE_MCP_TOOLS.length, 12);
    const names = new Set(DEVICE_MCP_TOOLS.map((t) => t.name));
    assert.equal(names.has('adb_shell'), false);
    assert.equal(names.has('install_apk'), false);
    assert.equal(DEVICE_MCP_TOOLS.find((t) => t.name === 'device_type_text')?.annotations.alwaysAsk, true);
    assert.equal(DEVICE_MCP_TOOLS.find((t) => t.name === 'device_open_url')?.annotations.alwaysAsk, true);
    assert.equal(DEVICE_MCP_TOOLS.find((t) => t.name === 'device_get_ui_tree')?.annotations.readOnlyHint, true);
  });

  it('blocks Play Store, Wallet, Settings and private LAN/Tailscale URLs', () => {
    assert.equal(checkPackageAllowed('com.android.vending').ok, false);
    assert.equal(checkPackageAllowed('com.google.android.apps.walletnfcrel').ok, false);
    assert.equal(checkPackageAllowed('com.android.settings').ok, false);
    assert.equal(checkPackageAllowed('com.example.myapp').ok, true);
    assert.equal(checkPackageAllowed('com.example.other', { allowlist: ['com.example.myapp'] }).ok, false);

    assert.equal(validatePublicDeviceUrl('https://example.com/status').ok, true);
    assert.equal(validatePublicDeviceUrl('http://example.com').ok, false);
    assert.equal(validatePublicDeviceUrl('https://192.168.1.1/admin').ok, false);
    assert.equal(validatePublicDeviceUrl('https://100.83.97.56:8090').ok, false);
    assert.equal(validatePublicDeviceUrl('https://nas.local').ok, false);
    assert.equal(validatePublicDeviceUrl('file:///etc/passwd').ok, false);
  });

  it('parses Android accessibility XML into a compact indexed element list', () => {
    const xml = `<hierarchy><node text="" clickable="false" bounds="[0,0][1080,1920]"><node text="Sign in" content-desc="" resource-id="com.app:id/btn_login" class="android.widget.Button" clickable="true" bounds="[100,400][500,520]" /></node></hierarchy>`;
    const els = parseUiDumpXml(xml, 50);
    assert.equal(els.length, 1);
    assert.equal(els[0].text, 'Sign in');
    assert.equal(els[0].resourceId, 'btn_login');
    assert.deepEqual(els[0].center, [300, 460]);
  });

  it('scopes per-device tokens cleanly', () => {
    const cfg = { sharedSecret: OWNER_SECRET, deviceTokens: { [AGENT_B_TOKEN]: 'emulator-5556' }, defaultDevice: 'emulator-5554' };
    const owner = authorizeToken(`Bearer ${OWNER_SECRET}`, cfg);
    assert.equal(owner.ok, true);
    if (owner.ok) { assert.equal(owner.deviceSerial, 'emulator-5554'); assert.equal(owner.isOwner, true); }

    const scoped = authorizeToken(`Bearer ${AGENT_B_TOKEN}`, cfg);
    assert.equal(scoped.ok, true);
    if (scoped.ok) { assert.equal(scoped.deviceSerial, 'emulator-5556'); assert.equal(scoped.isOwner, false); }
  });

  it('enforces Human Takeover Lock across all agent MCP calls and returns multimodal screenshots', async () => {
    const { driver, calls } = createMockDriver();
    const { server } = createDeviceBridgeServer({
      config: { sharedSecret: OWNER_SECRET, deviceTokens: { [AGENT_B_TOKEN]: 'emulator-5556' }, defaultDevice: 'emulator-5554' },
      driver,
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const ownerHeaders = { Authorization: `Bearer ${OWNER_SECRET}`, 'Content-Type': 'application/json' };
    const agentBHeaders = { Authorization: `Bearer ${AGENT_B_TOKEN}`, 'Content-Type': 'application/json' };

    try {
      // Manifest + Viewer + Health
      const manifest = await (await fetch(`${base}/plugin.json`)).json();
      assert.equal(manifest.id, 'steelmoth-device-bridge');
      assert.equal(manifest.capabilities.liveViewer, '/viewer');
      const health = await (await fetch(`${base}/health`, { headers: { Authorization: `Bearer ${OWNER_SECRET}` } })).json();
      assert.equal(health.service, 'steelmoth-device-bridge');
      assert.equal(health.deviceConnected, true);

      // MCP list apps filters blocked Play Store & Wallet
      const appsRes = await (await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'device_list_apps', arguments: {} } }),
      })).json();
      const pkgs = JSON.parse(appsRes.result.content[0].text).packages;
      assert.deepEqual(pkgs, ['com.example.shop', 'org.mozilla.firefox']);

      // MCP screenshot returns multimodal image block
      const shotRes = await (await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: agentBHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'device_screenshot', arguments: {} } }),
      })).json();
      assert.equal(shotRes.result.content[1].type, 'image');
      assert.equal(shotRes.result.content[1].mimeType, 'image/png');

      // Agent B tap routes exclusively to emulator-5556
      await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: agentBHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'device_tap', arguments: { x: 250, y: 400 } } }),
      });
      assert.equal(calls[0].serial, 'emulator-5556');

      // Enable Human Takeover Lock -> agent screenshot & tap are hard-blocked!
      const lockRes = await (await fetch(`${base}/takeover`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({ active: true }),
      })).json();
      assert.equal(lockRes.takeoverActive, true);

      const blockedShot = await (await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: agentBHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'device_screenshot', arguments: {} } }),
      })).json();
      assert.equal(blockedShot.result.isError, true);
      assert.match(blockedShot.result.content[0].text, /Human Takeover/i);

      // Scoped agent token cannot unlock Human Takeover (403)
      const unauthorizedUnlock = await fetch(`${base}/takeover`, {
        method: 'POST',
        headers: agentBHeaders,
        body: JSON.stringify({ active: false }),
      });
      assert.equal(unauthorizedUnlock.status, 403);
    } finally {
      server.close();
    }
  });
});
