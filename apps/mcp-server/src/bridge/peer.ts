import crypto from 'node:crypto';
import type { WebSocket } from 'ws';
import {
  ChunkAssembler,
  chunkPayload,
  type BridgeError,
  type BridgeMessage,
} from '@web2figma/shared-schema';
import { BridgeRequestError, type BridgeResponse, type RequestOptions } from './types.js';

interface PendingRequest {
  resolve: (value: BridgeResponse) => void;
  reject: (error: BridgeRequestError) => void;
  onEvent?: (name: string, data: unknown) => void;
  timer: NodeJS.Timeout;
  cleanup: () => void;
}

export type RequestHandler = (
  msg: Extract<BridgeMessage, { type: 'req' }>,
  payload: string | undefined,
) => void;

/**
 * Request/response correlation, chunked transfers, events and cancellation over
 * one authenticated WebSocket. Used for hub-side component connections and for
 * controller connections to another process's hub.
 */
export class BridgePeer {
  readonly assembler: ChunkAssembler;
  private readonly pending = new Map<string, PendingRequest>();
  private closed = false;
  onRequest?: RequestHandler;
  onCancel?: (id: string) => void;

  constructor(
    private readonly ws: WebSocket,
    maxTransferChars: number,
  ) {
    this.assembler = new ChunkAssembler(maxTransferChars);
  }

  get isOpen(): boolean {
    return !this.closed && this.ws.readyState === this.ws.OPEN;
  }

  send(msg: BridgeMessage): void {
    if (!this.isOpen) return;
    this.ws.send(JSON.stringify(msg));
  }

  /** Sends a payload as chunk frames, yielding to the event loop to apply backpressure. */
  async sendPayload(tid: string, payload: string): Promise<void> {
    for (const frame of chunkPayload(tid, payload)) {
      if (!this.isOpen) throw new BridgeRequestError('NOT_CONNECTED', 'Connection closed during transfer.');
      this.send(frame);
      while (this.ws.bufferedAmount > 8 * 1024 * 1024 && this.isOpen) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }
  }

  async request(
    method: string,
    params: unknown,
    options: RequestOptions,
    target?: Extract<BridgeMessage, { type: 'req' }>['target'],
  ): Promise<BridgeResponse> {
    if (!this.isOpen) throw new BridgeRequestError('NOT_CONNECTED', 'Component is not connected.');
    if (options.signal?.aborted) throw new BridgeRequestError('CANCELLED', 'Request cancelled.');
    const id = crypto.randomUUID();
    let transfer: string | undefined;
    if (options.payload !== undefined) {
      transfer = id;
      await this.sendPayload(transfer, options.payload);
    }
    return new Promise<BridgeResponse>((resolve, reject) => {
      const onAbort = () => {
        this.send({ type: 'cancel', id });
        finish();
        reject(new BridgeRequestError('CANCELLED', 'Request cancelled.'));
      };
      const finish = () => {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        this.pending.delete(id);
      };
      const timer = setTimeout(() => {
        this.send({ type: 'cancel', id });
        finish();
        reject(new BridgeRequestError('TIMEOUT', `${method} timed out after ${Math.round(options.timeoutMs / 1000)}s.`));
      }, options.timeoutMs);
      options.signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, { resolve, reject, onEvent: options.onEvent, timer, cleanup: finish });
      this.send({ type: 'req', id, method, params, transfer, target });
    });
  }

  async respond(id: string, outcome: { ok: true; result: unknown; payload?: string } | { ok: false; error: BridgeError }): Promise<void> {
    if (outcome.ok) {
      let transfer: string | undefined;
      if (outcome.payload !== undefined) {
        transfer = `${id}:res`;
        await this.sendPayload(transfer, outcome.payload);
      }
      this.send({ type: 'res', id, ok: true, result: outcome.result, transfer });
    } else {
      this.send({ type: 'res', id, ok: false, error: outcome.error });
    }
  }

  /** Handles protocol frames. Returns false when the frame is not request-related. */
  handle(msg: BridgeMessage): boolean {
    switch (msg.type) {
      case 'chunk': {
        const problem = this.assembler.push(msg);
        if (problem) {
          const pending = this.pending.get(msg.tid.replace(/:res$/, ''));
          if (pending) {
            pending.cleanup();
            pending.reject(new BridgeRequestError('PAYLOAD_TOO_LARGE', problem));
          }
        }
        return true;
      }
      case 'res': {
        const pending = this.pending.get(msg.id);
        if (!pending) return true;
        pending.cleanup();
        if (!msg.ok) {
          const error = msg.error ?? { code: 'INTERNAL', message: 'Unknown component error.' };
          pending.reject(new BridgeRequestError(error.code, String(error.message).slice(0, 2000)));
          return true;
        }
        let payload: string | undefined;
        if (msg.transfer) {
          payload = this.assembler.take(msg.transfer);
          if (payload === undefined) {
            pending.reject(new BridgeRequestError('BAD_REQUEST', 'Response payload was incomplete.'));
            return true;
          }
        }
        pending.resolve({ result: msg.result, payload });
        return true;
      }
      case 'event': {
        this.pending.get(msg.id)?.onEvent?.(msg.name, msg.data);
        return true;
      }
      case 'req': {
        let payload: string | undefined;
        if (msg.transfer) {
          payload = this.assembler.take(msg.transfer);
          if (payload === undefined) {
            this.send({ type: 'res', id: msg.id, ok: false, error: { code: 'BAD_REQUEST', message: 'Request payload was incomplete.' } });
            return true;
          }
        }
        this.onRequest?.(msg, payload);
        return true;
      }
      case 'cancel':
        this.onCancel?.(msg.id);
        return true;
      default:
        return false;
    }
  }

  close(reason = 'Connection closed.'): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of [...this.pending.values()]) {
      pending.cleanup();
      pending.reject(new BridgeRequestError('NOT_CONNECTED', reason));
    }
    this.assembler.clear();
  }
}
