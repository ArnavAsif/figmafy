import type { BridgeClientInfo, BridgeErrorCode } from '@web2figma/shared-schema';
import type { PairingCode } from '../auth/pairing.js';

export interface ComponentSession {
  sessionId: string;
  role: 'extension' | 'figma';
  deviceId: string;
  label: string;
  client: BridgeClientInfo;
  connectedAt: string;
  lastSeenAt: string;
}

export interface BridgeStatus {
  mode: 'hub' | 'controller' | 'offline';
  port?: number;
  serverVersion: string;
  components: ComponentSession[];
  controllers: number;
  lastError?: string;
}

export interface RequestTarget {
  role: 'extension' | 'figma';
  sessionId?: string;
}

export interface RequestOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  /** Large string payload sent as chunk frames before the request. */
  payload?: string;
  onEvent?: (name: string, data: unknown) => void;
}

export interface BridgeResponse {
  result: unknown;
  payload?: string;
}

/** What the rest of the server uses to talk to the extension and plugin. */
export interface Bridge {
  status(): Promise<BridgeStatus>;
  request(target: RequestTarget, method: string, params: unknown, options: RequestOptions): Promise<BridgeResponse>;
  createPairingCode(): Promise<PairingCode>;
  close(): Promise<void>;
}

export class BridgeRequestError extends Error {
  constructor(
    readonly code: BridgeErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'BridgeRequestError';
  }
}

export function toBridgeError(error: unknown): BridgeRequestError {
  if (error instanceof BridgeRequestError) return error;
  return new BridgeRequestError('INTERNAL', error instanceof Error ? error.message : String(error));
}
