import { fetchAssetSafe, uint8ArrayToBase64 } from '@web2figma/asset-manager';
import type { Web2FigmaDocument } from '@web2figma/shared-schema';
import {
  checkUrlAccessibility,
  VIEWPORT_PRESET_WIDTHS,
  type ActiveTabInfo,
  type CaptureProgressEvent,
  type CaptureStatusNote,
  type ExtensionMessage,
  type StoredCaptureState,
} from '../utils/messages.js';
import { captureThumbnailSafe, ensureContentScriptInjected, waitForPageLoad, waitForTabComplete } from './tabs.js';
import { loadCaptureState, saveCaptureState } from './captureStore.js';
import { holdPage, isPageHeld, releasePage, screenshotPage } from './pageControl.js';
import { fitWidth, hasHostPermission } from './automation.js';
import { framedSite } from './framedSite.js';
import { startRecording, stopRecording } from './recording.js';
import {
  handleAutomationContentProgress,
  handleMcpPopupMessage,
  initMcpBridge,
  isAutomationTab,
} from './mcpBridge.js';

let captureState: StoredCaptureState = {
  status: 'idle',
  updatedAt: Date.now(),
};

type CaptureRequest = Extract<ExtensionMessage, { type: 'REQUEST_CAPTURE' }>;
interface CaptureJob {
  /** The tab being captured: the user's own, or the temporary one at the chosen width. */
  tabId: number;
  /** Window or tab opened for this capture. */
  windowId?: number;
  temporaryTab?: boolean;
}
let activeJob: CaptureJob | undefined;

function updateState(partial: Partial<StoredCaptureState>): void {
  const { status, document } = captureState;
  captureState = {
    ...captureState,
    ...partial,
    updatedAt: Date.now(),
  };
  if (captureState.status !== status || captureState.document !== document) void saveCaptureState(captureState);
}

/** Tab the user started the capture from; it shows the progress. */
let statusTabId: number | undefined;

function showStatus(note?: CaptureStatusNote): void {
  if (statusTabId === undefined) return;
  chrome.tabs.sendMessage(statusTabId, { type: 'CAPTURE_STATUS', note } satisfies ExtensionMessage).catch(() => {
    // The user moved that tab to another page; the badge still shows progress.
  });
}

let shownPercent = -1;

function showProgress({ percent, message }: CaptureProgressEvent): void {
  if (percent !== shownPercent) {
    shownPercent = percent;
    void setBadge(`${percent}%`, '#69376F');
  }
  void chrome.action.setTitle?.({ title: `Figmafy ${percent}%: ${message}` });
  showStatus({ state: 'running', percent, message });
}

/**
 * Ends the progress display. Without a state the capture was cancelled. The
 * outcome shows on the captured tab alone, and Chrome removes a tab's badge
 * when it reloads or opens another page.
 */
function showOutcome(state?: 'done' | 'error', message = ''): void {
  shownPercent = -1;
  const { tabId } = captureState;
  void setBadge('', '#69376F');
  if (tabId !== undefined) {
    void setBadge(state === 'done' ? 'OK' : state === 'error' ? '!' : null, state === 'done' ? '#16A34A' : state === 'error' ? '#DC2626' : '#69376F', tabId);
  }
  void chrome.action.setTitle?.({ title: 'Figmafy' });
  if (state && tabId !== undefined) {
    void pageIdOf(tabId).then(pageId => {
      if (captureState.tabId === tabId && captureState.status !== 'capturing') {
        captureState = { ...captureState, pageId };
        void saveCaptureState(captureState);
      }
    });
  }
  showStatus(state && { state, percent: 100, message });
  statusTabId = undefined;
}

const READY_MESSAGE = 'Capture ready. Click the Figmafy icon to copy it to Figma.';

// Chrome may stop this worker when it is idle. Bring back the finished capture,
// and do not leave the popup waiting for one that died with the worker.
const restored = loadCaptureState().then((saved) => {
  if (!saved || captureState.status !== 'idle' || activeJob) return;
  captureState = saved;
  if (saved.status === 'capturing') {
    updateState({ status: 'error', error: 'Chrome stopped the capture. Please capture again.' });
    showOutcome('error', 'Chrome stopped the capture.');
  }
});

function broadcastProgress(progress: CaptureProgressEvent): void {
  updateState({ status: 'capturing', progress });
  showProgress(progress);
  chrome.runtime
    .sendMessage({ type: 'CAPTURE_PROGRESS', progress } satisfies ExtensionMessage)
    .catch(() => {
      // Popup may be closed; state is preserved in memory
    });
}

/** The page a tab shows now: another one after a reload or a visit elsewhere, also inside a single-page app. */
async function pageIdOf(tabId: number): Promise<string | undefined> {
  const [page] = await chrome.scripting.executeScript({
    target: { tabId }, func: () => location.origin + location.pathname + location.search,
  }).catch(() => []);
  return page && `${page.documentId} ${page.result}`;
}

/** What a newly opened popup shows: a finished capture belongs to the page it was made from. */
async function stateForPopup(): Promise<StoredCaptureState> {
  const { status, tabId, pageId } = captureState;
  if (status !== 'completed' && status !== 'error') return captureState;
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (active?.id === undefined || active.id !== tabId) return { status: 'idle', updatedAt: Date.now() };
  if (pageId !== undefined && await pageIdOf(tabId) !== pageId) {
    updateState({ status: 'idle', document: undefined, error: undefined, progress: undefined });
    showOutcome();
  }
  return captureState;
}

/** Without a tab the badge shows on every tab; `null` returns a tab to that one. */
async function setBadge(text: string | null, color: string, tabId?: number): Promise<void> {
  const tab = tabId === undefined ? {} : { tabId };
  try {
    await chrome.action.setBadgeText({ text: text as string, ...tab });
    await chrome.action.setBadgeBackgroundColor({ color, ...tab });
  } catch {
    // Ignore badge errors
  }
}

async function showCaptureResult(tabId: number) {
  // Open the result when the user is still on the captured website. Anyone
  // who moved on to other work sees the badge and is not interrupted.
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (active?.id !== tabId || captureState.tabId !== tabId || captureState.status === 'capturing') return;
  const win = await chrome.windows.get(active.windowId);
  if (!win.focused) return;
  const popups = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.POPUP] });
  if (!popups.length) await chrome.action.openPopup({ windowId: active.windowId });
}

function checkJob(job: CaptureJob): void {
  if (activeJob !== job) throw new Error('Capture cancelled.');
}

async function captureInContent(tabId: number, message: ExtensionMessage, failure: string): Promise<Web2FigmaDocument> {
  const resp = await chrome.tabs.sendMessage(tabId, message);
  if (!resp?.ok || !resp.document) throw new Error(resp?.error ?? failure);
  return resp.document as Web2FigmaDocument;
}

/**
 * Captures the page in its own background tab, laid out at exactly the
 * requested width. The user's tab, window and focus stay as they are.
 * Returns undefined when Chrome does not allow the debugger.
 */
async function captureInBackgroundTab(url: string, source: chrome.tabs.Tab, width: number,
  options: CaptureRequest['options'], job: CaptureJob): Promise<Web2FigmaDocument | undefined> {
  if (!(await hasHostPermission())) {
    throw new Error('Capturing at another width needs website access. Click Capture Website again and choose Allow.');
  }
  const tab = await chrome.tabs.create({
    url: 'about:blank', active: false, windowId: source.windowId, index: source.index + 1,
  });
  const tabId = tab.id!;
  let lost: (error: Error) => void = () => {};
  const ended = new Promise<never>((_, reject) => { lost = reject; });
  ended.catch(() => {});
  try {
    checkJob(job);
    // Set the width before the page loads, so it never sees another one.
    const held = await holdPage(tabId, { width, height: width < 600 ? 844 : 900 },
      () => lost(new Error('The capture tab was closed, or Cancel was clicked in Chrome\'s "started debugging" bar.')));
    if (!held) return undefined;
    job.tabId = tabId;
    job.temporaryTab = true;
    return await Promise.race([ended, (async () => {
      await chrome.tabs.update(tabId, { url, muted: true });
      await waitForPageLoad(tabId);
      checkJob(job);
      await ensureContentScriptInjected(tabId);
      const thumbnail = await screenshotPage(tabId, 'jpeg').catch(() => undefined);
      checkJob(job);
      const doc = await captureInContent(tabId, {
        type: 'RUN_CAPTURE_IN_CONTENT',
        options,
        viewportOverride: { preset: options.viewportPreset, simulated: false, requestedWidth: width },
      }, 'Capture at this width failed.');
      if (thumbnail) doc.metadata.thumbnailDataUrl = thumbnail;
      return doc;
    })()]);
  } finally {
    await releasePage(tabId);
    await chrome.tabs.remove(tabId).catch(() => {});
  }
}

/** Fallback without the debugger: a visible window of about the requested width. */
async function captureInWindow(url: string, width: number, { options, workArea }: CaptureRequest,
  job: CaptureJob): Promise<Web2FigmaDocument> {
  const outerWidth = width + workArea.frameWidth;
  const createdWin = await chrome.windows.create({
    url,
    type: 'popup',
    width: outerWidth,
    left: workArea.left + Math.max(0, Math.floor((workArea.width - outerWidth) / 2)),
    top: workArea.top,
    height: Math.min(900, workArea.height),
    focused: true,
  });

  const tabId = createdWin?.tabs?.[0]?.id;
  const windowId = createdWin?.id;
  if (!tabId || !windowId) {
    if (windowId) await chrome.windows.remove(windowId).catch(() => {});
    throw new Error('Failed to open simulated viewport window.');
  }

  try {
    checkJob(job);
    job.windowId = windowId;
    job.tabId = tabId;
    await waitForTabComplete(tabId);
    checkJob(job);
    await ensureContentScriptInjected(tabId);
    const viewport = await fitWidth(windowId, tabId, width);
    const thumbnail = await captureThumbnailSafe(windowId);
    checkJob(job);
    const doc = await captureInContent(tabId, {
      type: 'RUN_CAPTURE_IN_CONTENT',
      options,
      viewportOverride: {
        preset: options.viewportPreset, simulated: Math.abs(viewport.width - width) > 1, requestedWidth: width,
      },
    }, 'Simulated viewport capture failed.');
    if (thumbnail) doc.metadata.thumbnailDataUrl = thumbnail;
    return doc;
  } finally {
    await chrome.windows.remove(windowId).catch(() => {});
  }
}

async function runCaptureOnTab(request: CaptureRequest, job: CaptureJob): Promise<Web2FigmaDocument> {
  const { tabId } = request;
  let { options } = request;
  const tab = await chrome.tabs.get(tabId);
  const access = checkUrlAccessibility(tab.url);
  if (!access.accessible || !tab.url) {
    throw new Error(access.restrictedReason ?? 'This page cannot be captured.');
  }

  const framed = options.mode === 'full-page' ? await framedSite(tabId) : undefined;
  const url = framed?.url ?? tab.url;
  const targetWidth =
    options.viewportPreset === 'custom'
      ? Math.max(320, Math.min(2560, options.customViewportWidth || 1440))
      : VIEWPORT_PRESET_WIDTHS[options.viewportPreset] ?? framed?.width;

  if (typeof targetWidth === 'number') {
    // A tab in the background gives no video to record.
    options = { ...options, recordMotion: false, browserReference: false };
    statusTabId = tabId;
    await ensureContentScriptInjected(tabId).catch(() => {}); // Shows the progress there.
    broadcastProgress({
      stage: 'PREPARING',
      percent: 4,
      message: `Opening ${framed ? new URL(url).hostname : 'the page'} at ${targetWidth}px...`,
    });
    const doc = typeof chrome.debugger === 'undefined' ? undefined
      : await captureInBackgroundTab(url, tab, targetWidth, options, job);
    if (doc) return doc;
    checkJob(job);
    return captureInWindow(url, targetWidth, { ...request, options }, job);
  }

  // Standard capture directly in the active tab
  const recording = options.recordMotion || options.browserReference;
  try {
    await ensureContentScriptInjected(tabId);
    // Without video the content script samples screenshots of the tab instead.
    if (recording) await startRecording(tabId, tab.windowId).catch(() => {});
    const thumbnail = await captureThumbnailSafe(tab.windowId);
    checkJob(job);
    const doc = await captureInContent(tabId, { type: 'RUN_CAPTURE_IN_CONTENT', options }, 'Website capture failed.');
    if (thumbnail) doc.metadata.thumbnailDataUrl = thumbnail;
    return doc;
  } finally {
    // A capture started right after a cancel has a recording of its own.
    if (recording && (!activeJob || activeJob === job)) await stopRecording();
    // Held when the user switched to another tab meanwhile.
    await releasePage(tabId);
  }
}

async function getActiveTabInfo(): Promise<ActiveTabInfo> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || typeof tab.id !== 'number') {
    return {
      tabId: -1,
      url: '',
      domain: 'No active tab',
      title: 'No active tab',
      accessible: false,
      restrictedReason: 'Open a website tab to begin capturing.',
    };
  }

  const access = checkUrlAccessibility(tab.url);
  return {
    tabId: tab.id,
    url: tab.url ?? '',
    domain: access.domain,
    title: tab.title ?? access.domain,
    favIconUrl: tab.favIconUrl,
    accessible: access.accessible,
    restrictedReason: access.restrictedReason,
    windowWidth: tab.width,
    windowHeight: tab.height,
  };
}

chrome.runtime.onMessage.addListener((msg: ExtensionMessage, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return false;

  // MCP Automation settings live in the popup; only extension pages may change them.
  if (typeof msg.type === 'string' && msg.type.startsWith('MCP_') && msg.type !== 'MCP_STATUS') {
    // Content scripts report the web page's URL; extension pages (the toolbar
    // popup or popup.html opened in a window) report a chrome-extension:// URL.
    if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(''))) return false;
    return handleMcpPopupMessage(msg, sendResponse);
  }

  if (msg.type === 'CAPTURE_ACTIVE_FRAME') {
    const tab = sender.tab;
    const manualCapture = tab?.id === (activeJob?.tabId ?? captureState.tabId) && captureState.status === 'capturing';
    if (!tab?.id || sender.frameId !== 0 || (!manualCapture && !isAutomationTab(tab.id))) return false;
    if (isPageHeld(tab.id)) {
      screenshotPage(tab.id, 'png').then(frame => sendResponse({ frame }), error => sendResponse({ error: String(error) }));
      return true;
    }
    const checkActive = async () => {
      const [active] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
      if (active?.id !== tab.id || active?.url !== tab.url) throw new Error('Keep the captured tab active.');
    };
    void (async () => {
      await checkActive();
      const frame = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
      await checkActive();
      sendResponse({ frame });
    })().catch(error => sendResponse({ error: String(error) }));
    return true;
  }

  if (msg.type === 'SHOW_CAPTURE_WINDOW') {
    const tab = sender.tab;
    if (!tab?.id || sender.frameId !== 0) return false;
    const { id: tabId, windowId } = tab;
    const automation = isAutomationTab(tabId);
    if (!automation && (captureState.status !== 'capturing' || tabId !== (activeJob?.tabId ?? captureState.tabId))) return false;
    void (async () => {
      // Keep it rendering where it is. Only a window that MCP automation
      // opened may take the focus, never the user's own.
      if (!(await holdPage(tabId)) && automation) {
        await chrome.windows.update(windowId, { focused: true, state: 'normal' });
      }
      sendResponse({ ok: true });
    })().catch(error => sendResponse({ ok: false, error: String(error) }));
    return true;
  }

  if (msg.type === 'GET_ACTIVE_TAB_INFO') {
    getActiveTabInfo()
      .then((info) => sendResponse({ ok: true, info }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (msg.type === 'GET_CAPTURE_STATE') {
    void restored.then(() => msg.watching ? captureState : stateForPopup())
      .then(state => sendResponse({ ok: true, state }), () => sendResponse({ ok: true, state: captureState }));
    return true;
  }

  if (msg.type === 'CLEAR_CAPTURE_STATE') {
    updateState({ status: 'idle', document: undefined, error: undefined, progress: undefined });
    showOutcome();
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'CAPTURE_PROGRESS' && msg.automationId) {
    handleAutomationContentProgress(msg.automationId, msg.progress.percent, msg.progress.message);
    return false;
  }

  if (msg.type === 'CAPTURE_PROGRESS') {
    if (sender.tab && sender.tab.id !== (activeJob?.tabId ?? captureState.tabId)) return false;
    if (captureState.status === 'idle') return false;
    updateState({ status: 'capturing', progress: msg.progress });
    // "Completed" there still has to reach this worker.
    if (msg.progress.stage !== 'COMPLETED' && msg.progress.stage !== 'CANCELLED') showProgress(msg.progress);
    return false;
  }

  if (msg.type === 'REQUEST_CAPTURE') {
    const job: CaptureJob = { tabId: msg.tabId };
    activeJob = job;
    // The last outcome's badge would cover the progress on its tab.
    for (const id of new Set([captureState.tabId, msg.tabId])) if (id !== undefined) void setBadge(null, '#69376F', id);
    // A recording of this same tab would show the progress note in its frames.
    statusTabId = msg.options.recordMotion || msg.options.browserReference ? undefined : msg.tabId;
    updateState({
      status: 'capturing',
      tabId: msg.tabId,
      pageId: undefined,
      error: undefined,
      document: undefined,
      progress: { stage: 'PREPARING', percent: 2, message: 'Starting capture...' },
    });
    showProgress({ stage: 'PREPARING', percent: 2, message: 'Starting capture...' });
    // Calling any Chrome API keeps this worker alive while the page is busy.
    const keepalive = setInterval(() => void chrome.runtime.getPlatformInfo?.(), 20_000);

    runCaptureOnTab(msg, job)
      .finally(() => clearInterval(keepalive))
      .then((doc) => {
        if (activeJob !== job) return sendResponse({ ok: false, error: 'Capture cancelled.' });
        activeJob = undefined;
        updateState({
          status: 'completed',
          document: doc,
          error: undefined,
          progress: { stage: 'COMPLETED', percent: 100, message: 'Capture ready!' },
        });
        statusTabId ??= msg.tabId;
        showOutcome('done', READY_MESSAGE);
        chrome.runtime.sendMessage({ type: 'CAPTURE_READY' } satisfies ExtensionMessage).catch(() => {});
        void showCaptureResult(msg.tabId).catch(() => {});
        sendResponse({ ok: true, document: doc });
      })
      .catch((err) => {
        if (activeJob !== job) return sendResponse({ ok: false, error: 'Capture cancelled.' });
        activeJob = undefined;
        const errorMsg = err instanceof Error ? err.message : String(err);
        updateState({
          status: 'error',
          error: errorMsg,
          progress: { stage: 'ERROR', percent: 0, message: errorMsg },
        });
        statusTabId ??= msg.tabId;
        showOutcome('error', errorMsg);
        chrome.runtime.sendMessage({ type: 'CAPTURE_READY' } satisfies ExtensionMessage).catch(() => {});
        void showCaptureResult(msg.tabId).catch(() => {});
        sendResponse({ ok: false, error: errorMsg });
      });

    return true;
  }

  if (msg.type === 'START_SECTION_PICKER') {
    updateState({
      status: 'selecting',
      tabId: msg.tabId,
      pageId: undefined,
      error: undefined,
      progress: { stage: 'PREPARING', percent: 0, message: 'Select a section on the page...' },
    });
    statusTabId = msg.tabId;
    void setBadge('SEL', '#69376F');

    ensureContentScriptInjected(msg.tabId)
      .then(() =>
        chrome.tabs.sendMessage(msg.tabId, {
          type: 'CONTENT_START_SECTION_PICKER',
          options: msg.options,
        } satisfies ExtensionMessage),
      )
      .then(() => sendResponse({ ok: true }))
      .catch((err) => {
        const errorMsg = err instanceof Error ? err.message : String(err);
        updateState({ status: 'error', error: errorMsg });
        showOutcome('error', errorMsg);
        sendResponse({ ok: false, error: errorMsg });
      });

    return true;
  }

  if (msg.type === 'SECTION_CAPTURE_COMPLETE') {
    const tab = sender.tab;
    statusTabId ??= tab?.id;
    void (async () => {
      const thumb = isPageHeld(tab?.id) ? undefined : await captureThumbnailSafe(tab?.windowId);
      await releasePage(tab?.id);
      if (thumb) msg.document.metadata.thumbnailDataUrl = thumb;
      updateState({
        status: 'completed',
        document: msg.document,
        error: undefined,
        progress: { stage: 'COMPLETED', percent: 100, message: 'Section captured!' },
      });
      showOutcome('done', READY_MESSAGE);
    })();
    return false;
  }

  if (msg.type === 'SECTION_CAPTURE_ERROR') {
    void releasePage(sender.tab?.id);
    updateState({ status: 'error', error: msg.error });
    showOutcome('error', msg.error);
    return false;
  }

  if (msg.type === 'SECTION_PICKER_CANCELLED') {
    updateState({ status: 'idle', error: undefined, progress: undefined });
    showOutcome();
    return false;
  }

  if (msg.type === 'CANCEL_CAPTURE') {
    // The popup sends the tab it was reopened on, which may be another one.
    const targetTabId = activeJob?.tabId ?? captureState.tabId ?? msg.tabId;
    if (activeJob?.windowId !== undefined) void chrome.windows.remove(activeJob.windowId).catch(() => {});
    if (typeof targetTabId === 'number' && targetTabId >= 0) {
      chrome.tabs
        .sendMessage(targetTabId, { type: 'CONTENT_CANCEL_CAPTURE' } satisfies ExtensionMessage)
        .catch(() => {});
    }
    if (activeJob?.temporaryTab) void chrome.tabs.remove(activeJob.tabId).catch(() => {});
    else void releasePage(targetTabId);
    activeJob = undefined;
    updateState({ status: 'idle', error: undefined, progress: undefined });
    showOutcome();
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'FETCH_ASSET_VIA_BACKGROUND') {
    // Only fetch cross-origin assets from background if the user granted optional host permissions
    chrome.permissions
      .contains({ origins: ['<all_urls>'] })
      .then(async (hasPermission) => {
        if (!hasPermission) {
          sendResponse({
            ok: false,
            error: 'Optional external asset permission not granted.',
          });
          return;
        }
        const res = await fetchAssetSafe(msg.url, { timeoutMs: 10000, omitCorsMode: true });
        if (res.ok && res.bytes) {
          sendResponse({
            ok: true,
            base64: uint8ArrayToBase64(res.bytes),
            mimeType: res.mimeType,
          });
        } else {
          sendResponse({ ok: false, error: res.error ?? res.status });
        }
      })
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (msg.type === 'DOWNLOAD_EXPORT') {
    chrome.downloads
      .download({
        url: msg.dataUrl,
        filename: msg.filename,
        saveAs: true,
      })
      .then((downloadId) => sendResponse({ ok: true, downloadId }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  return false;
});

initMcpBridge();
