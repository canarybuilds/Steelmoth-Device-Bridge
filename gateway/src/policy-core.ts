/**
 * Pure security policy, curated 12-tool MCP manifest, per-device token routing,
 * and compact UI accessibility tree parser for Steelmoth Device Bridge.
 * Zero external dependencies, zero I/O — 100% unit-testable.
 */
import crypto from 'node:crypto';
import net from 'node:net';

export const DEVICE_BRIDGE_VERSION = '0.1.2';
export const MCP_PROTOCOL_VERSION = '2025-06-18';

/** High-risk packages blocked by default so agents cannot install apps, pay, or tamper with OS settings. */
export const DEFAULT_BLOCKED_PACKAGES: readonly string[] = [
  'com.android.vending',                 // Google Play Store
  'com.google.android.apps.walletnfcrel', // Google Wallet / Pay
  'com.google.android.gms.tapandpay',
  'com.android.settings',                // Android System Settings
  'com.android.packageinstaller',
  'com.google.android.packageinstaller',
  'com.samsung.android.spay',
  'com.apple.Preferences',               // iOS Settings
  'com.apple.Passbook',                  // Apple Wallet
];

export interface DeviceMcpToolDef {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: {
    readOnlyHint: boolean;
    alwaysAsk?: boolean;
    destructiveHint?: boolean;
  };
}

/**
 * Curated 12-tool surface.
 * Dangerous ADB primitives (adb shell, install_apk, uninstall, push/pull files, reboot)
 * are intentionally OMITTED so no agent can ever invoke them.
 */
export const DEVICE_MCP_TOOLS: readonly DeviceMcpToolDef[] = [
  // Tier 1: Read-only inspection
  {
    name: 'device_status',
    title: 'Check mobile device status',
    description: 'Check connected mobile device model, platform (Android/iOS), screen size, active app, and whether the human owner currently holds the Take Control lock.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'device_list_apps',
    title: 'List installed user apps',
    description: 'List non-system apps currently installed on the mobile device (filtered against blocked payment/system packages).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'device_get_ui_tree',
    title: 'Inspect screen UI elements',
    description: 'Return a compact indexed list of visible interactive elements (text, label, bounds, center x/y) from the mobile accessibility tree. Prefer this over screenshots for speed and low token cost.',
    inputSchema: {
      type: 'object',
      properties: {
        maxElements: { type: 'number', description: 'Maximum interactive elements to return (default 80, max 200).' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'device_screenshot',
    title: 'Capture mobile screen',
    description: 'Capture a compressed screenshot of the current mobile screen (respects Android FLAG_SECURE — sensitive/banking screens appear blank).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  // Tier 2: UI navigation
  {
    name: 'device_tap',
    title: 'Tap screen coordinates',
    description: 'Tap a specific x, y coordinate on the mobile screen.',
    inputSchema: {
      type: 'object',
      properties: {
        x: { type: 'number', description: 'Horizontal pixel coordinate.' },
        y: { type: 'number', description: 'Vertical pixel coordinate.' },
      },
      required: ['x', 'y'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'device_swipe',
    title: 'Swipe or scroll screen',
    description: 'Swipe from (startX, startY) to (endX, endY) over durationMs milliseconds.',
    inputSchema: {
      type: 'object',
      properties: {
        startX: { type: 'number' },
        startY: { type: 'number' },
        endX: { type: 'number' },
        endY: { type: 'number' },
        durationMs: { type: 'number', description: 'Swipe duration in ms (100-2000, default 300).' },
      },
      required: ['startX', 'startY', 'endX', 'endY'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'device_press_key',
    title: 'Press hardware or navigation key',
    description: 'Press a standard mobile navigation key (back, home, enter, tab, delete, volume_up, volume_down).',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', enum: ['back', 'home', 'enter', 'tab', 'delete', 'volume_up', 'volume_down'] },
      },
      required: ['key'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'device_open_app',
    title: 'Open an installed app',
    description: 'Launch an allowed app by its package name or bundle ID (blocked for Play Store, Wallet, and Settings).',
    inputSchema: {
      type: 'object',
      properties: {
        packageName: { type: 'string', description: 'Android package name (e.g. com.example.app) or iOS bundle ID.' },
      },
      required: ['packageName'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
  // Tier 3: High-risk input (alwaysAsk: true — unconditionally asks on every call)
  {
    name: 'device_type_text',
    title: 'Type text into focused field',
    description: 'Type plain text into the currently focused input field on the mobile device. Never enter passwords or payment info — ask the user to use Take Control in the Live Viewer instead.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Plain text to type (max 500 chars).' },
        submit: { type: 'boolean', description: 'Press Enter after typing (default false).' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, alwaysAsk: true },
  },
  {
    name: 'device_open_url',
    title: 'Open a public web URL on device',
    description: 'Open an https:// public web URL in the mobile device browser. Blocks local/LAN/Tailscale addresses and file:// URLs.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Public https:// URL to open.' },
      },
      required: ['url'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, alwaysAsk: true },
  },
  {
    name: 'device_clear_input',
    title: 'Clear focused input field',
    description: 'Select all and clear text in the currently focused input field.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: false, alwaysAsk: true },
  },
  {
    name: 'device_long_press',
    title: 'Long-press screen coordinates',
    description: 'Long-press (press and hold) at x, y coordinates for durationMs milliseconds.',
    inputSchema: {
      type: 'object',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        durationMs: { type: 'number', description: 'Hold duration in ms (400-3000, default 800).' },
      },
      required: ['x', 'y'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, alwaysAsk: true },
  },
];

export function normalizePublicBridgeUrl(raw: string | undefined): string | undefined {
  const s = String(raw ?? '').trim();
  if (!s || s.length > 400) return undefined;
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
    if (u.username || u.password) return undefined;
    u.hash = '';
    u.search = '';
    return `${u.origin}${u.pathname}`.replace(/\/+$/, '');
  } catch {
    return undefined;
  }
}

export function buildDevicePluginManifest(opts?: { publicUrl?: string }) {
  const publicUrl = normalizePublicBridgeUrl(opts?.publicUrl);
  return {
    schemaVersion: 1,
    id: 'steelmoth-device-bridge',
    name: 'Steelmoth Device Bridge',
    version: DEVICE_BRIDGE_VERSION,
    description: 'Isolated mobile app control for Steelmoth agents (clean Android emulator with LAN firewall, wiped spare Android phone over USB, or macOS iOS Simulator) with a curated 12-tool MCP gateway and Live Viewer Take Control lock.',
    category: 'devices',
    license: 'Apache-2.0',
    repoUrl: 'https://github.com/canarybuilds/Steelmoth-Device-Bridge',
    ...(publicUrl ? { publicUrl } : {}),
    capabilities: {
      mcp: '/mcp',
      liveViewer: '/viewer',
      devices: true,
    },
    requirements: ['docker', 'kvm'],
    tools: DEVICE_MCP_TOOLS.map((t) => ({
      name: t.name,
      title: t.title,
      tier: t.annotations.alwaysAsk ? 'always_ask' : t.annotations.readOnlyHint ? 'read' : 'write',
    })),
  };
}

export class ViewerSessionManager {
  private readonly tickets = new Map<string, { deviceSerial: string; expiresAt: number }>();
  private readonly sessions = new Map<string, { deviceSerial: string; expiresAt: number }>();
  private readonly ticketTtlMs: number;
  private readonly sessionTtlMs: number;

  constructor(opts: { ticketTtlMs?: number; sessionTtlMs?: number } = {}) {
    this.ticketTtlMs = opts.ticketTtlMs ?? 60_000;
    this.sessionTtlMs = opts.sessionTtlMs ?? 12 * 3600_000;
  }

  private prune(nowMs: number): void {
    for (const [k, v] of this.tickets) {
      if (v.expiresAt <= nowMs) this.tickets.delete(k);
    }
    for (const [k, v] of this.sessions) {
      if (v.expiresAt <= nowMs) this.sessions.delete(k);
    }
  }

  issueTicket(deviceSerial = '', nowMs = Date.now()): { ticket: string; expiresInSec: number } {
    this.prune(nowMs);
    if (this.tickets.size >= 128) {
      const oldest = this.tickets.keys().next().value;
      if (oldest) this.tickets.delete(oldest);
    }
    const ticket = `vt_${crypto.randomBytes(24).toString('hex')}`;
    this.tickets.set(ticket, { deviceSerial, expiresAt: nowMs + this.ticketTtlMs });
    return { ticket, expiresInSec: Math.round(this.ticketTtlMs / 1000) };
  }

  exchangeTicket(ticket: string, nowMs = Date.now()): { ok: true; viewerToken: string; expiresInSec: number } | { ok: false } {
    this.prune(nowMs);
    const clean = String(ticket ?? '').trim();
    if (!clean) return { ok: false };
    const entry = this.tickets.get(clean);
    if (!entry) return { ok: false };
    this.tickets.delete(clean); // Strictly single-use
    if (entry.expiresAt <= nowMs) return { ok: false };
    if (this.sessions.size >= 128) {
      const oldest = this.sessions.keys().next().value;
      if (oldest) this.sessions.delete(oldest);
    }
    const viewerToken = `vs_${crypto.randomBytes(24).toString('hex')}`;
    this.sessions.set(viewerToken, { deviceSerial: entry.deviceSerial, expiresAt: nowMs + this.sessionTtlMs });
    return { ok: true, viewerToken, expiresInSec: Math.round(this.sessionTtlMs / 1000) };
  }

  authorizeViewerBearer(authHeader: string | undefined, nowMs = Date.now()): { ok: true; deviceSerial: string; isOwner: true } | { ok: false } {
    this.prune(nowMs);
    if (!authHeader) return { ok: false };
    const m = authHeader.trim().match(/^Bearer\s+(vs_[a-f0-9]{48})$/i);
    if (!m) return { ok: false };
    const presented = m[1];
    for (const [tok, meta] of this.sessions) {
      if (timingSafeEqualStr(presented, tok) && meta.expiresAt > nowMs) {
        return { ok: true, deviceSerial: meta.deviceSerial, isOwner: true };
      }
    }
    return { ok: false };
  }
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

/**
 * Resolve which device serial a Bearer token is scoped to.
 * Supports either:
 *   - `deviceTokens`: map of token -> explicit deviceSerial (1 token -> 1 isolated device for per-agent binding)
 *   - `sharedSecret`: default token -> default device serial
 */
export function authorizeToken(
  authHeader: string | undefined,
  opts: { sharedSecret: string; deviceTokens?: Record<string, string>; defaultDevice?: string },
): { ok: true; deviceSerial: string; isOwner: boolean } | { ok: false } {
  if (!opts.sharedSecret && (!opts.deviceTokens || !Object.keys(opts.deviceTokens).length)) {
    return { ok: true, deviceSerial: opts.defaultDevice || '', isOwner: true };
  }
  if (!authHeader) return { ok: false };
  const m = authHeader.trim().match(/^Bearer\s+(.+)$/i);
  if (!m) return { ok: false };
  const presented = m[1].trim();
  if (opts.sharedSecret && timingSafeEqualStr(presented, opts.sharedSecret)) {
    return { ok: true, deviceSerial: opts.defaultDevice || '', isOwner: true };
  }
  if (opts.deviceTokens) {
    for (const [tok, serial] of Object.entries(opts.deviceTokens)) {
      if (tok && timingSafeEqualStr(presented, tok)) {
        return { ok: true, deviceSerial: serial, isOwner: false };
      }
    }
  }
  return { ok: false };
}

export function parseDeviceTokensEnv(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw?.trim()) return out;
  // Format: "token1=emulator-5554,token2=emulator-5556"
  for (const part of raw.split(',')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const tok = part.slice(0, idx).trim();
    const serial = part.slice(idx + 1).trim();
    if (tok && serial) out[tok] = serial;
  }
  return out;
}

const PKG_NAME_RE = /^[a-zA-Z0-9._-]{2,140}$/;

export function checkPackageAllowed(
  packageName: string,
  policy: { allowlist?: readonly string[]; blocked?: readonly string[] } = {},
): { ok: true; packageName: string } | { ok: false; error: string } {
  const pkg = String(packageName ?? '').trim();
  if (!pkg || !PKG_NAME_RE.test(pkg)) {
    return { ok: false, error: 'Invalid package name format.' };
  }
  const blocked = new Set((policy.blocked ?? DEFAULT_BLOCKED_PACKAGES).map((p) => p.toLowerCase()));
  if (blocked.has(pkg.toLowerCase())) {
    return { ok: false, error: `Refused: package "${pkg}" is blocked by Steelmoth Device Bridge safety policy.` };
  }
  const allow = (policy.allowlist ?? []).map((p) => p.trim().toLowerCase()).filter(Boolean);
  if (allow.length > 0 && !allow.includes(pkg.toLowerCase())) {
    return { ok: false, error: `Refused: package "${pkg}" is not in the configured app allowlist.` };
  }
  return { ok: true, packageName: pkg };
}

/** Strict public https:// URL validator for device_open_url (blocks LAN/Tailscale/loopback/link-local/file). */
export function validatePublicDeviceUrl(raw: unknown): { ok: true; url: string } | { ok: false; error: string } {
  const s = String(raw ?? '').trim();
  if (!s || s.length > 2048) return { ok: false, error: 'Enter a valid https:// URL.' };
  let u: URL;
  try { u = new URL(s); } catch { return { ok: false, error: 'Invalid URL.' }; }
  if (u.protocol !== 'https:') {
    return { ok: false, error: 'Only public https:// URLs may be opened on the device.' };
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host === '::1' || host.endsWith('.local') || host.endsWith('.ts.net') || host.endsWith('.internal') || host.endsWith('.lan')) {
    return { ok: false, error: 'Refused: private/local hostnames cannot be opened on the mobile device.' };
  }
  if (net.isIPv4(host)) {
    const [a, b] = host.split('.').map(Number);
    if (a === 127 || a === 10 || a === 0) return { ok: false, error: 'Refused: private IPv4 address blocked.' };
    if (a === 192 && b === 168) return { ok: false, error: 'Refused: private LAN IPv4 address blocked.' };
    if (a === 172 && b >= 16 && b <= 31) return { ok: false, error: 'Refused: private LAN IPv4 address blocked.' };
    if (a === 100 && b >= 64 && b <= 127) return { ok: false, error: 'Refused: Tailscale/CGNAT IPv4 address blocked.' };
    if (a === 169 && b === 254) return { ok: false, error: 'Refused: link-local metadata IP blocked.' };
  }
  return { ok: true, url: u.toString() };
}

export interface CompactUiElement {
  index: number;
  text: string;
  label: string;
  resourceId: string;
  className: string;
  clickable: boolean;
  editable: boolean;
  bounds: [number, number, number, number];
  center: [number, number];
}

/**
 * Extract the `<hierarchy ...>...</hierarchy>` XML block from `uiautomator dump` output,
 * stripping leading/trailing status chatter (such as `"UI hierchary dumped to: /dev/tty"`).
 */
export function extractUiHierarchyXml(raw: string): string | null {
  const s = String(raw ?? '');
  const start = s.indexOf('<hierarchy');
  if (start < 0) return null;
  const endTag = '</hierarchy>';
  const end = s.lastIndexOf(endTag);
  if (end > start) {
    return s.slice(start, end + endTag.length);
  }
  const selfClose = s.indexOf('/>', start);
  if (selfClose > start) {
    return s.slice(start, selfClose + 2);
  }
  return s.slice(start);
}

/**
 * Parse Android uiautomator XML dump into a compact indexed element list for low-token LLM consumption.
 * Filters out empty non-interactive layout containers.
 */
export function parseUiDumpXml(xml: string, maxElements = 80): CompactUiElement[] {
  const cleanXml = extractUiHierarchyXml(xml) ?? xml;
  const cap = Math.max(1, Math.min(200, Math.round(maxElements || 80)));
  const out: CompactUiElement[] = [];
  const nodeRe = /<node\b([^>]+?)\/?>/g;
  let m: RegExpExecArray | null;
  const attr = (attrs: string, name: string): string => {
    const re = new RegExp(`\\b${name}="([^"]*)"`);
    const hit = re.exec(attrs);
    return hit ? hit[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>') : '';
  };

  while ((m = nodeRe.exec(cleanXml)) !== null) {
    if (out.length >= cap) break;
    const attrs = m[1];
    const boundsStr = attr(attrs, 'bounds');
    const bm = /^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/.exec(boundsStr);
    if (!bm) continue;
    const x1 = Number(bm[1]), y1 = Number(bm[2]), x2 = Number(bm[3]), y2 = Number(bm[4]);
    if (x2 <= x1 || y2 <= y1) continue;

    const text = attr(attrs, 'text').trim().slice(0, 160);
    const label = attr(attrs, 'content-desc').trim().slice(0, 160);
    const resourceId = attr(attrs, 'resource-id').replace(/^[^/]+\//, '').slice(0, 80);
    const className = attr(attrs, 'class').split('.').pop() || '';
    const clickable = attr(attrs, 'clickable') === 'true';
    const editable = className.toLowerCase().includes('edittext');

    if (!text && !label && !clickable && !editable) continue;
    out.push({
      index: out.length + 1,
      text,
      label,
      resourceId,
      className,
      clickable,
      editable,
      bounds: [x1, y1, x2, y2],
      center: [Math.round((x1 + x2) / 2), Math.round((y1 + y2) / 2)],
    });
  }
  return out;
}
