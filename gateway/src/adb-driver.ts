/**
 * Zero-shell-interpolation device driver for Android (ADB) and macOS iOS Simulator (simctl).
 * Uses `execFile` exclusively — never invokes a shell (`sh -c`).
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { extractUiHierarchyXml, parseUiDumpXml, type CompactUiElement } from './policy-core.js';

const execFileAsync = promisify(execFile);

export interface DeviceInfo {
  platform: 'android' | 'ios';
  serial: string;
  model: string;
  osVersion: string;
  width: number;
  height: number;
  connected: boolean;
  booting?: boolean;
  activeApp?: string;
  detail?: string;
}

export interface DeviceDriver {
  backend: 'android-adb' | 'ios-simctl';
  status(serial?: string): Promise<DeviceInfo>;
  listApps(serial?: string): Promise<string[]>;
  getUiTree(serial?: string, maxElements?: number): Promise<CompactUiElement[]>;
  screenshot(serial?: string): Promise<{ mimeType: string; dataBase64: string }>;
  tap(x: number, y: number, serial?: string): Promise<void>;
  longPress(x: number, y: number, durationMs: number, serial?: string): Promise<void>;
  swipe(startX: number, startY: number, endX: number, endY: number, durationMs: number, serial?: string): Promise<void>;
  pressKey(key: string, serial?: string): Promise<void>;
  typeText(text: string, submit: boolean, serial?: string): Promise<void>;
  clearInput(serial?: string): Promise<void>;
  openApp(packageName: string, serial?: string): Promise<void>;
  openUrl(url: string, serial?: string): Promise<void>;
  installApkFromOwner?(apkPath: string, serial?: string): Promise<string>;
}

export interface AdbDeviceEntry {
  serial: string;
  state: string;
}

/** Parse `adb devices` output into structured serial + state entries. */
export function parseAdbDevices(stdout: string): AdbDeviceEntry[] {
  const entries: AdbDeviceEntry[] = [];
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^list of devices attached/i.test(line) || line.startsWith('*')) continue;
    const m = /^(\S+)\s+(\S+)/.exec(line);
    if (m) entries.push({ serial: m[1], state: m[2].toLowerCase() });
  }
  return entries;
}

/** True when an ADB serial is a TCP `host:port` target (e.g. `android-emulator:5555` or `172.31.240.10:5555`). */
export function isNetworkAdbSerial(serial: string): boolean {
  const s = String(serial ?? '').trim();
  if (!s || s.startsWith('emulator-')) return false;
  return /^[^/\s:]+:\d{2,5}$/.test(s);
}

/** Extract foreground Android package name from `dumpsys window` / `dumpsys activity` text. */
export function extractForegroundPackage(dumpsysText: string): string | undefined {
  const m = /(?:mCurrentFocus|topResumedActivity|mResumedActivity)=[^\n]*?\s([a-zA-Z0-9._]+)\/[a-zA-Z0-9._$]+/.exec(
    String(dumpsysText ?? ''),
  );
  return m?.[1] || undefined;
}

/** Detect whether the current foreground Android window sets FLAG_SECURE (`isSecure=true` / `FLAG_SECURE`). */
export function hasFlagSecureWindow(dumpsysText: string): boolean {
  const txt = String(dumpsysText ?? '');
  if (!txt) return false;
  if (/\bisSecure=true\b/i.test(txt)) return true;
  // Look for FLAG_SECURE on the focused/visible app window entry
  return /\bFLAG_SECURE\b/.test(txt);
}

/** Repair CRLF-mangled PNG streams (`\r\r\n` -> `\r\n`) produced by legacy/PTY ADB transports. */
export function normalizePngBuffer(buf: Buffer): Buffer {
  if (
    buf.length > 16 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0d &&
    buf[6] === 0x0a &&
    buf[7] === 0x1a
  ) {
    const out: number[] = [];
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] === 0x0d && i + 1 < buf.length && buf[i + 1] === 0x0a) {
        continue;
      }
      out.push(buf[i]);
    }
    return Buffer.from(out);
  }
  return buf;
}

function isValidPngBuffer(buf: Buffer): boolean {
  return (
    buf.length > 64 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  );
}

const ANDROID_KEYCODES: Record<string, string> = {
  back: 'KEYCODE_BACK',
  home: 'KEYCODE_HOME',
  enter: 'KEYCODE_ENTER',
  tab: 'KEYCODE_TAB',
  delete: 'KEYCODE_DEL',
  volume_up: 'KEYCODE_VOLUME_UP',
  volume_down: 'KEYCODE_VOLUME_DOWN',
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type ExecFileFn = (
  cmd: string,
  args: string[],
  opts?: { timeout?: number; maxBuffer?: number; encoding?: BufferEncoding | 'buffer' },
) => Promise<{ stdout: string | Buffer; stderr: string | Buffer }>;

export class AdbDeviceDriver implements DeviceDriver {
  readonly backend = 'android-adb' as const;
  private readonly adbBin: string;
  private readonly defaultSerial: string;
  private readonly execFn: ExecFileFn;

  constructor(opts: { adbBin?: string; defaultSerial?: string; execFn?: ExecFileFn } = {}) {
    this.adbBin = opts.adbBin || process.env.ADB_BIN || 'adb';
    this.defaultSerial = (opts.defaultSerial ?? process.env.ANDROID_SERIAL ?? '').trim();
    this.execFn = opts.execFn ?? ((cmd, args, o) => execFileAsync(cmd, args, o as any));
  }

  private async listDevices(timeout = 6000): Promise<AdbDeviceEntry[]> {
    const { stdout } = await this.execFn(this.adbBin, ['devices'], { timeout });
    return parseAdbDevices(Buffer.isBuffer(stdout) ? stdout.toString('utf8') : stdout);
  }

  private async connectNetworkTarget(target: string, forceReconnect = false, timeout = 6000): Promise<void> {
    if (!isNetworkAdbSerial(target)) return;
    if (forceReconnect) {
      await this.execFn(this.adbBin, ['disconnect', target], { timeout: 4000 }).catch(() => {});
    }
    await this.execFn(this.adbBin, ['connect', target], { timeout }).catch(() => {});
  }

  /**
   * Ensure the target ADB device is genuinely online (`device` state in `adb devices`)
   * and optionally wait until Android finishes booting (`sys.boot_completed == 1`).
   */
  private async ensureReady(serial?: string, opts: { waitForBootMs?: number } = {}): Promise<string> {
    const explicit = (serial || this.defaultSerial).trim();
    const waitBudgetMs = Math.max(0, opts.waitForBootMs ?? 12_000);
    const deadline = Date.now() + waitBudgetMs;

    for (;;) {
      let devices = await this.listDevices();
      let chosen = explicit
        ? devices.find((d) => d.serial === explicit)
        : (devices.find((d) => d.state === 'device') ?? devices[0]);

      if (explicit && (!chosen || chosen.state !== 'device') && isNetworkAdbSerial(explicit)) {
        await this.connectNetworkTarget(explicit, chosen?.state === 'offline');
        devices = await this.listDevices();
        chosen = devices.find((d) => d.serial === explicit);
      }

      if (!chosen) {
        if (Date.now() < deadline) {
          await sleep(1500);
          continue;
        }
        throw new Error(
          explicit
            ? `Android device "${explicit}" is not reachable via ADB yet (the emulator container may still be starting or offline).`
            : 'No online Android emulator or USB device found via ADB.',
        );
      }

      if (chosen.state === 'unauthorized') {
        throw new Error(
          `Android device "${chosen.serial}" is unauthorized for ADB debugging. Accept the "Allow USB debugging?" prompt on the device screen.`,
        );
      }

      if (chosen.state !== 'device') {
        if (Date.now() < deadline) {
          if (isNetworkAdbSerial(chosen.serial)) {
            await this.connectNetworkTarget(chosen.serial, true);
          }
          await sleep(1500);
          continue;
        }
        throw new Error(`Android device "${chosen.serial}" is currently ${chosen.state} in ADB.`);
      }

      try {
        const bootRaw = await this.rawAdb(chosen.serial, ['shell', 'getprop', 'sys.boot_completed'], 5000);
        if (bootRaw.trim() === '1') {
          return chosen.serial;
        }
      } catch (err) {
        if (isNetworkAdbSerial(chosen.serial)) {
          await this.connectNetworkTarget(chosen.serial, true);
        }
        if (Date.now() >= deadline) {
          throw new Error(
            `Could not verify Android boot state on "${chosen.serial}": ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      if (Date.now() >= deadline) {
        throw new Error(
          'Android device is connected to ADB, but Android is still booting up (usually takes 30–60 seconds on first start). Try again shortly.',
        );
      }
      await sleep(1500);
    }
  }

  private async rawAdb(targetSerial: string, args: string[], timeout = 15_000): Promise<string> {
    const { stdout } = await this.execFn(this.adbBin, ['-s', targetSerial, ...args], {
      timeout,
      maxBuffer: 12 * 1024 * 1024,
    });
    return Buffer.isBuffer(stdout) ? stdout.toString('utf8') : stdout;
  }

  private async rawAdbBuffer(targetSerial: string, args: string[], timeout = 15_000): Promise<Buffer> {
    const { stdout } = await this.execFn(this.adbBin, ['-s', targetSerial, ...args], {
      timeout,
      encoding: 'buffer',
      maxBuffer: 24 * 1024 * 1024,
    });
    return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
  }

  private isTransientDisconnectError(err: unknown): boolean {
    const msg = (err instanceof Error ? err.message : String(err ?? '')).toLowerCase();
    return msg.includes('not found') || msg.includes('device offline') || msg.includes('closed') || msg.includes('protocol fault');
  }

  private async runTextOnSerial(targetSerial: string, args: string[], timeout = 15_000): Promise<string> {
    try {
      return await this.rawAdb(targetSerial, args, timeout);
    } catch (err) {
      if (isNetworkAdbSerial(targetSerial) && this.isTransientDisconnectError(err)) {
        await this.connectNetworkTarget(targetSerial, true);
        return this.rawAdb(targetSerial, args, timeout);
      }
      throw err;
    }
  }

  private async runBufferOnSerial(targetSerial: string, args: string[], timeout = 15_000): Promise<Buffer> {
    try {
      return await this.rawAdbBuffer(targetSerial, args, timeout);
    } catch (err) {
      if (isNetworkAdbSerial(targetSerial) && this.isTransientDisconnectError(err)) {
        await this.connectNetworkTarget(targetSerial, true);
        return this.rawAdbBuffer(targetSerial, args, timeout);
      }
      throw err;
    }
  }

  private async isFlagSecureActive(targetSerial: string): Promise<boolean> {
    try {
      const win = await this.rawAdb(targetSerial, ['shell', 'dumpsys', 'window', 'windows'], 5000);
      return hasFlagSecureWindow(win);
    } catch {
      return false;
    }
  }

  private async adb(args: string[], serial?: string, timeout = 15_000): Promise<string> {
    const s = await this.ensureReady(serial);
    return this.runTextOnSerial(s, args, timeout);
  }

  private async adbBuffer(args: string[], serial?: string, timeout = 15_000): Promise<Buffer> {
    const s = await this.ensureReady(serial);
    return this.runBufferOnSerial(s, args, timeout);
  }

  async status(serial?: string): Promise<DeviceInfo> {
    const explicit = (serial || this.defaultSerial).trim();
    try {
      let devices = await this.listDevices(4000);
      let chosen = explicit
        ? devices.find((d) => d.serial === explicit)
        : (devices.find((d) => d.state === 'device') ?? devices[0]);

      if (explicit && (!chosen || chosen.state !== 'device') && isNetworkAdbSerial(explicit)) {
        await this.connectNetworkTarget(explicit, chosen?.state === 'offline', 4000);
        devices = await this.listDevices(4000);
        chosen = devices.find((d) => d.serial === explicit);
      }

      if (!chosen) {
        return {
          platform: 'android',
          serial: explicit,
          model: 'Disconnected',
          osVersion: '',
          width: 0,
          height: 0,
          connected: false,
          booting: false,
          detail: explicit
            ? `No ADB connection to ${explicit} yet (emulator may still be starting or offline).`
            : 'No Android device detected via ADB.',
        };
      }

      if (chosen.state === 'unauthorized') {
        return {
          platform: 'android',
          serial: chosen.serial,
          model: 'Unauthorized',
          osVersion: '',
          width: 0,
          height: 0,
          connected: false,
          booting: false,
          detail: 'Accept the "Allow USB debugging?" authorization prompt on the device screen.',
        };
      }

      if (chosen.state !== 'device') {
        return {
          platform: 'android',
          serial: chosen.serial,
          model: 'Offline',
          osVersion: '',
          width: 0,
          height: 0,
          connected: false,
          booting: false,
          detail: `ADB reports device "${chosen.serial}" in state "${chosen.state}".`,
        };
      }

      const bootCompleted = (await this.rawAdb(chosen.serial, ['shell', 'getprop', 'sys.boot_completed'], 4000)).trim();
      if (bootCompleted !== '1') {
        return {
          platform: 'android',
          serial: chosen.serial,
          model: 'Booting Android…',
          osVersion: '',
          width: 0,
          height: 0,
          connected: false,
          booting: true,
          detail: 'Android system is still booting up (usually 30–60 seconds on first start).',
        };
      }

      const [model, osVersion, wmSize, windowFocus] = await Promise.all([
        this.rawAdb(chosen.serial, ['shell', 'getprop', 'ro.product.model'], 5000),
        this.rawAdb(chosen.serial, ['shell', 'getprop', 'ro.build.version.release'], 5000).catch(() => ''),
        this.rawAdb(chosen.serial, ['shell', 'wm', 'size'], 5000).catch(() => ''),
        this.rawAdb(chosen.serial, ['shell', 'dumpsys', 'window', 'displays'], 5000).catch(() => ''),
      ]);
      const sm = /(\d+)x(\d+)/.exec(wmSize);
      const activeApp = extractForegroundPackage(windowFocus);
      return {
        platform: 'android',
        serial: chosen.serial,
        model: model.trim() || 'Android',
        osVersion: osVersion.trim(),
        width: sm ? Number(sm[1]) : 1080,
        height: sm ? Number(sm[2]) : 1920,
        connected: true,
        booting: false,
        ...(activeApp ? { activeApp } : {}),
      };
    } catch (err) {
      return {
        platform: 'android',
        serial: explicit,
        model: 'Disconnected',
        osVersion: '',
        width: 0,
        height: 0,
        connected: false,
        booting: false,
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async listApps(serial?: string): Promise<string[]> {
    const out = await this.adb(['shell', 'pm', 'list', 'packages', '-3'], serial);
    return out
      .split('\n')
      .map((l) => l.trim().replace(/^package:/, ''))
      .filter(Boolean)
      .sort();
  }

  async getUiTree(serial?: string, maxElements = 80): Promise<CompactUiElement[]> {
    const s = await this.ensureReady(serial);
    await this.rawAdb(s, ['shell', 'input', 'keyevent', 'KEYCODE_WAKEUP'], 4000).catch(() => {});

    let xml: string | null = null;
    let lastErr = '';

    // 1. Prefer direct /dev/tty stream (avoids /sdcard read-only or scoped-storage permission failures)
    try {
      const ttyRaw = await this.runTextOnSerial(s, ['exec-out', 'uiautomator', 'dump', '--compressed', '/dev/tty'], 12_000)
        .catch(() => this.runTextOnSerial(s, ['exec-out', 'uiautomator', 'dump', '/dev/tty'], 12_000));
      xml = extractUiHierarchyXml(ttyRaw);
      if (!xml && ttyRaw.trim()) lastErr = ttyRaw.trim().slice(0, 160);
    } catch (e) {
      lastErr = e instanceof Error ? e.message : String(e);
    }

    // 2. Fallback to /data/local/tmp and /sdcard dump files
    if (!xml) {
      const dumpPaths = ['/data/local/tmp/window_dump.xml', '/sdcard/window_dump.xml'];
      for (const dumpPath of dumpPaths) {
        try {
          await this.runTextOnSerial(s, ['shell', 'uiautomator', 'dump', '--compressed', dumpPath], 12_000).catch(() =>
            this.runTextOnSerial(s, ['shell', 'uiautomator', 'dump', dumpPath], 12_000),
          );
          const candidate = await this.runTextOnSerial(s, ['exec-out', 'cat', dumpPath], 10_000);
          await this.rawAdb(s, ['shell', 'rm', '-f', dumpPath], 3000).catch(() => {});
          const extracted = extractUiHierarchyXml(candidate);
          if (extracted) {
            xml = extracted;
            break;
          }
          if (candidate.trim()) lastErr = candidate.trim().slice(0, 160);
        } catch (e) {
          lastErr = e instanceof Error ? e.message : String(e);
        }
      }
    }

    if (!xml) {
      if (await this.isFlagSecureActive(s)) {
        throw new Error(
          'Cannot inspect UI elements: the current Android window sets FLAG_SECURE (protected password, banking, or DRM screen). Ask the user to use Take Control in the Live Viewer.',
        );
      }
      throw new Error(`Could not dump Android UI accessibility tree${lastErr ? `: ${lastErr}` : '.'}`);
    }
    return parseUiDumpXml(xml, maxElements);
  }

  async screenshot(serial?: string): Promise<{ mimeType: string; dataBase64: string }> {
    const s = await this.ensureReady(serial);
    await this.rawAdb(s, ['shell', 'input', 'keyevent', 'KEYCODE_WAKEUP'], 4000).catch(() => {});

    let rawPng: Buffer = Buffer.alloc(0);
    let shotErrText = '';
    try {
      rawPng = normalizePngBuffer(await this.runBufferOnSerial(s, ['exec-out', 'screencap', '-p'], 15_000));
    } catch (e) {
      shotErrText = e instanceof Error ? e.message : String(e);
    }

    if (!isValidPngBuffer(rawPng)) {
      // Fallback: capture to /data/local/tmp on devices where exec-out screencap fails or truncates
      const tmpShotPath = '/data/local/tmp/smdb_shot.png';
      try {
        await this.runTextOnSerial(s, ['shell', 'screencap', '-p', tmpShotPath], 15_000);
        rawPng = normalizePngBuffer(await this.runBufferOnSerial(s, ['exec-out', 'cat', tmpShotPath], 15_000));
      } catch (e) {
        if (!shotErrText) shotErrText = e instanceof Error ? e.message : String(e);
      } finally {
        await this.rawAdb(s, ['shell', 'rm', '-f', tmpShotPath], 3000).catch(() => {});
      }
    }

    if (!isValidPngBuffer(rawPng)) {
      if (await this.isFlagSecureActive(s)) {
        throw new Error(
          'Cannot capture screenshot: the current Android window sets FLAG_SECURE (protected password, banking, or DRM screen). Ask the user to view or interact via Take Control in the Live Viewer.',
        );
      }
      const preview = rawPng.subarray(0, 160).toString('utf8').replace(/\s+/g, ' ').trim() || shotErrText.replace(/\s+/g, ' ').trim().slice(0, 160);
      throw new Error(
        `Android screencap did not return a valid PNG image${preview ? ` (${preview})` : ' (screen may be locked or still initializing)'}.`,
      );
    }

    // Compress/downscale via ffmpeg if installed (cuts ~1.5 MB PNG -> ~50 KB JPEG for fast vision LLM use).
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smdb-shot-'));
    try {
      const inPng = path.join(tmpDir, 'in.png');
      const outJpg = path.join(tmpDir, 'out.jpg');
      fs.writeFileSync(inPng, rawPng);
      try {
        await execFileAsync(
          'ffmpeg',
          ['-y', '-i', inPng, '-vf', 'scale=540:-2', '-q:v', '5', outJpg],
          { timeout: 8000 },
        );
        const jpg = fs.readFileSync(outJpg);
        if (jpg.length > 0 && jpg.length < rawPng.length) {
          return { mimeType: 'image/jpeg', dataBase64: jpg.toString('base64') };
        }
      } catch {
        /* ffmpeg optional: fall back to PNG */
      }
      return { mimeType: 'image/png', dataBase64: rawPng.toString('base64') };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  async tap(x: number, y: number, serial?: string): Promise<void> {
    await this.adb(['shell', 'input', 'tap', String(Math.round(x)), String(Math.round(y))], serial);
  }

  async longPress(x: number, y: number, durationMs: number, serial?: string): Promise<void> {
    const rx = String(Math.round(x));
    const ry = String(Math.round(y));
    const d = String(Math.max(400, Math.min(3000, Math.round(durationMs || 800))));
    await this.adb(['shell', 'input', 'swipe', rx, ry, rx, ry, d], serial);
  }

  async swipe(startX: number, startY: number, endX: number, endY: number, durationMs: number, serial?: string): Promise<void> {
    const d = String(Math.max(100, Math.min(2000, Math.round(durationMs || 300))));
    await this.adb(
      ['shell', 'input', 'swipe', String(Math.round(startX)), String(Math.round(startY)), String(Math.round(endX)), String(Math.round(endY)), d],
      serial,
    );
  }

  async pressKey(key: string, serial?: string): Promise<void> {
    const code = ANDROID_KEYCODES[key];
    if (!code) throw new Error(`Unsupported key "${key}".`);
    await this.adb(['shell', 'input', 'keyevent', code], serial);
  }

  async typeText(text: string, submit: boolean, serial?: string): Promise<void> {
    const clean = text.slice(0, 500);
    // Android `input text` requires escaping spaces as %s and shell metacharacters.
    const escaped = clean.replace(/([\\"'`$&|;<>()?*[\]{}!#])/g, '\\$1').replace(/ /g, '%s');
    await this.adb(['shell', 'input', 'text', escaped], serial);
    if (submit) {
      await this.adb(['shell', 'input', 'keyevent', 'KEYCODE_ENTER'], serial);
    }
  }

  async clearInput(serial?: string): Promise<void> {
    await this.adb(['shell', 'input', 'keyevent', 'KEYCODE_MOVE_END'], serial);
    await this.adb(['shell', 'input', 'keyevent', '--longpress', 'KEYCODE_DEL'], serial);
  }

  async openApp(packageName: string, serial?: string): Promise<void> {
    await this.adb(['shell', 'monkey', '-p', packageName, '-c', 'android.intent.category.LAUNCHER', '1'], serial);
  }

  async openUrl(url: string, serial?: string): Promise<void> {
    await this.adb(['shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', url], serial);
  }

  /** Owner-only APK install (never exposed to MCP tools). */
  async installApkFromOwner(apkPath: string, serial?: string): Promise<string> {
    return this.adb(['install', '-r', apkPath], serial, 90_000);
  }
}
