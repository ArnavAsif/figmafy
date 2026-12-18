import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BRIDGE_PORTS } from '@web2figma/shared-schema';

/** A paired Chrome Extension or Figma Plugin. Only a hash of its token is stored. */
export interface PairedDevice {
  id: string;
  role: 'extension' | 'figma';
  label: string;
  tokenHash: string;
  createdAt: string;
  lastSeenAt?: string;
}

export interface FigmafySettings {
  /** First port to try. The hub falls back through the remaining Figmafy ports. */
  port: number;
  /** Allow capture of localhost and private-network URLs (off by default). */
  allowPrivateNetwork: boolean;
  /** Days to keep captured designs on disk. */
  retentionDays: number;
  /** Largest captured design accepted over the bridge, in megabytes. */
  maxTransferMB: number;
  /** Retries per failed capture before giving up. */
  maxRetries: number;
  /** Default per-capture timeout in seconds. */
  captureTimeoutSec: number;
}

export interface FigmafyConfig {
  version: 1;
  /** Secret for controller processes and the CLI. Readable only by the current user. */
  adminToken: string;
  devices: PairedDevice[];
  settings: FigmafySettings;
}

export const DEFAULT_SETTINGS: FigmafySettings = {
  port: BRIDGE_PORTS[0],
  allowPrivateNetwork: false,
  retentionDays: 7,
  maxTransferMB: 256,
  maxRetries: 2,
  captureTimeoutSec: 180,
};

export const SETTING_DESCRIPTIONS: Record<keyof FigmafySettings, string> = {
  port: `First bridge port (${BRIDGE_PORTS.join(', ')}). The Figma plugin can only reach these ports.`,
  allowPrivateNetwork: 'Allow capturing localhost and private network addresses (true/false).',
  retentionDays: 'Days to keep captured designs on disk (1-90).',
  maxTransferMB: 'Largest captured design accepted from the extension, in MB (16-1024).',
  maxRetries: 'Automatic retries for a failed capture (0-5).',
  captureTimeoutSec: 'Timeout for one capture in seconds (30-900).',
};

export function figmafyHome(): string {
  return process.env.FIGMAFY_HOME || path.join(os.homedir(), '.figmafy');
}

export function configPath(): string {
  return path.join(figmafyHome(), 'config.json');
}

export function ensureHome(): string {
  const home = figmafyHome();
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  for (const dir of ['jobs', 'captures']) {
    fs.mkdirSync(path.join(home, dir), { recursive: true, mode: 0o700 });
  }
  return home;
}

export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function writeFileAtomic(file: string, contents: string): void {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, contents, { mode: 0o600 });
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Windows ignores POSIX modes; the file lives in the user's profile.
  }
}

export function validateSetting(key: string, raw: string | number | boolean): FigmafySettings[keyof FigmafySettings] {
  const num = (min: number, max: number) => {
    const value = typeof raw === 'number' ? raw : Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new Error(`${key} must be a whole number from ${min} to ${max}.`);
    }
    return value;
  };
  switch (key as keyof FigmafySettings) {
    case 'port': {
      const value = num(1, 65535);
      if (!(BRIDGE_PORTS as readonly number[]).includes(value)) {
        throw new Error(`port must be one of ${BRIDGE_PORTS.join(', ')} so the Figma plugin can connect.`);
      }
      return value;
    }
    case 'allowPrivateNetwork': {
      if (raw === true || raw === 'true') return true;
      if (raw === false || raw === 'false') return false;
      throw new Error('allowPrivateNetwork must be true or false.');
    }
    case 'retentionDays':
      return num(1, 90);
    case 'maxTransferMB':
      return num(16, 1024);
    case 'maxRetries':
      return num(0, 5);
    case 'captureTimeoutSec':
      return num(30, 900);
    default:
      throw new Error(`Unknown setting "${key}". Known settings: ${Object.keys(DEFAULT_SETTINGS).join(', ')}.`);
  }
}

function normalize(raw: unknown): FigmafyConfig {
  const input = (raw && typeof raw === 'object' ? raw : {}) as Partial<FigmafyConfig>;
  const settings: FigmafySettings = { ...DEFAULT_SETTINGS };
  for (const key of Object.keys(DEFAULT_SETTINGS) as Array<keyof FigmafySettings>) {
    const value = input.settings?.[key];
    if (value === undefined) continue;
    try {
      (settings as unknown as Record<string, unknown>)[key] = validateSetting(key, value);
    } catch {
      // Keep the default for invalid stored values.
    }
  }
  const devices = Array.isArray(input.devices)
    ? input.devices.filter(
        (d): d is PairedDevice =>
          !!d && typeof d.id === 'string' && typeof d.tokenHash === 'string' &&
          (d.role === 'extension' || d.role === 'figma'),
      )
    : [];
  return {
    version: 1,
    adminToken: typeof input.adminToken === 'string' && input.adminToken.length >= 32 ? input.adminToken : randomToken(),
    devices,
    settings,
  };
}

/** Loads the config, creating it with fresh secrets on first use. */
export function loadConfig(): FigmafyConfig {
  ensureHome();
  const file = configPath();
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    raw = undefined;
  }
  const config = normalize(raw);
  if (!raw || JSON.stringify(raw) !== JSON.stringify(config)) saveConfig(config);
  return config;
}

export function saveConfig(config: FigmafyConfig): void {
  ensureHome();
  writeFileAtomic(configPath(), `${JSON.stringify(config, null, 2)}\n`);
}

/** Applies a change to the latest on-disk config (other processes may have written it). */
export function updateConfig(mutate: (config: FigmafyConfig) => void): FigmafyConfig {
  const config = loadConfig();
  mutate(config);
  saveConfig(config);
  return config;
}

/** A copy that is safe to print: secrets are replaced. */
export function redactedConfig(config: FigmafyConfig): Record<string, unknown> {
  return {
    configFile: configPath(),
    settings: config.settings,
    adminToken: '(hidden)',
    devices: config.devices.map(d => ({
      id: d.id, role: d.role, label: d.label, createdAt: d.createdAt, lastSeenAt: d.lastSeenAt ?? 'never',
    })),
  };
}
