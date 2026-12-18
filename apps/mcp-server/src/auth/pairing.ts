import crypto from 'node:crypto';
import { hashToken, loadConfig, randomToken, updateConfig, type PairedDevice } from '../config/config.js';

/** Unambiguous characters for codes people read and type. */
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const PAIRING_CODE_TTL_MS = 10 * 60 * 1000;
const MAX_FAILED_ATTEMPTS = 5;
const MAX_PAIRINGS_PER_CODE = 2;

export interface PairingCode {
  code: string;
  expiresAt: number;
}

export function generatePairingCode(): string {
  const bytes = crypto.randomBytes(8);
  let out = '';
  for (let i = 0; i < 8; i += 1) out += CODE_ALPHABET[bytes[i]! % CODE_ALPHABET.length];
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}

export function normalizeCode(input: string): string {
  return input.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

/**
 * Short-lived pairing codes and long-lived device tokens.
 *
 * A code is shown to the user by the CLI or by Claude. It pairs at most two
 * components (the extension and the plugin), expires after ten minutes, and is
 * discarded after five wrong guesses, so it cannot be brute-forced by a web page.
 * Device tokens are random 256-bit values; only their SHA-256 hash is stored.
 */
export class PairingManager {
  private active: { code: string; expiresAt: number; uses: number } | null = null;
  private failed = 0;

  constructor(private readonly now: () => number = Date.now) {}

  create(): PairingCode {
    const code = generatePairingCode();
    this.active = { code: normalizeCode(code), expiresAt: this.now() + PAIRING_CODE_TTL_MS, uses: 0 };
    this.failed = 0;
    return { code, expiresAt: this.active.expiresAt };
  }

  current(): PairingCode | null {
    if (!this.active || this.active.expiresAt <= this.now()) return null;
    const c = this.active.code;
    return { code: `${c.slice(0, 4)}-${c.slice(4)}`, expiresAt: this.active.expiresAt };
  }

  /** Redeems a code. Returns the new device token, or an error message. */
  redeem(
    input: string,
    role: 'extension' | 'figma',
    label: string,
  ): { ok: true; token: string; device: PairedDevice } | { ok: false; message: string } {
    const active = this.active;
    if (!active || active.expiresAt <= this.now()) {
      this.active = null;
      return { ok: false, message: 'No active pairing code. Run "figmafy-mcp pair" or ask Claude for a pairing code.' };
    }
    if (!safeEqual(normalizeCode(input), active.code)) {
      this.failed += 1;
      if (this.failed >= MAX_FAILED_ATTEMPTS) {
        this.active = null;
        return { ok: false, message: 'Too many wrong codes. Generate a new pairing code.' };
      }
      return { ok: false, message: 'Pairing code is incorrect.' };
    }
    active.uses += 1;
    if (active.uses >= MAX_PAIRINGS_PER_CODE) this.active = null;

    const token = randomToken();
    const device: PairedDevice = {
      id: crypto.randomUUID(),
      role,
      label: label.slice(0, 80) || (role === 'extension' ? 'Chrome Extension' : 'Figma Plugin'),
      tokenHash: hashToken(token),
      createdAt: new Date(this.now()).toISOString(),
    };
    updateConfig(config => {
      config.devices.push(device);
      // Keep the list bounded: drop the oldest devices of the same role beyond 10.
      const sameRole = config.devices.filter(d => d.role === role);
      if (sameRole.length > 10) {
        const drop = new Set(sameRole.slice(0, sameRole.length - 10).map(d => d.id));
        config.devices = config.devices.filter(d => !drop.has(d.id));
      }
    });
    return { ok: true, token, device };
  }
}

/** Finds the paired device for a token presented in `hello`. */
export function authenticateDevice(token: string, role: 'extension' | 'figma'): PairedDevice | null {
  if (!token) return null;
  const hash = hashToken(token);
  const config = loadConfig();
  const device = config.devices.find(d => d.role === role && safeEqual(d.tokenHash, hash));
  return device ?? null;
}

export function authenticateAdmin(token: string): boolean {
  if (!token) return false;
  return safeEqual(token, loadConfig().adminToken);
}

export function touchDevice(id: string): void {
  try {
    updateConfig(config => {
      const device = config.devices.find(d => d.id === id);
      if (device) device.lastSeenAt = new Date().toISOString();
    });
  } catch {
    // Not critical.
  }
}
