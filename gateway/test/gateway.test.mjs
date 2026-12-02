import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AdbDeviceDriver,
  extractForegroundPackage,
  hasFlagSecureWindow,
  isNetworkAdbSerial,
  normalizePngBuffer,
  parseAdbDevices,
} from '../dist/adb-driver.js';
import {
  authorizeToken,
  checkPackageAllowed,
  DEVICE_MCP_TOOLS,
  extractUiHierarchyXml,
  parseUiDumpXml,
  validatePublicDeviceUrl,
  ViewerSessionManager,
} from '../dist/policy-core.js';
import { createDeviceBridgeServer } from '../dist/server.js';

const OWNER_SECRET = 'c'.repeat(48);
const AGENT_B_TOKEN = 'd'.repeat(48);

function createMockDriver(overrides = {}) {
  const calls = [];
  return {
    calls,
    driver: {
      backend: 'android-adb',
      status: async (serial) => ({
        platform: 'android',
        serial: serial || 'android-emulator:5555',
        model: 'Steelmoth AOSP Emulator',
        osVersion: '14',
        width: 1080,
        height: 1920,
        connected: true,
        booting: false,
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
      ...overrides,
    },
  };
}

describe('Steelmoth Device Bridge — security policy, ADB driver & MCP gateway', () => {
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
    assert.equal(validatePublicDeviceUrl('https://100.80.10.2:8090').ok, false);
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

  it('truthfully reports disconnected/booting ADB states and auto-connects network ADB serials', async () => {
    assert.equal(isNetworkAdbSerial('android-emulator:5555'), true);
    assert.equal(isNetworkAdbSerial('172.20.0.2:5555'), true);
    assert.equal(isNetworkAdbSerial('emulator-5554'), false);
    assert.equal(isNetworkAdbSerial('R58M12345AB'), false);

    const parsed = parseAdbDevices('List of devices attached\n* daemon started *\nandroid-emulator:5555\tdevice product:sdk\nR58M\tunauthorized\n');
    assert.deepEqual(parsed, [
      { serial: 'android-emulator:5555', state: 'device' },
      { serial: 'R58M', state: 'unauthorized' },
    ]);
    assert.equal(
      extractForegroundPackage('  mCurrentFocus=Window{123 u0 com.google.android.apps.nexuslauncher/com.android.launcher3.Launcher}'),
      'com.google.android.apps.nexuslauncher',
    );

    // Case 1: ADB cannot reach android-emulator:5555 -> connected MUST be false (never fake 1080x1920!)
    let connected = false;
    let bootDone = false;
    const cmds = [];
    const fakeExec = async (_bin, args) => {
      cmds.push(args.join(' '));
      if (args[0] === 'devices') {
        return { stdout: connected ? 'List of devices attached\nandroid-emulator:5555\tdevice\n' : 'List of devices attached\n', stderr: '' };
      }
      if (args[0] === 'connect' && args[1] === 'android-emulator:5555') {
        return { stdout: connected ? 'connected to android-emulator:5555' : 'failed to connect', stderr: '' };
      }
      if (args.includes('sys.boot_completed')) {
        return { stdout: bootDone ? '1\n' : '\n', stderr: '' };
      }
      if (args.includes('ro.product.model')) return { stdout: 'Pixel_Emulator\n', stderr: '' };
      if (args.includes('ro.build.version.release')) return { stdout: '14\n', stderr: '' };
      if (args.includes('wm')) return { stdout: 'Physical size: 1440x3040\n', stderr: '' };
      if (args.includes('dumpsys')) return { stdout: 'mCurrentFocus=Window{1 u0 org.mozilla.firefox/org.mozilla.firefox.App}\n', stderr: '' };
      return { stdout: '', stderr: '' };
    };

    const adbDriver = new AdbDeviceDriver({ defaultSerial: 'android-emulator:5555', execFn: fakeExec });
    const offlineSt = await adbDriver.status();
    assert.equal(offlineSt.connected, false);
    assert.equal(offlineSt.width, 0);
    assert.ok(cmds.includes('connect android-emulator:5555'));

    // Case 2: Connected to ADB, Android still booting -> connected: false, booting: true
    connected = true;
    bootDone = false;
    const bootingSt = await adbDriver.status();
    assert.equal(bootingSt.connected, false);
    assert.equal(bootingSt.booting, true);

    // Case 3: Fully booted -> connected: true with real dimensions & active app
    bootDone = true;
    const readySt = await adbDriver.status();
    assert.equal(readySt.connected, true);
    assert.equal(readySt.booting, false);
    assert.equal(readySt.model, 'Pixel_Emulator');
    assert.equal(readySt.width, 1440);
    assert.equal(readySt.height, 3040);
    assert.equal(readySt.activeApp, 'org.mozilla.firefox');
  });

  it('scopes per-device tokens and single-use viewer launch tickets cleanly', () => {
    const cfg = { sharedSecret: OWNER_SECRET, deviceTokens: { [AGENT_B_TOKEN]: 'emulator-5556' }, defaultDevice: 'emulator-5554' };
    const owner = authorizeToken(`Bearer ${OWNER_SECRET}`, cfg);
    assert.equal(owner.ok, true);
    if (owner.ok) { assert.equal(owner.deviceSerial, 'emulator-5554'); assert.equal(owner.isOwner, true); }

    const scoped = authorizeToken(`Bearer ${AGENT_B_TOKEN}`, cfg);
    assert.equal(scoped.ok, true);
    if (scoped.ok) { assert.equal(scoped.deviceSerial, 'emulator-5556'); assert.equal(scoped.isOwner, false); }

    const mgr = new ViewerSessionManager({ ticketTtlMs: 5000, sessionTtlMs: 60_000 });
    const { ticket } = mgr.issueTicket('emulator-5554', 1000);
    const ex1 = mgr.exchangeTicket(ticket, 2000);
    assert.equal(ex1.ok, true);
    // Single-use: second exchange of same ticket MUST fail
    assert.equal(mgr.exchangeTicket(ticket, 2001).ok, false);
    if (ex1.ok) {
      assert.equal(mgr.authorizeViewerBearer(`Bearer ${ex1.viewerToken}`, 3000).ok, true);
      assert.equal(mgr.authorizeViewerBearer(`Bearer ${ex1.viewerToken}`, 70_000).ok, false);
    }
  });

  it('enforces Human Takeover Lock, exposes Tailscale publicUrl, exchanges viewer tickets, and returns clean MCP errors instead of HTTP 500', async () => {
    let failScreenshot = false;
    const { driver, calls } = createMockDriver({
      screenshot: async () => {
        if (failScreenshot) throw new Error('Android emulator is still booting up.');
        return { mimeType: 'image/png', dataBase64: 'iVBORw0KGgo=' };
      },
    });
    const { server } = createDeviceBridgeServer({
      config: {
        sharedSecret: OWNER_SECRET,
        deviceTokens: { [AGENT_B_TOKEN]: 'emulator-5556' },
        defaultDevice: 'emulator-5554',
        publicUrl: 'https://bridge.tailnet.ts.net:8095/',
      },
      driver,
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const ownerHeaders = { Authorization: `Bearer ${OWNER_SECRET}`, 'Content-Type': 'application/json' };
    const agentBHeaders = { Authorization: `Bearer ${AGENT_B_TOKEN}`, 'Content-Type': 'application/json' };

    try {
      // Manifest + Viewer + Health advertise normalized Tailscale publicUrl
      const manifest = await (await fetch(`${base}/plugin.json`)).json();
      assert.equal(manifest.id, 'steelmoth-device-bridge');
      assert.equal(manifest.publicUrl, 'https://bridge.tailnet.ts.net:8095');
      assert.equal(manifest.capabilities.liveViewer, '/viewer');
      const health = await (await fetch(`${base}/health`, { headers: { Authorization: `Bearer ${OWNER_SECRET}` } })).json();
      assert.equal(health.service, 'steelmoth-device-bridge');
      assert.equal(health.deviceConnected, true);
      assert.equal(health.publicUrl, 'https://bridge.tailnet.ts.net:8095');
      assert.equal(health.viewerUrl, 'https://bridge.tailnet.ts.net:8095/viewer');

      // Single-use viewer ticket mint + exchange works for viewer endpoints, never for /mcp
      const ticketRes = await (await fetch(`${base}/viewer/ticket`, { method: 'POST', headers: ownerHeaders })).json();
      assert.equal(ticketRes.ok, true);
      assert.match(ticketRes.viewerUrl, /^https:\/\/bridge\.tailnet\.ts\.net:8095\/viewer#ticket=vt_/);
      const exRes = await (await fetch(`${base}/viewer/exchange`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticket: ticketRes.ticket }),
      })).json();
      assert.equal(exRes.ok, true);
      const frameRes = await fetch(`${base}/viewer/frame`, {
        headers: { Authorization: `Bearer ${exRes.viewerToken}` },
      });
      assert.equal(frameRes.status, 200);
      // Viewer session token MUST NOT grant MCP tool access
      const mcpWithViewerTok = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${exRes.viewerToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/list', params: {} }),
      });
      assert.equal(mcpWithViewerTok.status, 401);

      // Driver errors inside tools/call return HTTP 200 JSON-RPC isError:true (never HTTP 500!)
      failScreenshot = true;
      const errShotHttp = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'device_screenshot', arguments: {} } }),
      });
      assert.equal(errShotHttp.status, 200);
      const errShotJson = await errShotHttp.json();
      assert.equal(errShotJson.result.isError, true);
      assert.match(errShotJson.result.content[0].text, /still booting up/i);
      failScreenshot = false;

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

  it('handles real binary PNGs, CRLF-mangled PNGs, uiautomator /dev/tty chatter, multi-transport -s <serial>, and FLAG_SECURE with zero HTTP 500s', async () => {
    // Minimal valid 1x1 PNG (> 64 bytes with tEXt padding)
    const validPng = Buffer.concat([
      Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex'),
      Buffer.alloc(48, 0x41),
      Buffer.from('0000000049454e44ae426082', 'hex'),
    ]);
    // Simulate legacy ADB PTY CRLF mangling (\r\n -> \r\r\n)
    const mangledPng = Buffer.concat([
      Buffer.from('89504e470d0d0a1a0d0a', 'hex'),
      validPng.subarray(8),
    ]);
    const repaired = normalizePngBuffer(mangledPng);
    assert.deepEqual(repaired.subarray(0, 8), Buffer.from('89504e470d0a1a0a', 'hex'));

    const noisyDump = `WARNING: linker: unsupported flags\n<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0"><node text="Continue" content-desc="" resource-id="com.app:id/next" class="android.widget.Button" clickable="true" bounds="[80,900][1000,1040]" /></hierarchy>UI hierchary dumped to: /dev/tty\n`;
    const extracted = extractUiHierarchyXml(noisyDump);
    assert.ok(extracted && extracted.startsWith('<hierarchy') && extracted.endsWith('</hierarchy>'));
    const parsedUi = parseUiDumpXml(noisyDump, 20);
    assert.equal(parsedUi.length, 1);
    assert.equal(parsedUi[0].text, 'Continue');
    assert.equal(hasFlagSecureWindow('Window #1 Window{abc u0 com.bank.app}: mAttrs={(0,0) flags=FLAG_SECURE}'), true);

    let flagSecure = false;
    const seenArgs = [];
    const adbDriver = new AdbDeviceDriver({
      defaultSerial: 'emulator-5556',
      execFn: async (_bin, args, opts) => {
        seenArgs.push({ args, encoding: opts?.encoding });
        if (args[0] === 'devices') {
          return {
            stdout: 'List of devices attached\nemulator-5554\tdevice\nemulator-5556\tdevice\n',
            stderr: '',
          };
        }
        // Must ALWAYS pass -s emulator-5556 when multiple devices exist!
        assert.equal(args[0], '-s');
        assert.equal(args[1], 'emulator-5556');
        const sub = args.slice(2).join(' ');
        if (sub === 'shell getprop sys.boot_completed') return { stdout: '1\n', stderr: '' };
        if (sub.startsWith('shell input keyevent KEYCODE_WAKEUP')) return { stdout: '', stderr: '' };
        if (sub === 'exec-out screencap -p') {
          assert.equal(opts?.encoding, 'buffer');
          if (flagSecure) return { stdout: Buffer.alloc(0), stderr: 'screencap failed: secure layer' };
          return { stdout: mangledPng, stderr: '' };
        }
        if (sub.startsWith('shell screencap -p ')) {
          if (flagSecure) throw new Error('screencap error on secure display');
          return { stdout: '', stderr: '' };
        }
        if (sub.startsWith('exec-out uiautomator dump')) {
          if (flagSecure) return { stdout: 'ERROR: null root node returned by UiTestAutomationBridge.\n', stderr: '' };
          return { stdout: noisyDump, stderr: '' };
        }
        if (sub.startsWith('shell uiautomator dump')) {
          if (flagSecure) throw new Error('ERROR: null root node');
          return { stdout: '', stderr: '' };
        }
        if (sub === 'shell dumpsys window windows') {
          return { stdout: flagSecure ? 'Window{1 u0 com.bank/Main} isSecure=true flags=FLAG_SECURE\n' : 'Window{1 u0 com.app/Main}\n', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
    });

    const { server } = createDeviceBridgeServer({
      config: { sharedSecret: OWNER_SECRET, defaultDevice: 'emulator-5556' },
      driver: adbDriver,
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const headers = { Authorization: `Bearer ${OWNER_SECRET}`, 'Content-Type': 'application/json' };
    try {
      const shotRes = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 21, method: 'tools/call', params: { name: 'device_screenshot', arguments: {} } }),
      });
      assert.equal(shotRes.status, 200);
      const shotBody = await shotRes.json();
      assert.equal(shotBody.result.isError, undefined);
      assert.ok(['image/png', 'image/jpeg'].includes(shotBody.result.content[1].mimeType));
      assert.ok(shotBody.result.content[1].data.length > 20);

      const uiRes = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 22, method: 'tools/call', params: { name: 'device_get_ui_tree', arguments: {} } }),
      });
      assert.equal(uiRes.status, 200);
      const uiBody = await uiRes.json();
      assert.equal(uiBody.result.isError, undefined);
      const uiParsed = JSON.parse(uiBody.result.content[0].text);
      assert.equal(uiParsed.count, 1);
      assert.equal(uiParsed.elements[0].text, 'Continue');

      // FLAG_SECURE active -> structured HTTP 200 MCP isError:true with clear explanation, NEVER HTTP 500!
      flagSecure = true;
      const secShotRes = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 23, method: 'tools/call', params: { name: 'device_screenshot', arguments: {} } }),
      });
      assert.equal(secShotRes.status, 200);
      const secShotJson = await secShotRes.json();
      assert.equal(secShotJson.result.isError, true);
      assert.match(secShotJson.result.content[0].text, /FLAG_SECURE/);

      const secUiRes = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 24, method: 'tools/call', params: { name: 'device_get_ui_tree', arguments: {} } }),
      });
      assert.equal(secUiRes.status, 200);
      const secUiJson = await secUiRes.json();
      assert.equal(secUiJson.result.isError, true);
      assert.match(secUiJson.result.content[0].text, /FLAG_SECURE/);
    } finally {
      server.close();
    }
  });
});
