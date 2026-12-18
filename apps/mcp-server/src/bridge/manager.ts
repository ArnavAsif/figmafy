import http from 'node:http';
import { WebSocket } from 'ws';
import {
  APP_VERSION,
  BRIDGE_APP_ID,
  BRIDGE_HEALTH_PATH,
  BRIDGE_MAX_FRAME_BYTES,
  BRIDGE_PORTS,
  BRIDGE_PROTOCOL_VERSION,
  parseBridgeMessage,
} from '@web2figma/shared-schema';
import type { PairingCode } from '../auth/pairing.js';
import { loadConfig } from '../config/config.js';
import { createLogger } from '../utils/log.js';
import { BridgeHub } from './hub.js';
import { BridgePeer } from './peer.js';
import {
  BridgeRequestError,
  type Bridge,
  type BridgeResponse,
  type BridgeStatus,
  type RequestOptions,
  type RequestTarget,
} from './types.js';

const log = createLogger('bridge');

export interface HealthInfo {
  app: string;
  version: string;
  protocol: number;
}

/** Asks a port whether a Figmafy hub is listening. Returns null for anything else. */
export function probeHealth(port: number, timeoutMs = 1000): Promise<HealthInfo | null> {
  return new Promise(resolve => {
    const req = http.get(
      { host: '127.0.0.1', port, path: BRIDGE_HEALTH_PATH, timeout: timeoutMs, headers: { host: `localhost:${port}` } },
      res => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', chunk => {
          body += chunk;
          if (body.length > 4096) req.destroy();
        });
        res.on('end', () => {
          try {
            const info = JSON.parse(body) as HealthInfo;
            resolve(info?.app === BRIDGE_APP_ID ? info : null);
          } catch {
            resolve(null);
          }
        });
      },
    );
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}

/** A connection to another process's hub, used when that process owns the port. */
export class ControllerBridge implements Bridge {
  private peer?: BridgePeer;
  private ws?: WebSocket;
  onClose?: () => void;

  constructor(
    readonly port: number,
    private readonly adminToken: string,
    private readonly maxTransferMB: number,
  ) {}

  connect(timeoutMs = 4000): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${this.port}`, {
        headers: { host: `localhost:${this.port}` },
        maxPayload: BRIDGE_MAX_FRAME_BYTES * 2,
        perMessageDeflate: false,
      });
      this.ws = ws;
      const peer = new BridgePeer(ws, this.maxTransferMB * 1024 * 1024 * 1.4);
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error('Timed out connecting to the Figmafy bridge.'));
      }, timeoutMs);
      let welcomed = false;
      ws.on('open', () => {
        ws.send(JSON.stringify({
          type: 'hello',
          role: 'controller',
          protocol: BRIDGE_PROTOCOL_VERSION,
          token: this.adminToken,
          client: { name: 'figmafy-mcp', version: APP_VERSION },
        }));
      });
      ws.on('message', data => {
        const msg = parseBridgeMessage(data.toString());
        if (!msg) return;
        if (!welcomed) {
          clearTimeout(timer);
          if (msg.type === 'welcome') {
            welcomed = true;
            this.peer = peer;
            resolve();
          } else if (msg.type === 'denied') {
            reject(new Error(msg.message));
            ws.close();
          }
          return;
        }
        if (msg.type === 'ping') peer.send({ type: 'pong', t: msg.t });
        else peer.handle(msg);
      });
      ws.on('close', () => {
        clearTimeout(timer);
        peer.close('Lost connection to the Figmafy bridge.');
        if (!welcomed) reject(new Error('Connection closed before authentication.'));
        else this.onClose?.();
      });
      ws.on('error', error => log.debug('Controller socket error', error));
    });
  }

  private requirePeer(): BridgePeer {
    if (!this.peer?.isOpen) throw new BridgeRequestError('NOT_CONNECTED', 'Not connected to the Figmafy bridge.');
    return this.peer;
  }

  request(target: RequestTarget, method: string, params: unknown, options: RequestOptions): Promise<BridgeResponse> {
    return this.requirePeer().request(method, params, options, target);
  }

  async status(): Promise<BridgeStatus> {
    const { result } = await this.requirePeer().request('status', {}, { timeoutMs: 5000 }, { role: 'hub' });
    return { ...(result as BridgeStatus), mode: 'controller', port: this.port };
  }

  async createPairingCode(): Promise<PairingCode> {
    const { result } = await this.requirePeer().request('createPairingCode', {}, { timeoutMs: 5000 }, { role: 'hub' });
    return result as PairingCode;
  }

  async close(): Promise<void> {
    this.onClose = undefined;
    this.peer?.close();
    this.ws?.close();
  }
}

export interface BridgeManagerOptions {
  /** Ports to try in order. Defaults to the configured port, then the other Figmafy ports. */
  ports?: number[];
  host?: string;
}

/**
 * Owns the bridge for this process: becomes the hub when the port is free,
 * otherwise connects to the running hub as a controller, and takes over the
 * hub role automatically if the owning process exits.
 */
export class BridgeManager implements Bridge {
  private current?: BridgeHub | ControllerBridge;
  private starting?: Promise<void>;
  private retryTimer?: NodeJS.Timeout;
  private stopped = false;
  private lastError?: string;
  onComponentsChanged?: () => void;

  constructor(private readonly options: BridgeManagerOptions = {}) {}

  private ports(): number[] {
    if (this.options.ports) return this.options.ports;
    // Advanced/testing override. The Figma plugin can only reach ports 3847-3850.
    const fromEnv = (process.env.FIGMAFY_PORTS ?? '').split(',').map(Number).filter(p => Number.isInteger(p) && p > 0 && p < 65536);
    if (fromEnv.length) return fromEnv;
    const preferred = loadConfig().settings.port;
    return [preferred, ...BRIDGE_PORTS.filter(p => p !== preferred)];
  }

  get mode(): BridgeStatus['mode'] {
    if (this.current instanceof BridgeHub) return 'hub';
    if (this.current instanceof ControllerBridge) return 'controller';
    return 'offline';
  }

  start(): Promise<void> {
    if (!this.starting) {
      this.starting = this.establish().finally(() => {
        this.starting = undefined;
      });
    }
    return this.starting;
  }

  private scheduleRetry(delayMs: number): void {
    if (this.stopped || this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.start();
    }, delayMs);
    this.retryTimer.unref();
  }

  private async establish(): Promise<void> {
    if (this.stopped) return;
    const config = loadConfig();
    for (const port of this.ports()) {
      const health = await probeHealth(port);
      if (health) {
        if (health.protocol !== BRIDGE_PROTOCOL_VERSION) {
          this.lastError = `Port ${port} runs Figmafy MCP ${health.version} with an incompatible bridge protocol.`;
          log.warn(this.lastError);
          continue;
        }
        const controller = new ControllerBridge(port, config.adminToken, config.settings.maxTransferMB);
        try {
          await controller.connect();
          controller.onClose = () => {
            if (this.current === controller) this.current = undefined;
            log.info('Bridge owner went away; taking over.');
            this.scheduleRetry(300 + Math.floor(Math.random() * 700));
          };
          this.current = controller;
          this.lastError = undefined;
          log.info(`Connected to the Figmafy bridge on port ${port} as a controller.`);
          return;
        } catch (error) {
          this.lastError = `Could not join the Figmafy bridge on port ${port}: ${error instanceof Error ? error.message : String(error)}`;
          log.warn(this.lastError);
          continue;
        }
      }
      const hub = new BridgeHub({ port, host: this.options.host, maxTransferMB: config.settings.maxTransferMB });
      hub.onComponentsChanged = () => this.onComponentsChanged?.();
      try {
        await hub.listen();
        this.current = hub;
        this.lastError = undefined;
        return;
      } catch (error) {
        await hub.close().catch(() => {});
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EADDRINUSE') {
          // Another process may have just bound it. Check again before moving on.
          const again = await probeHealth(port);
          if (again) return this.establish();
          this.lastError = `Port ${port} is used by another application.`;
          log.warn(this.lastError);
          continue;
        }
        this.lastError = `Could not listen on port ${port}: ${error instanceof Error ? error.message : String(error)}`;
        log.warn(this.lastError);
      }
    }
    this.current = undefined;
    log.error('No Figmafy bridge port is available. Retrying in 10 seconds.', this.lastError);
    this.scheduleRetry(10_000);
  }

  private async active(): Promise<BridgeHub | ControllerBridge> {
    if (!this.current) await this.start();
    if (!this.current) {
      throw new BridgeRequestError('NOT_CONNECTED', this.lastError ?? 'The Figmafy bridge is not running.');
    }
    return this.current;
  }

  async request(target: RequestTarget, method: string, params: unknown, options: RequestOptions): Promise<BridgeResponse> {
    return (await this.active()).request(target, method, params, options);
  }

  async status(): Promise<BridgeStatus> {
    try {
      const status = await (await this.active()).status();
      return { ...status, lastError: this.lastError };
    } catch (error) {
      return {
        mode: 'offline',
        serverVersion: APP_VERSION,
        components: [],
        controllers: 0,
        lastError: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async createPairingCode(): Promise<PairingCode> {
    return (await this.active()).createPairingCode();
  }

  async close(): Promise<void> {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    const current = this.current;
    this.current = undefined;
    await current?.close();
  }
}
