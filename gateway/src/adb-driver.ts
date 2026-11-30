/**
 * Zero-shell-interpolation device driver for Android (ADB) and macOS iOS Simulator (simctl).
 * Uses `execFile` exclusively — never invokes a shell (`sh -c`).
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { parseUiDumpXml, type CompactUiElement } from './policy-core.js';

const execFileAsync = promisify(execFile);

export interface DeviceInfo {
  platform: 'android' | 'ios';
  serial: string;
  model: string;
  osVersion: string;
  width: number;
  height: number;
  connected: boolean;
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

const ANDROID_KEYCODES: Record<string, string> = {
  back: 'KEYCODE_BACK',
  home: 'KEYCODE_HOME',
  enter: 'KEYCODE_ENTER',
  tab: 'KEYCODE_TAB',
  delete: 'KEYCODE_DEL',
  volume_up: 'KEYCODE_VOLUME_UP',
  volume_down: 'KEYCODE_VOLUME_DOWN',
};

export class AdbDeviceDriver implements DeviceDriver {
  readonly backend = 'android-adb' as const;
  private readonly adbBin: string;
  private readonly defaultSerial: string;

  constructor(opts: { adbBin?: string; defaultSerial?: string } = {}) {
    this.adbBin = opts.adbBin || process.env.ADB_BIN || 'adb';
    this.defaultSerial = opts.defaultSerial || process.env.ANDROID_SERIAL || '';
  }

  private async resolveSerial(serial?: string): Promise<string> {
    const explicit = (serial || this.defaultSerial).trim();
    if (explicit) return explicit;
    const { stdout } = await execFileAsync(this.adbBin, ['devices'], { timeout: 8000 });
    for (const line of stdout.split('\n').slice(1)) {
      const m = /^(\S+)\s+device\b/.exec(line.trim());
      if (m) return m[1];
    }
    throw new Error('No online Android emulator or USB device found via ADB.');
  }

  private async adb(args: string[], serial?: string, timeout = 15_000): Promise<string> {
    const s = await this.resolveSerial(serial);
    const { stdout } = await execFileAsync(this.adbBin, ['-s', s, ...args], { timeout, maxBuffer: 12 * 1024 * 1024 });
    return stdout;
  }

  private async adbBuffer(args: string[], serial?: string, timeout = 15_000): Promise<Buffer> {
    const s = await this.resolveSerial(serial);
    const { stdout } = await execFileAsync(this.adbBin, ['-s', s, ...args], {
      timeout,
      encoding: 'buffer',
      maxBuffer: 16 * 1024 * 1024,
    });
    return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
  }

  async status(serial?: string): Promise<DeviceInfo> {
    try {
      const s = await this.resolveSerial(serial);
      const [model, osVersion, wmSize] = await Promise.all([
        this.adb(['shell', 'getprop', 'ro.product.model'], s, 5000).catch(() => 'Android'),
        this.adb(['shell', 'getprop', 'ro.build.version.release'], s, 5000).catch(() => ''),
        this.adb(['shell', 'wm', 'size'], s, 5000).catch(() => '1080x1920'),
      ]);
      const sm = /(\d+)x(\d+)/.exec(wmSize);
      return {
        platform: 'android',
        serial: s,
        model: model.trim() || 'Android',
        osVersion: osVersion.trim(),
        width: sm ? Number(sm[1]) : 1080,
        height: sm ? Number(sm[2]) : 1920,
        connected: true,
      };
    } catch {
      return {
        platform: 'android',
        serial: serial || this.defaultSerial || '',
        model: 'Disconnected',
        osVersion: '',
        width: 0,
        height: 0,
        connected: false,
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
    const s = await this.resolveSerial(serial);
    await this.adb(['shell', 'uiautomator', 'dump', '/sdcard/window_dump.xml'], s, 12_000);
    const xml = await this.adb(['exec-out', 'cat', '/sdcard/window_dump.xml'], s, 10_000);
    return parseUiDumpXml(xml, maxElements);
  }

  async screenshot(serial?: string): Promise<{ mimeType: string; dataBase64: string }> {
    const rawPng = await this.adbBuffer(['exec-out', 'screencap', '-p'], serial, 15_000);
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
