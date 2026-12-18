import { base64ToUint8Array, importDesignFromZip, parseDataUri, uint8ArrayToBase64 } from '@web2figma/asset-manager';
import {
  APP_VERSION,
  BRIDGE_KEEPALIVE_MS,
  BRIDGE_PORTS,
  BRIDGE_PROTOCOL_VERSION,
  ChunkAssembler,
  chunkPayload,
  parseBridgeMessage,
  validateWeb2FigmaDocument,
  type BridgeClientInfo,
  type BridgeErrorCode,
  type BridgeImportParams,
  type BridgeImportResult,
  type BridgeMessage,
} from '@web2figma/shared-schema';
import {
  DEFAULT_FIGMA_IMPORT_OPTIONS,
  type BridgeCallMethod,
  type FileInfo,
  type ImportSummaryReport,
  type PluginToUiMessage,
  type UiToPluginMessage,
} from '../messages.js';

/**
 * Connects the open Figmafy plugin to the local Figmafy MCP server so Claude can
 * import captures into this file. The connection only exists while the plugin is
 * open; Figma does not let other software start or keep a plugin running.
 */

const STORAGE_KEY = 'figmafy_mcp_v1';
const MAX_TRANSFER_CHARS = 400 * 1024 * 1024;

interface StoredSettings {
  enabled: boolean;
  token?: string;
  acceptImports: boolean;
  port: number | 'auto';
}

export interface BridgeActivity {
  label: string;
  percent: number;
}

export interface RecentImport {
  frameName: string;
  pageName: string;
  skipped: boolean;
  at: number;
}

export interface PluginBridgeState {
  ready: boolean;
  enabled: boolean;
  paired: boolean;
  acceptImports: boolean;
  port: number | 'auto';
  state: 'disabled' | 'unpaired' | 'connecting' | 'connected' | 'disconnected' | 'error';
  connectedPort?: number;
  serverVersion?: string;
  error?: string;
  file?: FileInfo;
  activity?: BridgeActivity;
  recent: RecentImport[];
  lastTestMs?: number;
}

class CallFailure extends Error {
  constructor(readonly code: BridgeErrorCode, message: string) {
    super(message);
  }
}

function postToPlugin(msg: UiToPluginMessage): void {
  parent.postMessage({ pluginMessage: msg }, '*');
}

function randomId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

async function decodeImage(bytes: Uint8Array, mime: string): Promise<ImageBitmap> {
  return createImageBitmap(new Blob([bytes.slice()], { type: mime }));
}

export class PluginBridge {
  private settings: StoredSettings = { enabled: false, acceptImports: true, port: 'auto' };
  private snapshot: PluginBridgeState = {
    ready: false, enabled: false, paired: false, acceptImports: true, port: 'auto', state: 'disabled', recent: [],
  };
  private ws: WebSocket | null = null;
  private readonly listeners = new Set<(state: PluginBridgeState) => void>();
  private readonly calls = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private readonly imports = new Map<string, {
    resolve: (report: ImportSummaryReport) => void;
    reject: (e: Error) => void;
    onProgress: (p: { processed: number; total: number; message: string }) => void;
  }>();
  private readonly aborts = new Map<string, AbortController>();
  private assembler = new ChunkAssembler(MAX_TRANSFER_CHARS);
  private keepalive?: ReturnType<typeof setInterval>;
  private fileTimer?: ReturnType<typeof setInterval>;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private backoffMs = 1000;
  private manualClose = false;
  private pingWaiter: (() => void) | null = null;

  subscribe(listener: (state: PluginBridgeState) => void): () => void {
    this.listeners.add(listener);
    listener(this.snapshot);
    return () => this.listeners.delete(listener);
  }

  private update(partial: Partial<PluginBridgeState>): void {
    this.snapshot = { ...this.snapshot, ...partial };
    for (const listener of this.listeners) listener(this.snapshot);
  }

  /** Routes sandbox replies. Returns true when the message belonged to the bridge. */
  handlePluginMessage(msg: PluginToUiMessage): boolean {
    if (msg.type === 'BRIDGE_RESULT') {
      const call = this.calls.get(msg.requestId);
      if (call) {
        this.calls.delete(msg.requestId);
        if (msg.ok) call.resolve(msg.result);
        else call.reject(new CallFailure((msg.code as BridgeErrorCode) ?? 'INTERNAL', msg.error ?? 'Figma call failed.'));
      }
      return true;
    }
    if (msg.type === 'FILE_INFO') {
      this.setFile(msg.info);
      return false;
    }
    if ((msg.type === 'IMPORT_PROGRESS' || msg.type === 'IMPORT_COMPLETE' || msg.type === 'IMPORT_ERROR' || msg.type === 'IMPORT_CANCELLED') && msg.requestId) {
      const waiter = this.imports.get(msg.requestId);
      if (!waiter) return true;
      if (msg.type === 'IMPORT_PROGRESS') waiter.onProgress(msg.payload);
      else {
        this.imports.delete(msg.requestId);
        if (msg.type === 'IMPORT_COMPLETE') waiter.resolve(msg.report);
        else if (msg.type === 'IMPORT_ERROR') waiter.reject(new CallFailure('IMPORT_FAILED', msg.error));
        else waiter.reject(new CallFailure('CANCELLED', 'Import cancelled.'));
      }
      return true;
    }
    return false;
  }

  private call<T>(method: BridgeCallMethod, params: Record<string, unknown> = {}): Promise<T> {
    const requestId = randomId();
    return new Promise<T>((resolve, reject) => {
      this.calls.set(requestId, { resolve: v => resolve(v as T), reject });
      postToPlugin({ type: 'BRIDGE_CALL', requestId, method, params });
    });
  }

  private setFile(info: FileInfo): void {
    const changed = JSON.stringify(info) !== JSON.stringify(this.snapshot.file);
    this.update({ file: info });
    if (changed) this.sendInfo();
  }

  private clientInfo(): BridgeClientInfo {
    return {
      name: 'Figmafy Figma Plugin',
      version: APP_VERSION,
      fileName: this.snapshot.file?.fileName,
      fileKey: this.snapshot.file?.fileKey,
      currentPageName: this.snapshot.file?.currentPageName,
      acceptImports: this.settings.acceptImports,
    };
  }

  private sendInfo(): void {
    this.send({ type: 'info', client: this.clientInfo() });
  }

  private send(msg: BridgeMessage): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  private async persist(): Promise<void> {
    await this.call('storageSet', { key: STORAGE_KEY, value: this.settings });
    this.update({
      enabled: this.settings.enabled,
      paired: !!this.settings.token,
      acceptImports: this.settings.acceptImports,
      port: this.settings.port,
    });
  }

  async init(): Promise<void> {
    // Safe to call again after dispose (React development mode remounts effects).
    if (this.fileTimer) clearInterval(this.fileTimer);
    this.manualClose = false;
    try {
      const stored = await this.call<Partial<StoredSettings> | null>('storageGet', { key: STORAGE_KEY });
      if (stored && typeof stored === 'object') this.settings = { ...this.settings, ...stored };
      this.setFile(await this.call<FileInfo>('getFileInfo'));
    } catch {
      // Keep defaults.
    }
    this.update({
      ready: true,
      enabled: this.settings.enabled,
      paired: !!this.settings.token,
      acceptImports: this.settings.acceptImports,
      port: this.settings.port,
    });
    // Figma has no rename event; refresh the file name now and then.
    this.fileTimer = setInterval(() => {
      this.call<FileInfo>('getFileInfo').then(info => this.setFile(info)).catch(() => {});
    }, 15_000);
    if (this.settings.enabled) void this.connect();
    else this.update({ state: 'disabled' });
  }

  private ports(): number[] {
    return this.settings.port === 'auto' ? [...BRIDGE_PORTS] : [this.settings.port];
  }

  private tryPort(port: number, hello: BridgeMessage): Promise<{ ws: WebSocket; welcome: Extract<BridgeMessage, { type: 'welcome' }> } | { error: string; fatal?: boolean }> {
    return new Promise(resolve => {
      let socket: WebSocket;
      try {
        socket = new WebSocket(`ws://localhost:${port}`);
      } catch {
        resolve({ error: 'Could not open a connection.' });
        return;
      }
      const timer = setTimeout(() => {
        socket.close();
        resolve({ error: 'Timed out.' });
      }, 4000);
      socket.onopen = () => socket.send(JSON.stringify(hello));
      socket.onmessage = event => {
        clearTimeout(timer);
        socket.onmessage = null;
        socket.onerror = null;
        const msg = parseBridgeMessage(String(event.data));
        if (msg?.type === 'welcome') resolve({ ws: socket, welcome: msg });
        else {
          socket.close();
          resolve({ error: msg?.type === 'denied' ? msg.message : 'Unexpected reply.', fatal: msg?.type === 'denied' && msg.code === 'UNAUTHORIZED' });
        }
      };
      socket.onerror = () => {
        clearTimeout(timer);
        resolve({ error: 'Figmafy MCP server not found. Make sure Claude is running with Figmafy.' });
      };
    });
  }

  private async open(hello: BridgeMessage): Promise<{ ok: boolean; token?: string; error?: string; fatal?: boolean }> {
    let error = 'Figmafy MCP server not found.';
    for (const port of this.ports()) {
      const outcome = await this.tryPort(port, hello);
      if ('ws' in outcome) {
        this.attach(outcome.ws, port, outcome.welcome);
        return { ok: true, token: outcome.welcome.token };
      }
      error = outcome.error;
      if (outcome.fatal) return { ok: false, error, fatal: true };
    }
    return { ok: false, error };
  }

  private attach(ws: WebSocket, port: number, welcome: Extract<BridgeMessage, { type: 'welcome' }>): void {
    this.ws = ws;
    this.backoffMs = 1000;
    this.assembler = new ChunkAssembler(MAX_TRANSFER_CHARS);
    this.update({ state: 'connected', connectedPort: port, serverVersion: welcome.serverVersion, error: undefined });
    this.keepalive = setInterval(() => this.send({ type: 'ping', t: Date.now() }), BRIDGE_KEEPALIVE_MS);
    ws.onmessage = event => void this.onMessage(String(event.data));
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.keepalive) clearInterval(this.keepalive);
      for (const abort of this.aborts.values()) abort.abort();
      this.aborts.clear();
      this.update({ activity: undefined });
      if (this.manualClose || !this.settings.enabled) {
        this.update({ state: this.settings.enabled ? 'disconnected' : 'disabled' });
      } else {
        this.update({ state: 'disconnected', error: 'Lost connection to the Figmafy MCP server. Reconnecting...' });
        this.scheduleReconnect();
      }
    };
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || !this.settings.enabled || this.manualClose) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.connect();
    }, this.backoffMs);
    this.backoffMs = Math.min(30_000, this.backoffMs * 2);
  }

  async connect(): Promise<void> {
    if (!this.settings.enabled) return this.update({ state: 'disabled' });
    if (this.ws?.readyState === WebSocket.OPEN) return;
    if (!this.settings.token) return this.update({ state: 'unpaired', error: undefined });
    this.manualClose = false;
    this.update({ state: 'connecting' });
    const result = await this.open({
      type: 'hello', role: 'figma', protocol: BRIDGE_PROTOCOL_VERSION, token: this.settings.token, client: this.clientInfo(),
    });
    if (result.ok) return;
    if (result.fatal) {
      this.settings.token = undefined;
      await this.persist();
      this.update({ state: 'unpaired', error: result.error });
      return;
    }
    this.update({ state: 'error', error: result.error });
    this.scheduleReconnect();
  }

  async pair(code: string): Promise<void> {
    this.ws?.close();
    this.settings.enabled = true;
    this.manualClose = false;
    this.update({ state: 'connecting', error: undefined });
    const result = await this.open({
      type: 'pair',
      role: 'figma',
      protocol: BRIDGE_PROTOCOL_VERSION,
      code: code.trim(),
      label: 'Figma Plugin',
      client: this.clientInfo(),
    });
    if (!result.ok || !result.token) {
      this.update({ state: 'unpaired', error: result.error ?? 'Pairing failed.' });
      await this.persist();
      throw new Error(result.error ?? 'Pairing failed.');
    }
    this.settings.token = result.token;
    await this.persist();
  }

  async setEnabled(enabled: boolean): Promise<void> {
    this.settings.enabled = enabled;
    await this.persist();
    if (enabled) await this.connect();
    else this.disconnect();
  }

  async setAcceptImports(accept: boolean): Promise<void> {
    this.settings.acceptImports = accept;
    await this.persist();
    this.sendInfo();
  }

  async setPort(port: number | 'auto'): Promise<void> {
    this.settings.port = port;
    await this.persist();
    if (this.ws) {
      this.manualClose = true;
      this.ws.close();
      this.manualClose = false;
      await this.connect();
    }
  }

  disconnect(): void {
    this.manualClose = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.ws?.close();
    this.update({ state: this.settings.enabled ? 'disconnected' : 'disabled' });
  }

  async reconnect(): Promise<void> {
    this.disconnect();
    this.manualClose = false;
    await this.connect();
  }

  async forget(): Promise<void> {
    this.disconnect();
    this.settings.token = undefined;
    await this.persist();
    this.update({ state: this.settings.enabled ? 'unpaired' : 'disabled' });
  }

  async test(): Promise<number> {
    if (this.ws?.readyState !== WebSocket.OPEN) throw new Error(this.snapshot.error ?? 'Not connected.');
    const started = Date.now();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pingWaiter = null;
        reject(new Error('The server did not answer.'));
      }, 3000);
      this.pingWaiter = () => {
        clearTimeout(timer);
        this.pingWaiter = null;
        resolve();
      };
      this.send({ type: 'ping', t: started });
    });
    const ms = Date.now() - started;
    this.update({ lastTestMs: ms });
    return ms;
  }

  private async respond(id: string, outcome: { ok: true; result: unknown; payload?: string } | { ok: false; code: BridgeErrorCode; message: string }): Promise<void> {
    if (!outcome.ok) {
      this.send({ type: 'res', id, ok: false, error: { code: outcome.code, message: outcome.message.slice(0, 2000) } });
      return;
    }
    let transfer: string | undefined;
    if (outcome.payload !== undefined) {
      transfer = `${id}:res`;
      for (const frame of chunkPayload(transfer, outcome.payload)) this.send(frame);
    }
    this.send({ type: 'res', id, ok: true, result: outcome.result, transfer });
  }

  private async onMessage(raw: string): Promise<void> {
    const msg = parseBridgeMessage(raw);
    if (!msg) return;
    if (msg.type === 'pong') return this.pingWaiter?.();
    if (msg.type === 'ping') return this.send({ type: 'pong', t: msg.t });
    if (msg.type === 'chunk') {
      const problem = this.assembler.push(msg);
      if (problem) this.update({ error: problem });
      return;
    }
    if (msg.type === 'cancel') {
      this.aborts.get(msg.id)?.abort();
      return;
    }
    if (msg.type !== 'req') return;
    const payload = msg.transfer ? this.assembler.take(msg.transfer) : undefined;
    if (msg.transfer && payload === undefined) {
      return this.respond(msg.id, { ok: false, code: 'BAD_REQUEST', message: 'Request payload was incomplete.' });
    }
    const abort = new AbortController();
    this.aborts.set(msg.id, abort);
    try {
      const params = (msg.params ?? {}) as Record<string, unknown>;
      switch (msg.method) {
        case 'ping':
          return await this.respond(msg.id, { ok: true, result: { ok: true } });
        case 'import':
          return await this.respond(msg.id, { ok: true, result: await this.handleImport(msg.id, params as unknown as BridgeImportParams, payload, abort.signal) });
        case 'verify':
          return await this.respond(msg.id, { ok: true, result: await this.call('verify', { nodeId: params.nodeId }) });
        case 'listPages':
          return await this.respond(msg.id, { ok: true, result: await this.call('listPages') });
        case 'createPage':
          if (!this.settings.acceptImports) throw new CallFailure('IMPORTS_DISABLED', 'Claude imports are turned off in this Figma file.');
          return await this.respond(msg.id, { ok: true, result: await this.call('createPage', { name: params.name }) });
        case 'exportPreview': {
          const png = await this.exportPreview(String(params.nodeId), Number(params.maxWidth) || 800, Number(params.maxHeight) || 1600);
          return await this.respond(msg.id, { ok: true, result: { mimeType: 'image/png' }, payload: png });
        }
        case 'compare':
          return await this.respond(msg.id, {
            ok: true,
            result: await this.compare(String(params.nodeId), Number(params.viewportWidth), Number(params.viewportHeight), payload),
          });
        default:
          throw new CallFailure('UNSUPPORTED', `The Figma plugin does not support ${msg.method}.`);
      }
    } catch (error) {
      const code: BridgeErrorCode = error instanceof CallFailure ? error.code : abort.signal.aborted ? 'CANCELLED' : 'INTERNAL';
      await this.respond(msg.id, { ok: false, code, message: error instanceof Error ? error.message : String(error) });
    } finally {
      this.aborts.delete(msg.id);
    }
  }

  private async handleImport(id: string, params: BridgeImportParams, payload: string | undefined, signal: AbortSignal): Promise<BridgeImportResult> {
    if (!this.settings.acceptImports) {
      throw new CallFailure('IMPORTS_DISABLED', 'Claude imports are turned off in this Figma file. Turn on "Accept imports from Claude" in the Figmafy plugin.');
    }
    if (!payload) throw new CallFailure('BAD_REQUEST', 'No design was sent.');
    const label = params.target?.frameName ?? 'design';
    this.update({ activity: { label: `Reading ${label}...`, percent: 2 } });
    let bundle: { document: unknown; binaryAssets: Record<string, Uint8Array>; svgAssets: Record<string, string> };
    if (params.format === 'zip-base64') {
      // The same validated path as a dropped ZIP file.
      bundle = await importDesignFromZip(base64ToUint8Array(payload));
    } else {
      const validation = validateWeb2FigmaDocument(JSON.parse(payload));
      if (!validation.valid || !validation.sanitized) throw new CallFailure('IMPORT_FAILED', validation.errors[0]?.message ?? 'Invalid design.');
      bundle = { document: validation.sanitized, binaryAssets: {}, svgAssets: {} };
    }
    if (signal.aborted) throw new CallFailure('CANCELLED', 'Import cancelled.');
    const report = await new Promise<ImportSummaryReport>((resolve, reject) => {
      this.imports.set(id, {
        resolve,
        reject,
        onProgress: p => {
          this.update({ activity: { label: `${label}: ${p.message}`, percent: Math.round((p.processed / Math.max(1, p.total)) * 100) } });
          this.send({ type: 'event', id, name: 'progress', data: p });
        },
      });
      signal.addEventListener('abort', () => postToPlugin({ type: 'CANCEL_IMPORT', requestId: id }), { once: true });
      postToPlugin({
        type: 'IMPORT_DESIGN',
        requestId: id,
        document: bundle.document as never,
        binaryAssets: bundle.binaryAssets,
        svgAssets: bundle.svgAssets,
        options: {
          ...DEFAULT_FIGMA_IMPORT_OPTIONS,
          applyAutoLayout: params.options?.applyAutoLayout ?? true,
          createMissingImagePlaceholders: params.options?.createMissingImagePlaceholders ?? true,
          scale: params.options?.scale ?? 1,
        },
        placement: params.target,
      });
    }).finally(() => this.update({ activity: undefined }));
    const placement = report.placement;
    if (!placement) throw new CallFailure('IMPORT_FAILED', 'The import did not report its frame.');
    this.update({
      recent: [{ frameName: placement.frameName, pageName: placement.pageName, skipped: placement.skipped, at: Date.now() }, ...this.snapshot.recent].slice(0, 8),
    });
    const file = this.snapshot.file;
    return {
      skipped: placement.skipped,
      nodeId: placement.nodeId,
      pageId: placement.pageId,
      pageName: placement.pageName,
      frameName: placement.frameName,
      fileName: file?.fileName ?? '',
      fileKey: file?.fileKey,
      report: {
        createdCount: report.createdCount,
        failedCount: report.failedCount,
        importedAssetsCount: report.importedAssetsCount,
        missingAssets: report.missingAssets.slice(0, 50),
        fontFallbacks: report.fontFallbacks,
        textWrappingMismatches: report.textWrappingMismatches.length,
        importErrors: report.importErrors.length,
        warnings: report.warnings.slice(0, 20),
        durationMs: report.durationMs,
      },
    };
  }

  private async exportNode(nodeId: string, width: number) {
    const result = await this.call<{ bytes: Uint8Array; nodeWidth: number; nodeHeight: number; exportWidth: number }>('exportNode', { nodeId, width });
    const bitmap = await decodeImage(result.bytes, 'image/png');
    return { bitmap, scale: bitmap.width / result.nodeWidth };
  }

  /** A PNG of the top of the frame, for Claude to look at. */
  private async exportPreview(nodeId: string, maxWidth: number, maxHeight: number): Promise<string> {
    const { bitmap } = await this.exportNode(nodeId, Math.min(1200, maxWidth));
    const height = Math.min(bitmap.height, maxHeight);
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = height;
    canvas.getContext('2d')!.drawImage(bitmap, 0, 0, bitmap.width, height, 0, 0, bitmap.width, height);
    bitmap.close();
    const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(b => (b ? resolve(b) : reject(new Error('Could not encode the preview.'))), 'image/png'));
    return uint8ArrayToBase64(new Uint8Array(await blob.arrayBuffer()));
  }

  /**
   * Approximate visual similarity between the browser screenshot (top of page) and
   * the same region of the Figma frame, compared at 160px wide.
   */
  private async compare(nodeId: string, viewportWidth: number, viewportHeight: number, reference: string | undefined) {
    if (!reference) throw new CallFailure('BAD_REQUEST', 'No reference screenshot was sent.');
    const parsed = parseDataUri(reference);
    if (!parsed) throw new CallFailure('BAD_REQUEST', 'Reference screenshot is not a data URI.');
    if (!(viewportWidth > 0 && viewportHeight > 0)) throw new CallFailure('BAD_REQUEST', 'Viewport size is required.');
    const ref = await decodeImage(parsed.bytes, parsed.mimeType);
    const { bitmap, scale } = await this.exportNode(nodeId, 480);
    const width = 160;
    const height = Math.max(1, Math.round(width * (viewportHeight / viewportWidth)));
    const sample = (draw: (ctx: CanvasRenderingContext2D) => void) => {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, width, height);
      draw(ctx);
      return ctx.getImageData(0, 0, width, height).data;
    };
    const a = sample(ctx => ctx.drawImage(ref, 0, 0, width, height));
    const cropW = Math.min(bitmap.width, viewportWidth * scale);
    const cropH = Math.min(bitmap.height, viewportHeight * scale);
    const b = sample(ctx => ctx.drawImage(bitmap, 0, 0, cropW, cropH, 0, 0, width * (cropW / (viewportWidth * scale)), height * (cropH / (viewportHeight * scale))));
    ref.close();
    bitmap.close();
    let diff = 0;
    for (let i = 0; i < a.length; i += 4) {
      diff += Math.abs(a[i]! - b[i]!) + Math.abs(a[i + 1]! - b[i + 1]!) + Math.abs(a[i + 2]! - b[i + 2]!);
    }
    const mean = diff / ((a.length / 4) * 3 * 255);
    return {
      similarityPercent: Math.round((1 - mean) * 1000) / 10,
      method: 'Mean per-channel difference of the first screen, both scaled to 160px wide.',
    };
  }

  dispose(): void {
    this.manualClose = true;
    if (this.fileTimer) clearInterval(this.fileTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.ws?.close();
  }
}
