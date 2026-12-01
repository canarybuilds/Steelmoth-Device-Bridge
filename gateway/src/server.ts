/**
 * Steelmoth Device Bridge HTTP + Streamable HTTP MCP 2025-06-18 Server.
 *
 * Endpoints:
 *   GET  /plugin.json         Public read-only Steelmoth Plugin Manifest
 *   GET  /health              Read-only health probe (never mutates device)
 *   POST /mcp                 Streamable HTTP MCP 2025-06-18 (Bearer auth, per-device scoped)
 *   DELETE /mcp               MCP session teardown
 *   GET  /viewer              Built-in Live Human Viewer HTML
 *   POST /viewer/ticket       Mint short-lived single-use viewer launch ticket (Owner Bearer auth)
 *   POST /viewer/exchange     Exchange single-use ticket for viewer-only session token
 *   GET  /viewer/frame        Owner screenshot frame + dimensions + takeover status (Bearer auth)
 *   POST /viewer/input        Owner direct tap/key/type input (Bearer auth)
 *   POST /takeover            Owner Human Takeover Lock toggle (blocks ALL agent MCP calls!)
 */
import crypto from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { DeviceDriver } from './adb-driver.js';
import {
  authorizeToken,
  buildDevicePluginManifest,
  checkPackageAllowed,
  DEVICE_BRIDGE_VERSION,
  DEVICE_MCP_TOOLS,
  MCP_PROTOCOL_VERSION,
  normalizePublicBridgeUrl,
  validatePublicDeviceUrl,
  ViewerSessionManager,
} from './policy-core.js';
import { renderViewerHtml } from './viewer.js';

export interface DeviceBridgeServerConfig {
  sharedSecret: string;
  deviceTokens?: Record<string, string>;
  defaultDevice?: string;
  packageAllowlist?: string[];
  blockedPackages?: string[];
  publicUrl?: string;
}

async function readJsonBody(req: IncomingMessage, maxBytes = 256 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += b.length;
    if (total > maxBytes) throw new Error('Request body too large');
    chunks.push(b);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
}

function sendJson(res: ServerResponse, status: number, body: Record<string, unknown>, extraHeaders: Record<string, string> = {}): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

export function createDeviceBridgeServer(opts: {
  config: DeviceBridgeServerConfig;
  driver: DeviceDriver;
}): {
  server: http.Server;
  isTakeoverActive: () => boolean;
  setTakeoverActive: (active: boolean) => void;
} {
  const { config, driver } = opts;
  const publicUrl = normalizePublicBridgeUrl(config.publicUrl);
  const viewerSessions = new ViewerSessionManager();
  let takeoverActive = false;

  const authorizeViewerOrToken = (authHeader: string | undefined) => {
    const vs = viewerSessions.authorizeViewerBearer(authHeader);
    if (vs.ok) return vs;
    return authorizeToken(authHeader, config);
  };

  const server = http.createServer(async (req, res) => {
    const method = (req.method || 'GET').toUpperCase();
    const url = new URL(req.url || '/', 'http://device-bridge.local');
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;

    try {
      // 1. Public plugin manifest
      if (method === 'GET' && path === '/plugin.json') {
        sendJson(res, 200, buildDevicePluginManifest({ publicUrl }));
        return;
      }

      // 2. Live Human Viewer page (HTML shell only; frames/input require Bearer auth)
      if (method === 'GET' && path === '/viewer') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(renderViewerHtml({ bridgeName: 'Steelmoth Device Bridge', takeoverActive }));
        return;
      }

      // 2b. Single-use viewer launch ticket exchange (unauthenticated; consumes 60s ticket)
      if (method === 'POST' && path === '/viewer/exchange') {
        const body = await readJsonBody(req);
        const exchanged = viewerSessions.exchangeTicket(String(body.ticket ?? ''));
        if (!exchanged.ok) {
          sendJson(res, 401, { ok: false, error: 'Viewer launch ticket is invalid or expired.' });
          return;
        }
        sendJson(res, 200, { ok: true, viewerToken: exchanged.viewerToken, expiresInSec: exchanged.expiresInSec });
        return;
      }

      // 3. Health check
      if (method === 'GET' && path === '/health') {
        const authCheck = authHeader ? authorizeViewerOrToken(authHeader) : null;
        if (authCheck && !authCheck.ok) {
          sendJson(res, 401, { ok: false, error: 'Unauthorized' });
          return;
        }
        const dev = await driver.status(authCheck?.ok ? authCheck.deviceSerial : config.defaultDevice);
        sendJson(res, 200, {
          ok: true,
          service: 'steelmoth-device-bridge',
          version: DEVICE_BRIDGE_VERSION,
          backend: driver.backend,
          authRequired: Boolean(config.sharedSecret),
          authenticated: !config.sharedSecret || Boolean(authCheck?.ok),
          deviceConnected: dev.connected,
          deviceBooting: Boolean(dev.booting),
          deviceModel: dev.model,
          ...(dev.activeApp ? { activeApp: dev.activeApp } : {}),
          ...(dev.detail ? { deviceDetail: dev.detail } : {}),
          platform: dev.platform,
          takeoverActive,
          mcpReady: true,
          viewerPath: '/viewer',
          ...(publicUrl ? { publicUrl, viewerUrl: `${publicUrl}/viewer` } : {}),
        });
        return;
      }

      // 4. Viewer ticket minting requires strict owner Shared Secret (never viewer token or scoped agent token)
      if (method === 'POST' && path === '/viewer/ticket') {
        const strictAuth = authorizeToken(authHeader, config);
        if (!strictAuth.ok) {
          sendJson(res, 401, { ok: false, error: 'Unauthorized' });
          return;
        }
        if (!strictAuth.isOwner) {
          sendJson(res, 403, { ok: false, error: 'Only the owner Shared Secret can mint Live Viewer tickets.' });
          return;
        }
        const issued = viewerSessions.issueTicket(strictAuth.deviceSerial || config.defaultDevice || '');
        sendJson(res, 200, {
          ok: true,
          ticket: issued.ticket,
          expiresInSec: issued.expiresInSec,
          ...(publicUrl ? { viewerUrl: `${publicUrl}/viewer#ticket=${issued.ticket}` } : {}),
        });
        return;
      }

      // 5. Viewer endpoints & Takeover Lock accept either owner Shared Secret or exchanged viewer session token
      if (path === '/takeover' || path === '/viewer/frame' || path === '/viewer/input') {
        const vAuth = authorizeViewerOrToken(authHeader);
        if (!vAuth.ok) {
          sendJson(res, 401, { ok: false, error: 'Unauthorized' });
          return;
        }
        const serial = vAuth.deviceSerial || config.defaultDevice;

        if (method === 'POST' && path === '/takeover') {
          if (!vAuth.isOwner) {
            sendJson(res, 403, { ok: false, error: 'Only the owner can toggle Human Takeover.' });
            return;
          }
          const body = await readJsonBody(req);
          takeoverActive = Boolean(body.active);
          sendJson(res, 200, { ok: true, takeoverActive });
          return;
        }

        if (method === 'GET' && path === '/viewer/frame') {
          const dev = await driver.status(serial);
          if (!dev.connected) {
            sendJson(res, 200, {
              ok: true,
              connected: false,
              booting: Boolean(dev.booting),
              model: dev.model,
              detail: dev.detail || '',
              takeoverActive,
            });
            return;
          }
          try {
            const shot = await driver.screenshot(serial);
            sendJson(res, 200, {
              ok: true,
              connected: true,
              booting: false,
              width: dev.width || 1080,
              height: dev.height || 1920,
              model: dev.model,
              takeoverActive,
              imageDataUrl: `data:${shot.mimeType};base64,${shot.dataBase64}`,
            });
          } catch (shotErr) {
            sendJson(res, 200, {
              ok: true,
              connected: false,
              booting: false,
              model: dev.model,
              detail: shotErr instanceof Error ? shotErr.message : String(shotErr),
              takeoverActive,
            });
          }
          return;
        }

        if (method === 'POST' && path === '/viewer/input') {
          if (!vAuth.isOwner) {
            sendJson(res, 403, { ok: false, error: 'Only the owner can send direct viewer input.' });
            return;
          }
          const body = await readJsonBody(req);
          const kind = String(body.kind ?? '');
          if (kind === 'tap') await driver.tap(Number(body.x), Number(body.y), serial);
          else if (kind === 'key') await driver.pressKey(String(body.key ?? ''), serial);
          else if (kind === 'type') await driver.typeText(String(body.text ?? ''), Boolean(body.submit), serial);
          else {
            sendJson(res, 400, { ok: false, error: 'Unsupported viewer input kind.' });
            return;
          }
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      // 6. Streamable HTTP MCP 2025-06-18 (/mcp) — strictly requires Shared Secret or per-device token
      const auth = authorizeToken(authHeader, config);
      if (!auth.ok) {
        sendJson(res, 401, { ok: false, error: 'Unauthorized' });
        return;
      }
      const serial = auth.deviceSerial || config.defaultDevice;

      if (path === '/mcp') {
        if (method === 'DELETE') {
          res.writeHead(204);
          res.end();
          return;
        }
        if (method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'Method not allowed' });
          return;
        }
        const body = await readJsonBody(req);
        const id = body.id;
        const rpcMethod = String(body.method ?? '');
        const params = (body.params && typeof body.params === 'object' ? body.params : {}) as Record<string, unknown>;
        const sid = (typeof req.headers['mcp-session-id'] === 'string' && req.headers['mcp-session-id'])
          || `smdb_${crypto.randomBytes(12).toString('hex')}`;

        if (rpcMethod === 'notifications/initialized' || rpcMethod === 'notifications/cancelled') {
          res.writeHead(202, { 'Mcp-Session-Id': sid });
          res.end();
          return;
        }
        if (rpcMethod === 'ping') {
          sendJson(res, 200, { jsonrpc: '2.0', id, result: {} }, { 'Mcp-Session-Id': sid });
          return;
        }
        if (rpcMethod === 'initialize') {
          sendJson(res, 200, {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: MCP_PROTOCOL_VERSION,
              capabilities: { tools: {} },
              serverInfo: { name: 'Steelmoth Device Bridge', version: DEVICE_BRIDGE_VERSION },
            },
          }, { 'Mcp-Session-Id': sid });
          return;
        }
        if (rpcMethod === 'tools/list') {
          sendJson(res, 200, {
            jsonrpc: '2.0',
            id,
            result: { tools: DEVICE_MCP_TOOLS },
          }, { 'Mcp-Session-Id': sid });
          return;
        }
        if (rpcMethod === 'tools/call') {
          const toolName = String(params.name ?? '');
          const args = (params.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Record<string, unknown>;
          const okJson = (obj: unknown) =>
            sendJson(res, 200, { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] } }, { 'Mcp-Session-Id': sid });
          const errTool = (msg: string) =>
            sendJson(res, 200, { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: msg }] } }, { 'Mcp-Session-Id': sid });

          // Security invariant: while Human Takeover Lock is active, EVERY agent tool call
          // (including screenshots and UI trees) is hard-blocked except read-only device_status.
          if (takeoverActive && toolName !== 'device_status') {
            errTool('Device is locked by Human Takeover in Steelmoth Device Bridge. Wait until the owner clicks Return Control.');
            return;
          }

          try {
            if (toolName === 'device_status') {
              const st = await driver.status(serial);
              okJson({ ...st, takeoverActive, backend: driver.backend });
              return;
            }
            if (toolName === 'device_list_apps') {
              const apps = await driver.listApps(serial);
              const allowed = apps.filter((p) => checkPackageAllowed(p, {
                allowlist: config.packageAllowlist,
                blocked: config.blockedPackages,
              }).ok);
              okJson({ count: allowed.length, packages: allowed });
              return;
            }
            if (toolName === 'device_get_ui_tree') {
              const elements = await driver.getUiTree(serial, Number(args.maxElements) || 80);
              okJson({ count: elements.length, elements });
              return;
            }
            if (toolName === 'device_screenshot') {
              const shot = await driver.screenshot(serial);
              sendJson(res, 200, {
                jsonrpc: '2.0',
                id,
                result: {
                  content: [
                    { type: 'text', text: 'Captured mobile device screenshot.' },
                    { type: 'image', mimeType: shot.mimeType, data: shot.dataBase64 },
                  ],
                },
              }, { 'Mcp-Session-Id': sid });
              return;
            }
            if (toolName === 'device_tap') {
              const x = Number(args.x), y = Number(args.y);
              if (!Number.isFinite(x) || !Number.isFinite(y)) { errTool('Valid numeric x and y coordinates are required.'); return; }
              await driver.tap(x, y, serial);
              okJson({ ok: true, action: 'tap', x: Math.round(x), y: Math.round(y) });
              return;
            }
            if (toolName === 'device_long_press') {
              const x = Number(args.x), y = Number(args.y);
              if (!Number.isFinite(x) || !Number.isFinite(y)) { errTool('Valid numeric x and y coordinates are required.'); return; }
              await driver.longPress(x, y, Number(args.durationMs) || 800, serial);
              okJson({ ok: true, action: 'long_press', x: Math.round(x), y: Math.round(y) });
              return;
            }
            if (toolName === 'device_swipe') {
              const sx = Number(args.startX), sy = Number(args.startY), ex = Number(args.endX), ey = Number(args.endY);
              if (![sx, sy, ex, ey].every(Number.isFinite)) { errTool('Valid numeric swipe coordinates are required.'); return; }
              await driver.swipe(sx, sy, ex, ey, Number(args.durationMs) || 300, serial);
              okJson({ ok: true, action: 'swipe' });
              return;
            }
            if (toolName === 'device_press_key') {
              await driver.pressKey(String(args.key ?? ''), serial);
              okJson({ ok: true, action: 'press_key', key: String(args.key ?? '') });
              return;
            }
            if (toolName === 'device_open_app') {
              const check = checkPackageAllowed(String(args.packageName ?? ''), {
                allowlist: config.packageAllowlist,
                blocked: config.blockedPackages,
              });
              if (!check.ok) { errTool(check.error); return; }
              await driver.openApp(check.packageName, serial);
              okJson({ ok: true, action: 'open_app', packageName: check.packageName });
              return;
            }
            if (toolName === 'device_type_text') {
              const text = String(args.text ?? '');
              if (!text) { errTool('text is required.'); return; }
              await driver.typeText(text, Boolean(args.submit), serial);
              okJson({ ok: true, action: 'type_text', length: text.length });
              return;
            }
            if (toolName === 'device_clear_input') {
              await driver.clearInput(serial);
              okJson({ ok: true, action: 'clear_input' });
              return;
            }
            if (toolName === 'device_open_url') {
              const uv = validatePublicDeviceUrl(args.url);
              if (!uv.ok) { errTool(uv.error); return; }
              await driver.openUrl(uv.url, serial);
              okJson({ ok: true, action: 'open_url', url: uv.url });
              return;
            }
          } catch (toolErr) {
            errTool(toolErr instanceof Error ? toolErr.message : String(toolErr));
            return;
          }

          sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown tool: ${toolName}` } }, { 'Mcp-Session-Id': sid });
          return;
        }

        sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32601, message: `Unsupported method: ${rpcMethod}` } }, { 'Mcp-Session-Id': sid });
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  return {
    server,
    isTakeoverActive: () => takeoverActive,
    setTakeoverActive: (active: boolean) => { takeoverActive = active; },
  };
}
