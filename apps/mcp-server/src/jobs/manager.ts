import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { exportDesignToZip, uint8ArrayToBase64 } from '@web2figma/asset-manager';
import {
  safeFigmaName,
  validateWeb2FigmaDocument,
  type BridgeCaptureParams,
  type BridgeCaptureResult,
  type BridgeImportParams,
  type BridgeImportResult,
  type BridgeVerifyResult,
} from '@web2figma/shared-schema';
import { BridgeRequestError, toBridgeError, type Bridge, type ComponentSession } from '../bridge/types.js';
import { loadConfig } from '../config/config.js';
import { createLogger } from '../utils/log.js';
import { compareImport, summarizeCapture } from './quality.js';
import { isProcessAlive, JobStore } from './store.js';
import {
  TERMINAL_STATES,
  type CaptureRecordMeta,
  type ItemError,
  type JobItem,
  type JobRecord,
  type JobSpec,
  type JobState,
} from './types.js';

const log = createLogger('jobs');
const RETRYABLE = new Set(['TIMEOUT', 'BUSY', 'NAVIGATION_FAILED', 'CAPTURE_FAILED', 'NOT_CONNECTED', 'INTERNAL', 'VALIDATION_FAILED']);
const POLL_MS = 1500;
const EXTENSION_WAIT_MS = 90_000;
const IMPORT_TIMEOUT_MS = 20 * 60 * 1000;

export class Mutex {
  private tail: Promise<void> = Promise.resolve();

  async run<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>(resolve => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new BridgeRequestError('CANCELLED', 'Job cancelled.'));
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new BridgeRequestError('CANCELLED', 'Job cancelled.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function frameNameFor(viewportName: string, width: number): string {
  const label = viewportName.charAt(0).toUpperCase() + viewportName.slice(1);
  return safeFigmaName(`${label} — ${width}px`);
}

export function figmaLink(fileKey: string, fileName: string | undefined, nodeId?: string): string {
  const slug = encodeURIComponent((fileName || 'Untitled').replace(/\s+/g, '-')).slice(0, 80);
  const node = nodeId ? `?node-id=${encodeURIComponent(nodeId.replace(/:/g, '-'))}` : '';
  return `https://www.figma.com/design/${fileKey}/${slug}${node}`;
}

/** Extracts the file key from a figma.com design or file URL. */
export function parseFigmaUrl(input: string): { fileKey: string } | null {
  try {
    const url = new URL(input);
    if (!/(^|\.)figma\.com$/.test(url.hostname)) return null;
    const match = url.pathname.match(/^\/(?:design|file)\/([A-Za-z0-9]{10,64})(?:\/|$)/);
    return match ? { fileKey: match[1]! } : null;
  } catch {
    return null;
  }
}

function itemError(error: unknown): ItemError {
  const err = toBridgeError(error);
  return { code: err.code, message: err.message.slice(0, 1000) };
}

export interface FigmaMatch {
  session?: ComponentSession;
  waitingFor?: string;
}

/** Picks the Figma plugin session a job should import into. */
export function matchFigmaSession(sessions: ComponentSession[], spec: JobSpec['figma']): FigmaMatch {
  const figma = sessions.filter(s => s.role === 'figma');
  const fileKey = spec?.fileKey ?? (spec?.fileUrl ? parseFigmaUrl(spec.fileUrl)?.fileKey : undefined);
  let candidates = figma;
  let wanted = 'your Figma Design file';
  if (spec?.sessionId) {
    candidates = figma.filter(s => s.sessionId === spec.sessionId);
    wanted = 'the connected Figma file';
  } else if (fileKey) {
    candidates = figma.filter(s => s.client.fileKey === fileKey);
    if (!candidates.length && spec?.fileName) {
      candidates = figma.filter(s => sameName(s.client.fileName, spec.fileName));
    }
    wanted = spec?.fileName ? `the Figma file "${spec.fileName}"` : 'the Figma file from the link';
  } else if (spec?.fileName) {
    candidates = figma.filter(s => sameName(s.client.fileName, spec.fileName));
    wanted = `a Figma Design file named "${spec.fileName}"`;
  }
  if (!candidates.length) {
    const open = figma.map(s => `"${s.client.fileName ?? 'Untitled'}"`).join(', ');
    const create = spec?.fileName && !fileKey
      ? `Create a new Figma Design file (Figma > New design file) and rename it to "${spec.fileName}", then run Plugins > Figmafy in it and turn on "Accept imports from Claude".`
      : `Open ${wanted} in Figma, run Plugins > Figmafy and turn on "Accept imports from Claude".`;
    return {
      waitingFor: `${create}${open ? ` Figmafy is currently open in: ${open}.` : ''} The import starts automatically when the plugin connects.`,
    };
  }
  if (candidates.length > 1) {
    return {
      waitingFor: `Figmafy is open in several Figma files (${candidates.map(s => `"${s.client.fileName ?? 'Untitled'}"`).join(', ')}). Close the plugin in the files you do not want, or ask again with a file name.`,
    };
  }
  const session = candidates[0]!;
  if (session.client.acceptImports === false) {
    return {
      waitingFor: `In Figma file "${session.client.fileName ?? 'Untitled'}", open the Figmafy plugin's Claude panel and turn on "Accept imports from Claude".`,
    };
  }
  return { session };
}

function sameName(a: string | undefined, b: string | undefined): boolean {
  return !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();
}

export interface JobManagerOptions {
  bridge: Bridge;
  store?: JobStore;
  /** Base delay for retry backoff, in ms. */
  backoffMs?: number;
}

/**
 * Runs capture and import jobs. Captures are serialized (one browser capture at
 * a time); imports are serialized per Figma session. Job state is persisted so
 * a waiting or interrupted job can be resumed by any Figmafy process.
 */
export class JobManager extends EventEmitter {
  readonly store: JobStore;
  private readonly bridge: Bridge;
  private readonly jobs = new Map<string, JobRecord>();
  private readonly running = new Map<string, AbortController>();
  private readonly captureLock = new Mutex();
  private readonly importLocks = new Map<string, Mutex>();
  private readonly backoffMs: number;
  /** Set by connect_figma_file: the default target for imports without a file. */
  defaultFigma?: { sessionId: string; fileName?: string; fileKey?: string; fileUrl?: string };

  constructor(options: JobManagerOptions) {
    super();
    this.setMaxListeners(100);
    this.bridge = options.bridge;
    this.store = options.store ?? new JobStore();
    this.backoffMs = options.backoffMs ?? 1500;
  }

  /** Deletes expired data and resumes interrupted jobs owned by processes that exited. */
  recover(): void {
    const settings = loadConfig().settings;
    try {
      const removed = this.store.cleanup(settings.retentionDays);
      if (removed.captures || removed.jobs) log.info('Removed expired data', removed);
    } catch (error) {
      log.warn('Cleanup failed', error);
    }
    const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
    for (const job of this.store.listJobs()) {
      if (TERMINAL_STATES.has(job.state) || job.ownerPid === process.pid) continue;
      if (isProcessAlive(job.ownerPid) || Date.parse(job.updatedAt) < dayAgo) continue;
      if (!this.store.claimJob(job.id)) continue;
      log.info(`Resuming interrupted job ${job.id} (${job.state}).`);
      for (const item of job.items) {
        if (item.capture.state === 'running') item.capture.state = 'pending';
        if (item.import?.state === 'running') item.import.state = 'pending';
      }
      job.ownerPid = process.pid;
      this.jobs.set(job.id, job);
      this.launch(job);
    }
  }

  get(id: string): JobRecord | undefined {
    return this.jobs.get(id) ?? this.store.loadJob(id);
  }

  list(): JobRecord[] {
    const byId = new Map(this.store.listJobs().map(j => [j.id, j]));
    for (const job of this.jobs.values()) byId.set(job.id, job);
    return [...byId.values()].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  }

  /** Creates and starts a job, or returns the identical job that is still running. */
  start(spec: JobSpec): { job: JobRecord; duplicate: boolean } {
    const specHash = crypto.createHash('sha256').update(JSON.stringify(spec)).digest('hex');
    const existing = this.list().find(
      j => j.specHash === specHash && !TERMINAL_STATES.has(j.state) && (j.ownerPid === process.pid || isProcessAlive(j.ownerPid)),
    );
    if (existing) return { job: existing, duplicate: true };

    const now = new Date().toISOString();
    const job: JobRecord = {
      id: `job-${crypto.randomUUID()}`,
      spec,
      specHash,
      state: 'QUEUED',
      message: 'Queued.',
      percent: 0,
      items: this.buildItems(spec),
      createdAt: now,
      updatedAt: now,
      ownerPid: process.pid,
      retryCount: 0,
    };
    if (!job.items.length) throw new Error('Nothing to do: no pages or captures were given.');
    this.jobs.set(job.id, job);
    this.store.claimJob(job.id);
    this.persist(job);
    this.launch(job);
    return { job, duplicate: false };
  }

  private buildItems(spec: JobSpec): JobItem[] {
    if (spec.kind === 'import') {
      return (spec.captureIds ?? []).map((captureId, index) => {
        const meta = this.store.loadCaptureMeta(captureId);
        if (!meta) throw new Error(`Capture ${captureId} was not found. It may have expired.`);
        const pageName = spec.figma?.pageName ?? meta.pageName;
        return {
          key: `i${index}`,
          url: meta.url,
          pageName,
          viewport: meta.viewport,
          frameName: meta.frameName,
          capture: { state: 'done', attempts: 0, captureId, summary: meta.summary },
          import: { state: 'pending', attempts: 0, warnings: [] },
        };
      });
    }
    const items: JobItem[] = [];
    spec.targets.forEach((target, t) => {
      const viewports = target.tabId !== undefined ? [{ name: 'Current tab', width: 0 }] : spec.viewports;
      for (const viewport of viewports) {
        const pageName = safeFigmaName(spec.figma?.pageName ?? target.pageName ?? 'Home');
        items.push({
          key: `p${t}-${viewport.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${viewport.width}`,
          url: target.url,
          tabId: target.tabId,
          pageName,
          viewport,
          frameName: target.tabId !== undefined ? safeFigmaName(target.pageName ?? 'Current tab') : frameNameFor(viewport.name, viewport.width),
          capture: { state: 'pending', attempts: 0 },
          import: spec.figma ? { state: 'pending', attempts: 0, warnings: [] } : undefined,
        });
      }
    });
    return items;
  }

  /** Requeues failed items, or the named items, of a finished job. */
  retry(id: string, itemKeys?: string[]): JobRecord {
    const job = this.get(id);
    if (!job) throw new Error(`Job ${id} was not found.`);
    if (!TERMINAL_STATES.has(job.state)) throw new Error(`Job ${id} is still ${job.state}. Cancel it first or wait.`);
    const keys = itemKeys?.length ? new Set(itemKeys) : undefined;
    let count = 0;
    for (const item of job.items) {
      const selected = keys ? keys.has(item.key) : item.capture.state === 'failed' || item.import?.state === 'failed';
      if (!selected) continue;
      count += 1;
      if (keys || item.capture.state === 'failed') {
        item.capture = { state: 'pending', attempts: 0 };
      }
      if (item.import) item.import = { state: 'pending', attempts: 0, warnings: [] };
    }
    if (!count) throw new Error('Nothing to retry: every item succeeded. Pass itemKeys to recapture specific items.');
    job.retryCount += 1;
    job.state = 'QUEUED';
    job.error = undefined;
    job.finishedAt = undefined;
    job.ownerPid = process.pid;
    this.jobs.set(job.id, job);
    this.store.claimJob(job.id);
    this.persist(job);
    this.launch(job);
    return job;
  }

  cancel(id: string): JobRecord {
    const job = this.get(id);
    if (!job) throw new Error(`Job ${id} was not found.`);
    if (TERMINAL_STATES.has(job.state)) return job;
    const controller = this.running.get(id);
    if (controller) {
      controller.abort();
    } else if (job.ownerPid !== process.pid && isProcessAlive(job.ownerPid)) {
      throw new Error('This job is running in another Claude window. Cancel it there.');
    } else {
      this.finish(job, 'CANCELLED', 'Cancelled.');
    }
    return job;
  }

  /**
   * Resolves when the job finishes or the timeout passes. With `returnOnWaiting`
   * (the default) it also returns as soon as the job needs the user, so the
   * client can relay the instructions; status polling passes false and also
   * returns when the instructions change.
   */
  wait(
    id: string,
    timeoutMs: number,
    onUpdate?: (job: JobRecord) => void,
    options: { returnOnWaiting?: boolean } = {},
  ): Promise<JobRecord> {
    const returnOnWaiting = options.returnOnWaiting ?? true;
    const initialWaiting = this.get(id)?.waitingFor;
    return new Promise(resolve => {
      const check = () => {
        const job = this.get(id);
        if (!job) return done(undefined);
        onUpdate?.(job);
        const waiting = !!job.waitingFor && (job.state === 'WAITING_FOR_FIGMA' || job.state === 'CONNECTING');
        if (TERMINAL_STATES.has(job.state) || (waiting && (returnOnWaiting || job.waitingFor !== initialWaiting))) {
          done(job);
        }
      };
      const listener = (job: JobRecord) => {
        if (job.id === id) check();
      };
      const timer = setTimeout(() => done(this.get(id)), Math.max(0, timeoutMs));
      const done = (job: JobRecord | undefined) => {
        clearTimeout(timer);
        this.off('update', listener);
        resolve(job ?? ({ id, state: 'FAILED', error: 'Job not found.' } as JobRecord));
      };
      this.on('update', listener);
      check();
    });
  }

  private persist(job: JobRecord): void {
    job.updatedAt = new Date().toISOString();
    try {
      this.store.saveJob(job);
    } catch (error) {
      log.warn('Could not save job', error);
    }
    this.emit('update', job);
  }

  private set(job: JobRecord, state: JobState, message: string, percent?: number): void {
    job.state = state;
    job.message = message;
    if (percent !== undefined) job.percent = Math.max(0, Math.min(100, Math.round(percent)));
    if (state !== 'WAITING_FOR_FIGMA' && state !== 'CONNECTING') job.waitingFor = undefined;
    this.persist(job);
  }

  private finish(job: JobRecord, state: JobState, message: string): void {
    job.finishedAt = new Date().toISOString();
    job.waitingFor = undefined;
    this.set(job, state, message, 100);
    this.store.releaseJob(job.id);
  }

  private launch(job: JobRecord): void {
    const controller = new AbortController();
    this.running.set(job.id, controller);
    void this.run(job, controller.signal)
      .catch(error => {
        const err = toBridgeError(error);
        if (err.code === 'CANCELLED') {
          this.finish(job, 'CANCELLED', 'Cancelled. Captured designs are kept and can be imported later.');
        } else {
          job.error = err.message;
          this.finish(job, 'FAILED', err.message);
        }
      })
      .finally(() => {
        this.running.delete(job.id);
      });
  }

  private progressFor(job: JobRecord, itemIndex: number, phase: 'capture' | 'import', fraction: number): number {
    const n = job.items.length;
    const captureShare = job.spec.figma ? 60 : 95;
    if (phase === 'capture') return ((itemIndex + fraction) / n) * captureShare;
    return captureShare + ((itemIndex + fraction) / n) * (100 - captureShare);
  }

  private async run(job: JobRecord, signal: AbortSignal): Promise<void> {
    job.startedAt ??= new Date().toISOString();
    const needsCapture = job.items.some(i => i.capture.state === 'pending');
    if (needsCapture) {
      await this.waitForExtension(job, signal);
      for (const [index, item] of job.items.entries()) {
        if (item.capture.state !== 'pending') continue;
        await this.captureLock.run(() => this.captureItem(job, item, index, signal));
      }
    }

    const importable = job.items.filter(i => i.import && i.import.state !== 'done' && i.capture.state === 'done');
    if (job.spec.figma && importable.length) {
      const session = await this.waitForFigma(job, signal);
      let lock = this.importLocks.get(session.sessionId);
      if (!lock) {
        lock = new Mutex();
        this.importLocks.set(session.sessionId, lock);
      }
      await lock.run(async () => {
        for (const [index, item] of job.items.entries()) {
          if (!item.import || item.import.state === 'done' || item.capture.state !== 'done') continue;
          await this.importItem(job, item, index, session, signal);
        }
      });
    }
    for (const item of job.items) {
      if (item.import && item.capture.state === 'failed') {
        item.import.state = 'failed';
        item.import.error = { code: 'CAPTURE_FAILED', message: 'Not imported because the capture failed.' };
      }
    }

    const ok = job.items.filter(i => i.capture.state === 'done' && (!i.import || i.import.state === 'done'));
    const critical = job.items.some(i => (i.capture.summary?.critical.length ?? 0) > 0);
    if (ok.length === job.items.length && !critical) {
      const where = job.figma?.fileName ? ` into "${job.figma.fileName}"` : '';
      this.finish(job, 'COMPLETED', job.spec.figma ? `Captured and imported ${ok.length} design(s)${where}.` : `Captured ${ok.length} design(s).`);
    } else if (ok.length > 0) {
      this.finish(job, 'PARTIALLY_COMPLETED', `${ok.length} of ${job.items.length} item(s) succeeded${critical ? ' (some with critical quality issues)' : ''}. See the quality report.`);
    } else {
      const first = job.items.find(i => i.capture.error || i.import?.error);
      job.error = first?.capture.error?.message ?? first?.import?.error?.message ?? 'All items failed.';
      this.finish(job, 'FAILED', job.error);
    }
  }

  private async waitForExtension(job: JobRecord, signal: AbortSignal): Promise<void> {
    const deadline = Date.now() + EXTENSION_WAIT_MS;
    this.set(job, 'CONNECTING', 'Connecting to the Figmafy Chrome Extension...', job.percent);
    for (;;) {
      const status = await this.bridge.status();
      const ext = status.components.find(c => c.role === 'extension');
      if (ext) {
        if (ext.client.hostPermission === false) {
          job.waitingFor =
            'Figmafy needs permission to open and read websites. In Chrome, open Figmafy > Settings > MCP Automation and click "Allow website access".';
        } else {
          job.waitingFor = undefined;
          return;
        }
      } else if (status.mode === 'offline') {
        job.waitingFor = `The Figmafy bridge is not running: ${status.lastError ?? 'unknown error'}. Run "npx -y @figmafy/mcp doctor".`;
      } else {
        job.waitingFor =
          'Open Chrome with the Figmafy extension. In Figmafy > Settings > MCP Automation, turn automation on and pair it (ask me for a pairing code).';
      }
      this.persist(job);
      if (Date.now() > deadline) {
        throw new BridgeRequestError('NOT_CONNECTED', `Chrome extension not ready. ${job.waitingFor}`);
      }
      await sleep(POLL_MS, signal);
    }
  }

  private async captureItem(job: JobRecord, item: JobItem, index: number, signal: AbortSignal): Promise<void> {
    const settings = loadConfig().settings;
    const maxAttempts = Math.max(1, Math.min(6, job.spec.retries + 1));
    item.capture.state = 'running';
    while (item.capture.attempts < maxAttempts) {
      item.capture.attempts += 1;
      const started = Date.now();
      const label = item.url ?? `tab ${item.tabId}`;
      try {
        this.set(job, 'OPENING_WEBSITE', `Opening ${label} at ${item.viewport.width || 'current'}px (attempt ${item.capture.attempts})...`,
          this.progressFor(job, index, 'capture', 0.05));
        const params: BridgeCaptureParams = {
          url: item.url,
          tabId: item.tabId,
          width: item.viewport.width || undefined,
          height: item.viewport.height,
          mode: job.spec.mode === 'sections'
            ? (job.spec.selectors && job.spec.selectors.length > 1 ? 'multi-section' : 'selected-section')
            : job.spec.mode,
          selectors: job.spec.mode === 'sections' ? job.spec.selectors : undefined,
          settleMs: job.spec.capture.settleMs,
          timeoutMs: settings.captureTimeoutSec * 1000,
          batch: job.spec.batch,
          options: {
            includeImages: job.spec.capture.includeImages,
            includeBackgroundImages: job.spec.capture.includeImages,
            hideWidgets: job.spec.capture.hideWidgets,
            maxNodes: job.spec.capture.maxNodes,
          },
        };
        const response = await this.bridge.request({ role: 'extension' }, 'capture', params, {
          timeoutMs: settings.captureTimeoutSec * 1000 + 30_000,
          signal,
          onEvent: (name, data) => {
            if (name !== 'progress' || !data || typeof data !== 'object') return;
            const p = data as { stage?: string; percent?: number; message?: string };
            const state: JobState = p.stage === 'OPENING_WEBSITE' ? 'OPENING_WEBSITE' : p.stage === 'WAITING_FOR_PAGE' ? 'WAITING_FOR_PAGE' : 'CAPTURING';
            const fraction = 0.1 + Math.max(0, Math.min(100, p.percent ?? 0)) / 100 * 0.75;
            this.set(job, state, safeFigmaName(p.message ?? 'Capturing...', 'Capturing...', 200), this.progressFor(job, index, 'capture', fraction));
          },
        });
        if (!response.payload) throw new BridgeRequestError('CAPTURE_FAILED', 'The extension returned no design data.');
        this.set(job, 'PROCESSING', 'Processing captured design...', this.progressFor(job, index, 'capture', 0.9));
        let raw: unknown;
        try {
          raw = JSON.parse(response.payload);
        } catch {
          throw new BridgeRequestError('CAPTURE_FAILED', 'The captured design was not valid JSON.');
        }
        const validation = validateWeb2FigmaDocument(raw);
        if (!validation.valid || !validation.sanitized) {
          const err = new BridgeRequestError('CAPTURE_FAILED', `Captured design failed validation: ${validation.errors[0]?.message ?? 'unknown error'}`);
          throw Object.assign(err, { code: 'VALIDATION_FAILED' });
        }
        this.set(job, 'VALIDATING', 'Checking capture quality...', this.progressFor(job, index, 'capture', 0.95));
        const doc = validation.sanitized;
        const result = response.result as BridgeCaptureResult;
        const summary = summarizeCapture(doc, result, Date.now() - started, item.viewport.width);
        const captureId = `cap-${crypto.randomUUID()}`;
        const meta: CaptureRecordMeta = {
          id: captureId,
          jobId: job.id,
          itemKey: item.key,
          url: item.url ?? result.finalUrl,
          pageName: item.pageName,
          viewport: item.viewport.width ? item.viewport : { name: 'Current tab', width: result.viewportWidth },
          frameName: item.frameName,
          capturedAt: new Date().toISOString(),
          summary,
        };
        this.store.saveCapture(meta, doc);
        item.capture.captureId = captureId;
        item.capture.summary = summary;
        if (summary.critical.length && item.capture.attempts < maxAttempts) {
          // A near-empty capture usually means the page had not rendered yet.
          throw new BridgeRequestError('CAPTURE_FAILED', summary.critical.join(' '));
        }
        item.capture.state = 'done';
        item.capture.error = undefined;
        this.persist(job);
        return;
      } catch (error) {
        const err = itemError(error);
        if (err.code === 'CANCELLED' || signal.aborted) {
          item.capture.state = 'pending';
          throw new BridgeRequestError('CANCELLED', 'Job cancelled.');
        }
        item.capture.error = err;
        const retryable = RETRYABLE.has(err.code) || (error as { code?: string }).code === 'VALIDATION_FAILED';
        log.warn(`Capture attempt ${item.capture.attempts} failed for ${item.key}`, err.message);
        if (!retryable || item.capture.attempts >= maxAttempts) {
          // Keep a near-empty capture rather than nothing.
          item.capture.state = item.capture.captureId ? 'done' : 'failed';
          this.persist(job);
          return;
        }
        await sleep(this.backoffMs * 2 ** (item.capture.attempts - 1), signal);
      }
    }
  }

  private async waitForFigma(job: JobRecord, signal: AbortSignal): Promise<ComponentSession> {
    let announced = false;
    for (;;) {
      const status = await this.bridge.status();
      const spec = { ...job.spec.figma!, ...(this.defaultTarget(job)) };
      const match = matchFigmaSession(status.components, spec);
      if (match.session) {
        const session = match.session;
        job.figma = {
          sessionId: session.sessionId,
          fileName: session.client.fileName,
          fileKey: session.client.fileKey,
          link: session.client.fileKey
            ? figmaLink(session.client.fileKey, session.client.fileName)
            : job.spec.figma?.fileUrl,
          linkVerified: !!session.client.fileKey,
        };
        this.set(job, 'IMPORTING', `Connected to Figma file "${session.client.fileName ?? 'Untitled'}".`, job.percent);
        return session;
      }
      if (!announced || job.waitingFor !== match.waitingFor) {
        job.waitingFor = match.waitingFor;
        this.set(job, 'WAITING_FOR_FIGMA', 'Waiting for Figma. Captured designs are saved.', job.percent);
        announced = true;
      }
      await sleep(POLL_MS, signal);
    }
  }

  private defaultTarget(job: JobRecord): Partial<NonNullable<JobSpec['figma']>> {
    const spec = job.spec.figma;
    if (!this.defaultFigma || spec?.fileName || spec?.fileUrl || spec?.fileKey || spec?.sessionId) return {};
    return { sessionId: this.defaultFigma.sessionId };
  }

  private async importItem(job: JobRecord, item: JobItem, index: number, session: ComponentSession, signal: AbortSignal): Promise<void> {
    const imp = item.import!;
    imp.state = 'running';
    imp.attempts += 1;
    try {
      this.set(job, 'IMPORTING', `Importing ${item.frameName} into "${item.pageName}"...`, this.progressFor(job, index, 'import', 0.05));
      const doc = this.store.loadCaptureDocument(item.capture.captureId!);
      if (!doc) throw new BridgeRequestError('IMPORT_FAILED', 'The captured design is no longer on disk. Recapture it.');
      let format: BridgeImportParams['format'] = 'zip-base64';
      let payload: string;
      try {
        payload = uint8ArrayToBase64(await exportDesignToZip(doc));
      } catch {
        // Very large designs exceed the ZIP design.json limit; send JSON with embedded assets.
        format = 'json';
        payload = JSON.stringify(doc);
      }
      const params: BridgeImportParams = {
        format,
        target: {
          pageName: item.pageName,
          frameName: item.frameName,
          key: `capture:${item.capture.captureId}`,
          reimport: job.spec.figma?.reimport ?? false,
        },
        options: { applyAutoLayout: job.spec.figma?.applyAutoLayout ?? true, createMissingImagePlaceholders: true, scale: 1 },
      };
      const response = await this.bridge.request({ role: 'figma', sessionId: session.sessionId }, 'import', params, {
        timeoutMs: IMPORT_TIMEOUT_MS,
        signal,
        payload,
        onEvent: (name, data) => {
          if (name !== 'progress' || !data || typeof data !== 'object') return;
          const p = data as { processed?: number; total?: number; message?: string };
          const fraction = p.total ? Math.min(1, (p.processed ?? 0) / p.total) * 0.8 : 0.3;
          this.set(job, 'IMPORTING', safeFigmaName(p.message ?? 'Importing...', 'Importing...', 200), this.progressFor(job, index, 'import', fraction));
        },
      });
      imp.result = response.result as BridgeImportResult;
      this.set(job, 'VERIFYING', `Verifying ${item.frameName} in Figma...`, this.progressFor(job, index, 'import', 0.9));
      const verify = await this.bridge.request({ role: 'figma', sessionId: session.sessionId }, 'verify', { nodeId: imp.result.nodeId }, {
        timeoutMs: 60_000,
        signal,
      });
      imp.verify = verify.result as BridgeVerifyResult;
      if (!imp.verify.exists) throw new BridgeRequestError('IMPORT_FAILED', 'Figma did not confirm the imported frame.');
      const thumbnail = doc.metadata.thumbnailDataUrl;
      if (thumbnail && job.spec.mode !== 'sections') {
        try {
          const compared = await this.bridge.request({ role: 'figma', sessionId: session.sessionId }, 'compare', {
            nodeId: imp.result.nodeId,
            viewportWidth: item.capture.summary?.viewportWidth || doc.metadata.viewport.width,
            viewportHeight: item.capture.summary?.viewportHeight || doc.metadata.viewport.height,
          }, { timeoutMs: 60_000, signal, payload: thumbnail });
          const similarity = (compared.result as { similarityPercent?: number }).similarityPercent;
          if (typeof similarity === 'number') imp.similarityPercent = similarity;
        } catch (error) {
          imp.warnings.push(`Visual comparison skipped: ${itemError(error).message}`);
        }
      }
      imp.warnings.push(...compareImport(item));
      if (session.client.fileKey) {
        job.figma = { ...job.figma, link: figmaLink(session.client.fileKey, imp.result.fileName, imp.result.nodeId), linkVerified: true };
      }
      if (imp.result.fileName && job.figma) job.figma.fileName = imp.result.fileName;
      imp.state = 'done';
      imp.error = undefined;
      this.persist(job);
    } catch (error) {
      const err = itemError(error);
      if (err.code === 'CANCELLED' || signal.aborted) {
        imp.state = 'pending';
        throw new BridgeRequestError('CANCELLED', 'Job cancelled.');
      }
      imp.state = 'failed';
      imp.error = err;
      this.persist(job);
    }
  }
}
