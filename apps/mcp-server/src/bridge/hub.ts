import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  APP_VERSION,
  BRIDGE_APP_ID,
  BRIDGE_HEALTH_PATH,
  BRIDGE_MAX_FRAME_BYTES,
  BRIDGE_PROTOCOL_VERSION,
  parseBridgeMessage,
  type BridgeClientInfo,
  type BridgeMessage,
} from '@web2figma/shared-schema';
import { authenticateAdmin, authenticateDevice, PairingManager, touchDevice, type PairingCode } from '../auth/pairing.js';
import { createLogger } from '../utils/log.js';
import { BridgePeer } from './peer.js';
import {
  BridgeRequestError,
  toBridgeError,
  type Bridge,
  type BridgeResponse,
  type BridgeStatus,
  type ComponentSession,
  type RequestOptions,
  type RequestTarget,
} from './types.js';

const log = createLogger('hub');
const AUTH_TIMEOUT_MS = 10_000;
const HEARTBEAT_MS = 30_000;
const RATE_WINDOW_MS = 10_000;
const RATE_MAX_FRAMES = 4000;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const FORWARD_TIMEOUT_MS = 30 * 60 * 1000;

interface Connection {
  id: string;
  ws: WebSocket;
  peer: BridgePeer;
  role?: 'extension' | 'figma' | 'controller';
  session?: ComponentSession;
  alive: boolean;
  frames: number;
  windowStart: number;
  forwarded: Map<string, AbortController>;
}

export interface HubOptions {
  port: number;
  host?: string;
  maxTransferMB: number;
}

/** True when a WebSocket upgrade may come from a Figmafy component. */
export function isAllowedUpgrade(headers: http.IncomingHttpHeaders): { ok: boolean; reason?: string } {
  const host = (headers.host ?? '').toLowerCase();
  const hostname = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0]!;
  if (!LOCAL_HOSTS.has(hostname)) return { ok: false, reason: 'Host header must be localhost.' };
  const origin = headers.origin;
  // Node clients send no Origin, Figma plugin iframes send "null", the extension
  // sends chrome-extension://<id>. Ordinary web pages are refused outright.
  if (origin === undefined || origin === 'null' || /^chrome-extension:\/\/[a-p]{32}$/.test(origin)) {
    return { ok: true };
  }
  return { ok: false, reason: `Origin ${origin.slice(0, 100)} is not allowed.` };
}

/**
 * The local WebSocket hub. Exactly one process on the machine owns it; other
 * Figmafy MCP processes connect as controllers and have their requests routed.
 */
export class BridgeHub implements Bridge {
  private readonly servers: http.Server[] = [];
  private wss?: WebSocketServer;
  private readonly connections = new Map<string, Connection>();
  private readonly pairing = new PairingManager();
  private heartbeat?: NodeJS.Timeout;
  port = 0;
  onComponentsChanged?: () => void;

  constructor(private readonly options: HubOptions) {}

  /** Binds the port. Rejects with EADDRINUSE when another process owns it. */
  async listen(): Promise<number> {
    const host = this.options.host ?? '127.0.0.1';
    this.wss = new WebSocketServer({ noServer: true, maxPayload: BRIDGE_MAX_FRAME_BYTES * 2, perMessageDeflate: false });
    const primary = this.createHttpServer();
    await new Promise<void>((resolve, reject) => {
      primary.once('error', reject);
      primary.listen(this.options.port, host, () => {
        primary.off('error', reject);
        resolve();
      });
    });
    this.servers.push(primary);
    this.port = (primary.address() as AddressInfo).port;
    // Browsers may resolve "localhost" to ::1 first. Serve it too when available.
    if (host === '127.0.0.1') {
      const v6 = this.createHttpServer();
      await new Promise<void>(resolve => {
        v6.once('error', () => resolve());
        v6.listen(this.port, '::1', () => {
          this.servers.push(v6);
          resolve();
        });
      });
    }
    this.heartbeat = setInterval(() => this.sweep(), HEARTBEAT_MS);
    this.heartbeat.unref();
    log.info(`Bridge listening on localhost:${this.port}`);
    return this.port;
  }

  private createHttpServer(): http.Server {
    const server = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === BRIDGE_HEALTH_PATH) {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ app: BRIDGE_APP_ID, version: APP_VERSION, protocol: BRIDGE_PROTOCOL_VERSION }));
        return;
      }
      res.writeHead(404).end();
    });
    server.on('upgrade', (req, socket, head) => {
      const check = isAllowedUpgrade(req.headers);
      if (!check.ok) {
        log.warn('Refused connection', check.reason);
        socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
        return;
      }
      this.wss!.handleUpgrade(req, socket, head, ws => this.accept(ws));
    });
    return server;
  }

  private accept(ws: WebSocket): void {
    const maxChars = this.options.maxTransferMB * 1024 * 1024 * 1.4;
    const conn: Connection = {
      id: crypto.randomUUID(),
      ws,
      peer: new BridgePeer(ws, maxChars),
      alive: true,
      frames: 0,
      windowStart: Date.now(),
      forwarded: new Map(),
    };
    this.connections.set(conn.id, conn);
    const authTimer = setTimeout(() => {
      if (!conn.role) this.deny(conn, 'UNAUTHORIZED', 'Authentication timed out.');
    }, AUTH_TIMEOUT_MS);

    ws.on('pong', () => {
      conn.alive = true;
    });
    ws.on('message', (data, isBinary) => {
      if (isBinary) return this.deny(conn, 'BAD_REQUEST', 'Binary frames are not supported.');
      const now = Date.now();
      if (now - conn.windowStart > RATE_WINDOW_MS) {
        conn.windowStart = now;
        conn.frames = 0;
      }
      if (++conn.frames > RATE_MAX_FRAMES) return this.deny(conn, 'RATE_LIMITED', 'Too many messages.');
      const msg = parseBridgeMessage(data.toString());
      if (!msg) return this.deny(conn, 'BAD_REQUEST', 'Malformed message.');
      conn.alive = true;
      if (!conn.role) {
        clearTimeout(authTimer);
        this.authenticate(conn, msg);
        return;
      }
      this.onMessage(conn, msg);
    });
    ws.on('close', () => {
      clearTimeout(authTimer);
      conn.peer.close('Component disconnected.');
      for (const controller of conn.forwarded.values()) controller.abort();
      this.connections.delete(conn.id);
      if (conn.session) {
        log.info(`${conn.session.role} disconnected`, conn.session.label);
        this.onComponentsChanged?.();
      }
    });
    ws.on('error', error => log.debug('Socket error', error));
  }

  private deny(conn: Connection, code: BridgeRequestError['code'], message: string): void {
    conn.peer.send({ type: 'denied', code, message });
    conn.ws.close(4001, code);
  }

  private welcome(conn: Connection, extra: { token?: string; deviceId?: string } = {}): void {
    conn.peer.send({
      type: 'welcome',
      protocol: BRIDGE_PROTOCOL_VERSION,
      serverVersion: APP_VERSION,
      sessionId: conn.id,
      ...extra,
    });
  }

  private authenticate(conn: Connection, msg: BridgeMessage): void {
    if (msg.type !== 'hello' && msg.type !== 'pair') {
      return this.deny(conn, 'UNAUTHORIZED', 'Send hello or pair first.');
    }
    if (msg.protocol !== BRIDGE_PROTOCOL_VERSION) {
      return this.deny(
        conn,
        'UNSUPPORTED',
        `Protocol ${msg.protocol} is not supported by Figmafy MCP ${APP_VERSION} (expects ${BRIDGE_PROTOCOL_VERSION}). Update the component or run the latest npx -y @figmafy/mcp.`,
      );
    }
    if (msg.type === 'hello' && msg.role === 'controller') {
      if (!authenticateAdmin(msg.token)) return this.deny(conn, 'UNAUTHORIZED', 'Invalid controller token.');
      conn.role = 'controller';
      conn.peer.onRequest = (req, payload) => void this.forward(conn, req, payload);
      conn.peer.onCancel = id => conn.forwarded.get(id)?.abort();
      this.welcome(conn);
      return;
    }
    if (msg.role !== 'extension' && msg.role !== 'figma') {
      return this.deny(conn, 'BAD_REQUEST', 'Unknown role.');
    }
    let deviceId: string;
    let label: string;
    let token: string | undefined;
    if (msg.type === 'pair') {
      const result = this.pairing.redeem(msg.code, msg.role, msg.label);
      if (!result.ok) return this.deny(conn, 'UNAUTHORIZED', result.message);
      deviceId = result.device.id;
      label = result.device.label;
      token = result.token;
      log.info(`Paired ${msg.role}`, label);
    } else {
      const device = authenticateDevice(msg.token, msg.role);
      if (!device) {
        return this.deny(conn, 'UNAUTHORIZED', 'This device is not paired. Pair it again with a new code.');
      }
      deviceId = device.id;
      label = device.label;
      touchDevice(device.id);
    }
    const now = new Date().toISOString();
    conn.role = msg.role;
    conn.session = {
      sessionId: conn.id,
      role: msg.role,
      deviceId,
      label,
      client: sanitizeClientInfo(msg.client),
      connectedAt: now,
      lastSeenAt: now,
    };
    conn.peer.onRequest = req => {
      void conn.peer.respond(req.id, { ok: false, error: { code: 'UNSUPPORTED', message: 'Components cannot send requests.' } });
    };
    this.welcome(conn, token ? { token, deviceId } : {});
    log.info(`${msg.role} connected`, label);
    this.onComponentsChanged?.();
  }

  private onMessage(conn: Connection, msg: BridgeMessage): void {
    if (conn.session) conn.session.lastSeenAt = new Date().toISOString();
    if (msg.type === 'ping') {
      conn.peer.send({ type: 'pong', t: msg.t });
      return;
    }
    if (msg.type === 'pong') return;
    if (msg.type === 'info' && conn.session) {
      conn.session.client = { ...conn.session.client, ...sanitizeClientInfo(msg.client) };
      this.onComponentsChanged?.();
      return;
    }
    if (!conn.peer.handle(msg)) log.debug('Ignored message', msg.type);
  }

  /** Routes a controller's request to a component (or answers hub requests). */
  private async forward(conn: Connection, req: Extract<BridgeMessage, { type: 'req' }>, payload?: string): Promise<void> {
    const abort = new AbortController();
    conn.forwarded.set(req.id, abort);
    try {
      let response: BridgeResponse;
      if (req.target?.role === 'hub') {
        response = { result: await this.hubMethod(req.method) };
      } else if (req.target?.role === 'extension' || req.target?.role === 'figma') {
        response = await this.request({ role: req.target.role, sessionId: req.target.sessionId }, req.method, req.params, {
          timeoutMs: FORWARD_TIMEOUT_MS,
          signal: abort.signal,
          payload,
          onEvent: (name, data) => conn.peer.send({ type: 'event', id: req.id, name, data }),
        });
      } else {
        throw new BridgeRequestError('BAD_REQUEST', 'Controller request needs a target.');
      }
      await conn.peer.respond(req.id, { ok: true, result: response.result, payload: response.payload });
    } catch (error) {
      const err = toBridgeError(error);
      await conn.peer.respond(req.id, { ok: false, error: { code: err.code, message: err.message } });
    } finally {
      conn.forwarded.delete(req.id);
    }
  }

  private async hubMethod(method: string): Promise<unknown> {
    if (method === 'status') return this.status();
    if (method === 'createPairingCode') return this.createPairingCode();
    throw new BridgeRequestError('UNSUPPORTED', `Unknown hub method ${method}.`);
  }

  private sweep(): void {
    for (const conn of this.connections.values()) {
      if (!conn.alive) {
        conn.ws.terminate();
        continue;
      }
      conn.alive = false;
      try {
        conn.ws.ping();
      } catch {
        conn.ws.terminate();
      }
      conn.peer.assembler.prune(10 * 60 * 1000);
    }
  }

  private pickComponent(target: RequestTarget): Connection {
    const candidates = [...this.connections.values()].filter(c => c.session?.role === target.role && c.peer.isOpen);
    if (target.sessionId) {
      const match = candidates.find(c => c.id === target.sessionId);
      if (!match) {
        throw new BridgeRequestError('NOT_CONNECTED', `The ${target.role === 'figma' ? 'Figma plugin session' : 'extension session'} ${target.sessionId} is no longer connected.`);
      }
      return match;
    }
    const latest = candidates.sort((a, b) => (b.session!.connectedAt > a.session!.connectedAt ? 1 : -1))[0];
    if (!latest) {
      throw new BridgeRequestError(
        'NOT_CONNECTED',
        target.role === 'extension'
          ? 'The Figmafy Chrome Extension is not connected. Open Chrome, then Figmafy > Settings > MCP Automation, turn it on and pair it.'
          : 'No Figma plugin is connected. Open a Figma Design file and run the Figmafy plugin, then turn on Claude automation in it.',
      );
    }
    return latest;
  }

  async request(target: RequestTarget, method: string, params: unknown, options: RequestOptions): Promise<BridgeResponse> {
    const conn = this.pickComponent(target);
    return conn.peer.request(method, params, options);
  }

  async status(): Promise<BridgeStatus> {
    const components = [...this.connections.values()]
      .filter(c => c.session && c.peer.isOpen)
      .map(c => ({ ...c.session!, client: { ...c.session!.client } }));
    const controllers = [...this.connections.values()].filter(c => c.role === 'controller').length;
    return { mode: 'hub', port: this.port, serverVersion: APP_VERSION, components, controllers };
  }

  async createPairingCode(): Promise<PairingCode> {
    return this.pairing.current() ?? this.pairing.create();
  }

  async close(): Promise<void> {
    if (this.heartbeat) clearInterval(this.heartbeat);
    for (const conn of this.connections.values()) {
      conn.peer.close('Server shutting down.');
      conn.ws.close(1001, 'Server shutting down');
    }
    this.connections.clear();
    this.wss?.close();
    await Promise.all(this.servers.map(s => new Promise<void>(resolve => s.close(() => resolve()))));
    this.servers.length = 0;
  }
}

function sanitizeClientInfo(input: Partial<BridgeClientInfo>): BridgeClientInfo {
  const text = (value: unknown, max = 200) =>
    // eslint-disable-next-line no-control-regex
    typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max) : undefined;
  const fileKey = text(input.fileKey, 64);
  return {
    name: text(input.name, 80) ?? 'unknown',
    version: text(input.version, 32) ?? 'unknown',
    fileName: text(input.fileName),
    fileKey: fileKey && /^[A-Za-z0-9]{10,64}$/.test(fileKey) ? fileKey : undefined,
    currentPageName: text(input.currentPageName),
    acceptImports: typeof input.acceptImports === 'boolean' ? input.acceptImports : undefined,
    hostPermission: typeof input.hostPermission === 'boolean' ? input.hostPermission : undefined,
    allowBatch: typeof input.allowBatch === 'boolean' ? input.allowBatch : undefined,
    userAgent: text(input.userAgent, 160),
  };
}
