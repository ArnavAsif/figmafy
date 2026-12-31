import {
  DEFAULT_CAPTURE_OPTIONS,
  type BridgeCaptureParams,
  type BridgeCaptureResult,
  type BridgeErrorCode,
  type CaptureOptions,
  type Web2FigmaDocument,
} from '@web2figma/shared-schema';
import { checkUrlAccessibility, VIEWPORT_PRESET_WIDTHS, type ExtensionMessage } from '../utils/messages.js';
import { captureThumbnailSafe, ensureContentScriptInjected } from './tabs.js';
import { holdPage, releasePage } from './pageControl.js';
import { framedSite } from './framedSite.js';

/** An error with a bridge error code, sent back to the MCP server. */
export class AutomationError extends Error {
  constructor(
    readonly code: BridgeErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export interface AutomationProgress {
  stage: 'OPENING_WEBSITE' | 'WAITING_FOR_PAGE' | 'CAPTURING';
  percent: number;
  message: string;
}

const AUTOMATION_WINDOWS_KEY = 'figmafy_automation_windows';
const LOAD_TIMEOUT_MS = 45_000;
let activeCapture: { automationId: string; tabId?: number } | null = null;
const progressListeners = new Map<string, (progress: AutomationProgress) => void>();

export function isAutomationCaptureTab(tabId: number | undefined): boolean {
  return tabId !== undefined && activeCapture?.tabId === tabId;
}

/** Content-script progress for an automation capture. */
export function handleAutomationProgress(automationId: string, percent: number, message: string): void {
  progressListeners.get(automationId)?.({ stage: 'CAPTURING', percent, message });
}

async function rememberWindow(windowId: number, add: boolean): Promise<void> {
  const stored = await chrome.storage.session.get(AUTOMATION_WINDOWS_KEY);
  const ids = new Set<number>((stored[AUTOMATION_WINDOWS_KEY] as number[] | undefined) ?? []);
  if (add) ids.add(windowId);
  else ids.delete(windowId);
  await chrome.storage.session.set({ [AUTOMATION_WINDOWS_KEY]: [...ids] });
}

export async function automationWindowIds(): Promise<Set<number>> {
  const stored = await chrome.storage.session.get(AUTOMATION_WINDOWS_KEY);
  return new Set<number>((stored[AUTOMATION_WINDOWS_KEY] as number[] | undefined) ?? []);
}

export async function hasHostPermission(): Promise<boolean> {
  try {
    return await chrome.permissions.contains({ origins: ['<all_urls>'] });
  } catch {
    return false;
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new AutomationError('CANCELLED', 'Capture cancelled.'));
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(new AutomationError('CANCELLED', 'Capture cancelled.'));
    }, { once: true });
  });
}

function checkUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new AutomationError('INVALID_URL', 'The URL is not valid.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AutomationError('INVALID_URL', 'Only http and https pages can be captured.');
  }
  const access = checkUrlAccessibility(url);
  if (!access.accessible) throw new AutomationError('INVALID_URL', access.restrictedReason ?? 'This page cannot be captured.');
}

/** Waits for the tab to finish loading. Slow pages are captured anyway after the timeout. */
async function waitForLoad(tabId: number, signal: AbortSignal, timeoutMs: number): Promise<{ timedOut: boolean; tab: chrome.tabs.Tab }> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const tab = await chrome.tabs.get(tabId);
    if (tab.status === 'complete' && !tab.pendingUrl && tab.url && tab.url !== 'about:blank') return { timedOut: false, tab };
    if (Date.now() >= deadline) return { timedOut: true, tab };
    await sleep(200, signal);
  }
}

async function measureViewport(tabId: number): Promise<{ width: number; height: number }> {
  const [result] = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => ({ width: window.innerWidth, height: window.innerHeight }),
  });
  return (result?.result as { width: number; height: number } | undefined) ?? { width: 0, height: 0 };
}

/** Opens a dedicated window whose page viewport matches the requested width. */
async function openSizedWindow(url: string, width: number, height: number, signal: AbortSignal) {
  const anchor = await chrome.windows.getLastFocused().catch(() => undefined);
  // Chrome rejects bounds that are mostly off screen (small laptop displays, or
  // a wide viewport on a narrow monitor). Fall back to bounds that fit the
  // current window, then to Chrome's own placement. The capture engine still
  // lays the page out at the requested width when the window is narrower.
  const candidates: chrome.windows.CreateData[] = [
    { width: width + 16, height, left: anchor?.left ?? 0, top: anchor?.top ?? 0 },
    { width: width + 16, height },
    {
      width: Math.min(width + 16, anchor?.width ?? 1280),
      height: Math.min(height, anchor?.height ?? 800),
      left: anchor?.left ?? 0,
      top: anchor?.top ?? 0,
    },
    {},
  ];
  let created: chrome.windows.Window | undefined;
  let lastError: unknown;
  for (const bounds of candidates) {
    try {
      // Occluded or unfocused windows can pause rendering and lazy loading.
      created = await chrome.windows.create({ url, type: 'popup', focused: true, ...bounds });
      break;
    } catch (error) {
      lastError = error;
    }
  }
  if (!created) {
    throw new AutomationError('NAVIGATION_FAILED', `Chrome could not open the capture window: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
  }
  const windowId = created?.id;
  const tabId = created?.tabs?.[0]?.id;
  if (windowId === undefined || tabId === undefined) {
    if (windowId !== undefined) await chrome.windows.remove(windowId).catch(() => {});
    throw new AutomationError('NAVIGATION_FAILED', 'Chrome could not open the capture window.');
  }
  await rememberWindow(windowId, true);
  if (signal.aborted) {
    await closeWindow(windowId);
    throw new AutomationError('CANCELLED', 'Capture cancelled.');
  }
  return { windowId, tabId };
}

async function closeWindow(windowId: number): Promise<void> {
  await chrome.windows.remove(windowId).catch(() => {});
  await rememberWindow(windowId, false).catch(() => {});
}

export async function fitWidth(windowId: number, tabId: number, width: number): Promise<{ width: number; height: number }> {
  let viewport = await measureViewport(tabId);
  // Display scaling rounds window sizes, so a few passes may be needed.
  for (let i = 0; i < 4 && viewport.width && Math.abs(viewport.width - width) > 1; i += 1) {
    const win = await chrome.windows.get(windowId);
    try {
      await chrome.windows.update(windowId, { width: (win.width ?? width) + (width - viewport.width) });
    } catch {
      // The screen is too small for this width; the engine simulates it instead.
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 400));
    viewport = await measureViewport(tabId);
  }
  return viewport;
}

function captureOptions(params: BridgeCaptureParams, width: number | undefined): CaptureOptions {
  const o = params.options ?? {};
  return {
    ...DEFAULT_CAPTURE_OPTIONS,
    mode: params.mode,
    viewportPreset: width ? 'custom' : 'current',
    customViewportWidth: width ?? DEFAULT_CAPTURE_OPTIONS.customViewportWidth,
    includeImages: o.includeImages ?? true,
    includeSvgs: o.includeSvgs ?? true,
    includeBackgroundImages: o.includeBackgroundImages ?? o.includeImages ?? true,
    hideWidgets: o.hideWidgets ?? true,
    pauseAnimations: o.pauseAnimations ?? true,
    maxNodes: o.maxNodes ?? DEFAULT_CAPTURE_OPTIONS.maxNodes,
    maxScrollSteps: o.maxScrollSteps ?? DEFAULT_CAPTURE_OPTIONS.maxScrollSteps,
    // Tab video recording needs a user gesture, so automation never records.
    recordMotion: false,
    motionMode: 'off',
    browserReference: false,
    stateCaptureDelayMs: 0,
  };
}

async function runInContent(
  tabId: number,
  options: CaptureOptions,
  params: BridgeCaptureParams,
  automationId: string,
  width: number | undefined,
  signal: AbortSignal,
  fitted = false,
): Promise<Web2FigmaDocument> {
  const onAbort = () => {
    chrome.tabs.sendMessage(tabId, { type: 'CONTENT_CANCEL_CAPTURE' } satisfies ExtensionMessage).catch(() => {});
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    const timeout = Math.max(30_000, params.timeoutMs ?? 180_000);
    const response = await Promise.race([
      chrome.tabs.sendMessage(tabId, {
        type: 'RUN_CAPTURE_IN_CONTENT',
        options,
        // A window that really is the requested width is a real viewport, so
        // the capture may read its pixels (cross-origin widgets, WebGL).
        viewportOverride: width ? { preset: 'custom', simulated: !fitted, requestedWidth: width } : undefined,
        selectors: params.mode === 'selected-section' || params.mode === 'multi-section' ? params.selectors : undefined,
        automationId,
      } satisfies ExtensionMessage),
      new Promise<never>((_, reject) => setTimeout(() => reject(new AutomationError('TIMEOUT', 'Capture timed out.')), timeout)),
      new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new AutomationError('CANCELLED', 'Capture cancelled.')), { once: true })),
    ]);
    if (!response?.ok || !response.document) {
      if (response?.code === 'SELECTOR_NOT_FOUND') throw new AutomationError('SELECTOR_NOT_FOUND', response.error);
      if (response?.cancelled) throw new AutomationError('CANCELLED', 'Capture cancelled.');
      throw new AutomationError('CAPTURE_FAILED', response?.error ?? 'The page did not return a capture.');
    }
    return response.document as Web2FigmaDocument;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Captures a page for the MCP server with the existing Figmafy capture engine.
 * URLs open in their own sized window, which is closed afterwards, so the user's
 * tabs are left alone. Only one automation capture runs at a time.
 */
export async function automationCapture(
  params: BridgeCaptureParams,
  ctx: {
    automationId: string;
    signal: AbortSignal;
    defaultWidth: number;
    allowBatch: boolean;
    onProgress: (progress: AutomationProgress) => void;
  },
): Promise<{ result: BridgeCaptureResult; document: Web2FigmaDocument }> {
  if (activeCapture) throw new AutomationError('BUSY', 'Another automated capture is running in Chrome.');
  if (params.batch && !ctx.allowBatch) {
    throw new AutomationError('BATCH_DISABLED', 'Batch capture is turned off in Figmafy > Settings > MCP Automation.');
  }
  if (!(await hasHostPermission())) {
    throw new AutomationError(
      'PERMISSION_REQUIRED',
      'Figmafy needs website access for automation. In Chrome open Figmafy > Settings > MCP Automation and click "Allow website access".',
    );
  }
  const started = Date.now();
  const current = { automationId: ctx.automationId } as { automationId: string; tabId?: number };
  activeCapture = current;
  progressListeners.set(ctx.automationId, ctx.onProgress);
  let windowId: number | undefined;
  // Chrome APIs such as executeScript can wait forever on a frozen page. A hard
  // deadline releases the BUSY lock so one stuck page cannot block later captures.
  const limitMs = Math.max(30_000, params.timeoutMs ?? 180_000) + LOAD_TIMEOUT_MS + 60_000;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    deadlineTimer = setTimeout(() => reject(new AutomationError('TIMEOUT', 'The capture did not finish in time. Chrome may have stopped responding on this page.')), limitMs);
  });
  const cancelled = new Promise<never>((_, reject) => {
    if (ctx.signal.aborted) reject(new AutomationError('CANCELLED', 'Capture cancelled.'));
    ctx.signal.addEventListener('abort', () => reject(new AutomationError('CANCELLED', 'Capture cancelled.')), { once: true });
  });
  const run = async (): Promise<{ result: BridgeCaptureResult; document: Web2FigmaDocument }> => {
    let tabId: number;
    let width: number | undefined;
    let viewport: { width: number; height: number };
    let thumbnailWindow: number | undefined;

    if (params.tabId !== undefined) {
      const tab = await chrome.tabs.get(params.tabId).catch(() => {
        throw new AutomationError('NOT_CONNECTED', `Tab ${params.tabId} no longer exists.`);
      });
      checkUrl(tab.url ?? '');
      tabId = params.tabId;
      current.tabId = tabId;
      ctx.onProgress({ stage: 'WAITING_FOR_PAGE', percent: 5, message: 'Using the existing tab...' });
      await ensureContentScriptInjected(tabId);
      viewport = await measureViewport(tabId);
      thumbnailWindow = tab.active ? tab.windowId : undefined;
    } else {
      if (!params.url) throw new AutomationError('BAD_REQUEST', 'A URL or tabId is required.');
      checkUrl(params.url);
      width = params.width ?? ctx.defaultWidth;
      ctx.onProgress({ stage: 'OPENING_WEBSITE', percent: 2, message: `Opening ${new URL(params.url).hostname} at ${width}px...` });
      const opened = await openSizedWindow(params.url, width, params.height ?? 900, ctx.signal);
      windowId = opened.windowId;
      tabId = opened.tabId;
      current.tabId = tabId;
      ctx.onProgress({ stage: 'WAITING_FOR_PAGE', percent: 5, message: 'Waiting for the page to load...' });
      const loaded = await waitForLoad(tabId, ctx.signal, Math.min(LOAD_TIMEOUT_MS, params.timeoutMs ?? LOAD_TIMEOUT_MS));
      const url = loaded.tab.url ?? '';
      if (url.startsWith('chrome-error://') || url.startsWith('chrome://')) {
        throw new AutomationError('NAVIGATION_FAILED', `Chrome could not load ${params.url}.`);
      }
      checkUrl(url);
      const framed = params.mode === 'full-page' ? await framedSite(tabId) : undefined;
      if (framed) {
        checkUrl(framed.url);
        await chrome.tabs.update(tabId, { url: framed.url });
        await waitForLoad(tabId, ctx.signal, LOAD_TIMEOUT_MS);
      }
      await ensureContentScriptInjected(tabId);
      viewport = await fitWidth(opened.windowId, tabId, width);
      // Wider than the screen: lay the page out at the width all the same.
      if (Math.abs(viewport.width - width) > 1 && await holdPage(tabId, { width, height: params.height ?? 900 })) {
        viewport = await measureViewport(tabId);
      }
      thumbnailWindow = opened.windowId;
    }

    if (params.settleMs) await sleep(Math.min(30_000, params.settleMs), ctx.signal);
    const thumbnail = thumbnailWindow !== undefined ? await captureThumbnailSafe(thumbnailWindow) : undefined;
    ctx.onProgress({ stage: 'CAPTURING', percent: 10, message: 'Capturing layers...' });
    const fitted = !!width && !!viewport && Math.abs(viewport.width - width) <= 1;
    const document = await runInContent(tabId, captureOptions(params, width), params, ctx.automationId, width, ctx.signal, fitted);
    if (thumbnail) document.metadata.thumbnailDataUrl = thumbnail;
    const tab = await chrome.tabs.get(tabId);
    return {
      document,
      result: {
        url: params.url ?? tab.url ?? '',
        finalUrl: tab.url ?? '',
        title: tab.title ?? '',
        viewportWidth: viewport.width,
        viewportHeight: viewport.height,
        widthMatched: width === undefined || Math.abs(viewport.width - width) <= 1,
        durationMs: Date.now() - started,
      },
    };
  };
  try {
    return await Promise.race([run(), deadline, cancelled]);
  } finally {
    clearTimeout(deadlineTimer);
    progressListeners.delete(ctx.automationId);
    if (activeCapture === current) activeCapture = null;
    await releasePage(current.tabId);
    if (windowId !== undefined) await closeWindow(windowId);
  }
}

/** Opens a URL in a dedicated automation window and leaves it open. */
export async function automationOpenTab(params: { url: string; width?: number; height?: number }, signal: AbortSignal, defaultWidth: number) {
  if (!(await hasHostPermission())) {
    throw new AutomationError('PERMISSION_REQUIRED', 'Figmafy needs website access. Open Figmafy > Settings > MCP Automation and click "Allow website access".');
  }
  checkUrl(params.url);
  const width = params.width ?? defaultWidth;
  const { windowId, tabId } = await openSizedWindow(params.url, width, params.height ?? 900, signal);
  const loaded = await waitForLoad(tabId, signal, LOAD_TIMEOUT_MS);
  const viewport = await fitWidth(windowId, tabId, width).catch(() => ({ width: 0, height: 0 }));
  return {
    tabId,
    windowId,
    url: loaded.tab.url,
    title: loaded.tab.title,
    viewportWidth: viewport.width,
    loaded: !loaded.timedOut,
  };
}

export async function automationListTabs() {
  const automation = await automationWindowIds();
  const tabs = await chrome.tabs.query({});
  return tabs.slice(0, 200).filter(t => t.id !== undefined).map(t => {
    const access = checkUrlAccessibility(t.url);
    return {
      tabId: t.id!,
      windowId: t.windowId,
      title: (t.title ?? '').slice(0, 160),
      url: access.accessible ? t.url : undefined,
      capturable: access.accessible,
      active: t.active,
      automationWindow: automation.has(t.windowId),
    };
  });
}

export { VIEWPORT_PRESET_WIDTHS };
