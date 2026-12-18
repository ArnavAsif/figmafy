/**
 * Figmafy local automation bridge protocol.
 *
 * The Figmafy MCP server runs a WebSocket hub on localhost. The Chrome Extension
 * (role `extension`) and the Figma Plugin UI (role `figma`) connect to it, as do
 * additional MCP server processes (role `controller`) when another process already
 * owns the port. Every frame is a JSON text message described by `BridgeMessage`.
 *
 * Large payloads (captured designs) travel as ordered `chunk` frames that share a
 * transfer id; the request or response that needs the payload names that id in its
 * `transfer` field and is sent after the final chunk.
 */

export const BRIDGE_PROTOCOL_VERSION = 1;
export const BRIDGE_DEFAULT_PORT = 3847;
/** Ports tried in order. The Figma manifest allows exactly these. */
export const BRIDGE_PORTS = [3847, 3848, 3849, 3850] as const;
/** Characters per chunk frame. Keeps every frame well under the frame size limit. */
export const BRIDGE_CHUNK_CHARS = 512 * 1024;
/** Hard limit for a single non-chunk frame. */
export const BRIDGE_MAX_FRAME_BYTES = 2 * 1024 * 1024;
export const BRIDGE_HEALTH_PATH = '/figmafy/health';
export const BRIDGE_APP_ID = 'figmafy-mcp';
/** Components send an application-level ping this often (keeps the MV3 worker alive). */
export const BRIDGE_KEEPALIVE_MS = 20_000;

export type BridgeRole = 'extension' | 'figma' | 'controller';

export interface BridgeError {
  code: BridgeErrorCode;
  message: string;
}

export type BridgeErrorCode =
  | 'BAD_REQUEST'
  | 'UNAUTHORIZED'
  | 'NOT_CONNECTED'
  | 'TIMEOUT'
  | 'CANCELLED'
  | 'BUSY'
  | 'PERMISSION_REQUIRED'
  | 'AUTOMATION_DISABLED'
  | 'BATCH_DISABLED'
  | 'INVALID_URL'
  | 'NAVIGATION_FAILED'
  | 'SELECTOR_NOT_FOUND'
  | 'CAPTURE_FAILED'
  | 'IMPORT_FAILED'
  | 'IMPORTS_DISABLED'
  | 'NODE_NOT_FOUND'
  | 'PAYLOAD_TOO_LARGE'
  | 'RATE_LIMITED'
  | 'UNSUPPORTED'
  | 'INTERNAL';

export interface BridgeClientInfo {
  name: string;
  version: string;
  /** Figma only: current file name as reported by `figma.root.name`. */
  fileName?: string;
  /** Figma only: present when the plugin may read `figma.fileKey`. */
  fileKey?: string;
  currentPageName?: string;
  /** Figma only: the user allows Claude to add frames to this file. */
  acceptImports?: boolean;
  /** Extension only: optional `<all_urls>` host permission granted. */
  hostPermission?: boolean;
  allowBatch?: boolean;
  userAgent?: string;
}

export type BridgeMessage =
  | {
      type: 'hello';
      role: BridgeRole;
      protocol: number;
      token: string;
      client: BridgeClientInfo;
    }
  | {
      type: 'pair';
      role: Exclude<BridgeRole, 'controller'>;
      protocol: number;
      code: string;
      label: string;
      client: BridgeClientInfo;
    }
  | {
      type: 'welcome';
      protocol: number;
      serverVersion: string;
      sessionId: string;
      /** Only sent once, in reply to a successful `pair`. */
      token?: string;
      deviceId?: string;
    }
  | { type: 'denied'; code: BridgeErrorCode; message: string }
  | {
      type: 'req';
      id: string;
      method: string;
      params?: unknown;
      transfer?: string;
      /** Controller only: which component should receive the request. */
      target?: { role: 'extension' | 'figma' | 'hub'; sessionId?: string };
    }
  | {
      type: 'res';
      id: string;
      ok: boolean;
      result?: unknown;
      error?: BridgeError;
      transfer?: string;
    }
  | { type: 'event'; id: string; name: string; data?: unknown }
  | { type: 'chunk'; tid: string; seq: number; last: boolean; data: string }
  | { type: 'cancel'; id: string }
  | { type: 'info'; client: Partial<BridgeClientInfo> }
  | { type: 'ping'; t: number }
  | { type: 'pong'; t: number };

const MESSAGE_TYPES = new Set([
  'hello', 'pair', 'welcome', 'denied', 'req', 'res', 'event', 'chunk', 'cancel', 'info', 'ping', 'pong',
]);

function isString(value: unknown, max = 4096): value is string {
  return typeof value === 'string' && value.length <= max;
}

/**
 * Structural validation for an incoming frame. Returns `null` for anything that is
 * not a well-formed Figmafy bridge message. Payload contents are validated by the
 * method handlers.
 */
export function parseBridgeMessage(raw: string): BridgeMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const msg = value as Record<string, unknown>;
  if (!isString(msg.type, 16) || !MESSAGE_TYPES.has(msg.type)) return null;
  if (Object.prototype.hasOwnProperty.call(msg, '__proto__')) return null;

  switch (msg.type) {
    case 'hello':
      if (!isString(msg.role, 16) || !isString(msg.token, 256) || typeof msg.protocol !== 'number') return null;
      if (!msg.client || typeof msg.client !== 'object') return null;
      break;
    case 'pair':
      if (!isString(msg.role, 16) || !isString(msg.code, 32) || !isString(msg.label, 120)) return null;
      if (typeof msg.protocol !== 'number' || !msg.client || typeof msg.client !== 'object') return null;
      break;
    case 'req':
      if (!isString(msg.id, 80) || !isString(msg.method, 64)) return null;
      if (msg.transfer !== undefined && !isString(msg.transfer, 80)) return null;
      break;
    case 'res':
      if (!isString(msg.id, 80) || typeof msg.ok !== 'boolean') return null;
      if (msg.transfer !== undefined && !isString(msg.transfer, 80)) return null;
      break;
    case 'event':
      if (!isString(msg.id, 80) || !isString(msg.name, 64)) return null;
      break;
    case 'chunk':
      if (!isString(msg.tid, 80) || typeof msg.seq !== 'number' || typeof msg.last !== 'boolean') return null;
      if (typeof msg.data !== 'string') return null;
      break;
    case 'cancel':
      if (!isString(msg.id, 80)) return null;
      break;
    case 'info':
      if (!msg.client || typeof msg.client !== 'object') return null;
      break;
    case 'ping':
    case 'pong':
      if (typeof msg.t !== 'number') return null;
      break;
    default:
      break;
  }
  return msg as unknown as BridgeMessage;
}

/** Splits a string payload into ordered chunk frames. */
export function chunkPayload(
  tid: string,
  payload: string,
  chunkChars = BRIDGE_CHUNK_CHARS,
): Array<Extract<BridgeMessage, { type: 'chunk' }>> {
  const frames: Array<Extract<BridgeMessage, { type: 'chunk' }>> = [];
  const total = Math.max(1, Math.ceil(payload.length / chunkChars));
  for (let seq = 0; seq < total; seq += 1) {
    frames.push({
      type: 'chunk',
      tid,
      seq,
      last: seq === total - 1,
      data: payload.slice(seq * chunkChars, (seq + 1) * chunkChars),
    });
  }
  return frames;
}

/**
 * Reassembles chunked transfers with ordering and size checks. One instance is
 * kept per connection, so transfers from different peers never mix.
 */
export class ChunkAssembler {
  private readonly pending = new Map<string, { parts: string[]; size: number; done: boolean; at: number }>();

  constructor(
    private readonly maxChars: number,
    private readonly maxConcurrent = 8,
  ) {}

  /** Returns an error message when the chunk is rejected. */
  push(frame: Extract<BridgeMessage, { type: 'chunk' }>): string | null {
    let entry = this.pending.get(frame.tid);
    if (!entry) {
      if (frame.seq !== 0) return 'Chunk transfer started out of order.';
      if (this.pending.size >= this.maxConcurrent) return 'Too many concurrent transfers.';
      entry = { parts: [], size: 0, done: false, at: Date.now() };
      this.pending.set(frame.tid, entry);
    }
    if (entry.done) return 'Chunk received after transfer completed.';
    if (frame.seq !== entry.parts.length) {
      this.pending.delete(frame.tid);
      return 'Chunk received out of order.';
    }
    entry.size += frame.data.length;
    if (entry.size > this.maxChars) {
      this.pending.delete(frame.tid);
      return 'Transfer exceeds the configured size limit.';
    }
    entry.parts.push(frame.data);
    if (frame.last) entry.done = true;
    return null;
  }

  /** Takes a completed transfer, or returns undefined when it is missing or incomplete. */
  take(tid: string): string | undefined {
    const entry = this.pending.get(tid);
    if (!entry || !entry.done) return undefined;
    this.pending.delete(tid);
    return entry.parts.join('');
  }

  /** Drops transfers that never completed. */
  prune(maxAgeMs: number): void {
    const now = Date.now();
    for (const [tid, entry] of this.pending) {
      if (now - entry.at > maxAgeMs) this.pending.delete(tid);
    }
  }

  clear(): void {
    this.pending.clear();
  }
}

/** Parameters for the extension `capture` method. */
export interface BridgeCaptureParams {
  url?: string;
  /** Capture an existing tab instead of opening a dedicated window. */
  tabId?: number;
  width?: number;
  height?: number;
  mode: 'full-page' | 'visible-viewport' | 'selected-section' | 'multi-section';
  selectors?: string[];
  settleMs?: number;
  timeoutMs?: number;
  batch?: boolean;
  options?: {
    includeImages?: boolean;
    includeSvgs?: boolean;
    includeBackgroundImages?: boolean;
    hideWidgets?: boolean;
    pauseAnimations?: boolean;
    maxNodes?: number;
    maxScrollSteps?: number;
  };
}

/** Summary returned with a capture; the full document travels as the transfer payload. */
export interface BridgeCaptureResult {
  url: string;
  finalUrl: string;
  title: string;
  viewportWidth: number;
  viewportHeight: number;
  widthMatched: boolean;
  durationMs: number;
}

/** Target placement for the figma `import` method. */
export interface BridgeImportTarget {
  pageName?: string;
  frameName?: string;
  /** Idempotency key stored on the root frame as plugin data. */
  key?: string;
  /** When false (default) an existing frame with the same key is reused, not duplicated. */
  reimport?: boolean;
}

export interface BridgeImportParams {
  format: 'zip-base64' | 'json';
  target: BridgeImportTarget;
  options?: { applyAutoLayout?: boolean; createMissingImagePlaceholders?: boolean; scale?: number };
}

export interface BridgeImportResult {
  skipped: boolean;
  nodeId: string;
  pageId: string;
  pageName: string;
  frameName: string;
  fileName: string;
  fileKey?: string;
  report?: {
    createdCount: number;
    failedCount: number;
    importedAssetsCount: number;
    missingAssets: string[];
    fontFallbacks: Array<{ requested: string; used: string; count: number }>;
    textWrappingMismatches: number;
    importErrors: number;
    warnings: string[];
    durationMs: number;
  };
}

export interface BridgeVerifyResult {
  exists: boolean;
  nodeId: string;
  name?: string;
  pageName?: string;
  width?: number;
  height?: number;
  descendantCount?: number;
  textCount?: number;
  emptyTextCount?: number;
  imageFillCount?: number;
  vectorCount?: number;
  frameCount?: number;
  autoLayoutCount?: number;
  hiddenCount?: number;
}

/** Turns arbitrary page titles or paths into safe, readable Figma names. */
export function safeFigmaName(input: string, fallback = 'Untitled', max = 80): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = input.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return (cleaned || fallback).slice(0, max);
}
