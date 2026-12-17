import { fetchAssetSafe, uint8ArrayToBase64 } from '@web2figma/asset-manager';
import type {
  CaptureViewport,
  Web2FigmaDocument,
} from '@web2figma/shared-schema';
import {
  checkUrlAccessibility,
  VIEWPORT_PRESET_WIDTHS,
  type ActiveTabInfo,
  type CaptureProgressEvent,
  type ExtensionMessage,
  type StoredCaptureState,
} from '../utils/messages.js';

let captureState: StoredCaptureState = {
  status: 'idle',
  updatedAt: Date.now(),
};

type CaptureRequest = Extract<ExtensionMessage, { type: 'REQUEST_CAPTURE' }>;
interface CaptureJob {
  windowId?: number;
  tabId?: number;
  panelTabId?: number;
}
let activeJob: CaptureJob | undefined;

function updateState(partial: Partial<StoredCaptureState>): void {
  captureState = {
    ...captureState,
    ...partial,
    updatedAt: Date.now(),
  };
}

function broadcastProgress(progress: CaptureProgressEvent): void {
  updateState({ status: 'capturing', progress });
  chrome.runtime
    .sendMessage({ type: 'CAPTURE_PROGRESS', progress } satisfies ExtensionMessage)
    .catch(() => {
      // Popup may be closed; state is preserved in memory
    });
}

async function setBadge(text: string, color: string): Promise<void> {
  try {
    await chrome.action.setBadgeText({ text });
    await chrome.action.setBadgeBackgroundColor({ color });
  } catch {
    // Ignore badge errors
  }
}

async function ensureContentScriptInjected(tabId: number): Promise<void> {
  try {
    const resp = await chrome.tabs.sendMessage(tabId, {
      type: 'PING_CONTENT',
    } satisfies ExtensionMessage);
    if (resp && resp.ok) return;
  } catch {
    // Not injected yet — inject now
  }

  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content.js'],
    });
  } catch (err) {
    throw new Error(
      `Unable to inject capture script into this page: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // Verify content script responds
  const verify = await chrome.tabs.sendMessage(tabId, {
    type: 'PING_CONTENT',
  } satisfies ExtensionMessage);
  if (!verify || !verify.ok) {
    throw new Error('Capture script failed to initialize on this tab.');
  }
}

async function captureThumbnailSafe(windowId?: number): Promise<string | undefined> {
  try {
    if (typeof windowId === 'number') {
      return await chrome.tabs.captureVisibleTab(windowId, {
        format: 'jpeg',
        quality: 65,
      });
    }
    return await chrome.tabs.captureVisibleTab({
      format: 'jpeg',
      quality: 65,
    });
  } catch {
    return undefined;
  }
}

async function waitForTabComplete(tabId: number, timeoutMs = 15000): Promise<void> {
  // A fast tab can finish between tabs.get and registering onUpdated.
  // Checking the tab also stops the wait promptly when its window closes.
  const deadline = Date.now() + timeoutMs;
  while ((await chrome.tabs.get(tabId)).status !== 'complete') {
    if (Date.now() >= deadline) throw new Error('Simulated viewport page load timed out.');
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  await new Promise(resolve => setTimeout(resolve, 500));
}

async function showCaptureResult(tabId: number, panelTabId?: number) {
  // Return from the temporary progress panel to the original toolbar.
  // Leave the result available in the panel if the user switched away.
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!active || captureState.tabId !== tabId || captureState.status === 'capturing') return;
  if (active.id !== tabId && active.id !== panelTabId) return;
  const win = await chrome.windows.get(active.windowId);
  if (!win.focused) return;
  const source = await chrome.tabs.get(tabId);
  if (!source.active) return;
  if (active.windowId !== source.windowId) await chrome.windows.update(source.windowId, { focused: true });
  const popups = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.POPUP] });
  if (!popups.length) await chrome.action.openPopup({ windowId: source.windowId });
  if (panelTabId !== undefined) {
    const panel = await chrome.tabs.get(panelTabId);
    if (panel.windowId !== source.windowId && panel.url === chrome.runtime.getURL('popup.html')) {
      await chrome.tabs.remove(panelTabId);
    }
  }
}

async function runCaptureOnTab(
  { tabId, options, workArea }: CaptureRequest,
  job: CaptureJob,
  progressWindowId?: number,
): Promise<Web2FigmaDocument> {
  const tab = await chrome.tabs.get(tabId);
  const access = checkUrlAccessibility(tab.url);
  if (!access.accessible || !tab.url) {
    throw new Error(access.restrictedReason ?? 'This page cannot be captured.');
  }

  // Determine if simulated viewport width is requested
  const targetWidth =
    options.viewportPreset === 'custom'
      ? Math.max(320, Math.min(2560, options.customViewportWidth || 1440))
      : VIEWPORT_PRESET_WIDTHS[options.viewportPreset];

  const isSimulated = options.viewportPreset !== 'current' && typeof targetWidth === 'number';

  if (isSimulated && targetWidth) {
    broadcastProgress({
      stage: 'PREPARING',
      percent: 4,
      message: `Opening ${targetWidth}px simulated viewport window...`,
    });

    // The progress window uses the same Chrome popup frame as the website.
    const outerWidth = targetWidth + workArea.frameWidth;
    const panel = progressWindowId === undefined ? undefined : await chrome.windows.get(progressWindowId);
    const freeWidth = (panel?.left ?? workArea.left + workArea.width) - workArea.left;
    const createdWin = await chrome.windows.create({
      url: tab.url,
      type: 'popup',
      width: outerWidth,
      left: workArea.left + Math.max(0, Math.floor((freeWidth - outerWidth) / 2)),
      top: workArea.top,
      height: Math.min(900, workArea.height),
      focused: true,
    });

    const simTabId = createdWin?.tabs?.[0]?.id;
    const simWindowId = createdWin?.id;
    if (!simTabId || !simWindowId) {
      if (simWindowId) await chrome.windows.remove(simWindowId).catch(() => {});
      throw new Error('Failed to open simulated viewport window.');
    }

    try {
      if (activeJob !== job) throw new Error('Capture cancelled.');
      job.windowId = simWindowId;
      job.tabId = simTabId;
      // When the two windows cannot fit side by side, keep the smaller
      // progress panel over the right edge of the visible website.
      if (panel?.id !== undefined && outerWidth > freeWidth) {
        await chrome.windows.update(panel.id, { focused: true }).catch(() => {});
      }
      await waitForTabComplete(simTabId);
      if (activeJob !== job) throw new Error('Capture cancelled.');
      await ensureContentScriptInjected(simTabId);
      const thumbnail = await captureThumbnailSafe(simWindowId);

      const viewportOverride: Partial<CaptureViewport> = {
        preset: options.viewportPreset,
        simulated: true,
        requestedWidth: targetWidth,
      };

      const resp = await chrome.tabs.sendMessage(simTabId, {
        type: 'RUN_CAPTURE_IN_CONTENT',
        options,
        viewportOverride,
      } satisfies ExtensionMessage);

      if (!resp || !resp.ok || !resp.document) {
        throw new Error(resp?.error ?? 'Simulated viewport capture failed.');
      }

      const doc = resp.document as Web2FigmaDocument;
      if (thumbnail) doc.metadata.thumbnailDataUrl = thumbnail;
      return doc;
    } finally {
      await chrome.windows.remove(simWindowId).catch(() => {});
    }
  }

  // Standard capture directly in the active tab
  await ensureContentScriptInjected(tabId);
  const thumbnail = await captureThumbnailSafe(tab.windowId);
  if (activeJob !== job) throw new Error('Capture cancelled.');

  const resp = await chrome.tabs.sendMessage(tabId, {
    type: 'RUN_CAPTURE_IN_CONTENT',
    options,
  } satisfies ExtensionMessage);

  if (!resp || !resp.ok || !resp.document) {
    throw new Error(resp?.error ?? 'Website capture failed.');
  }

  const doc = resp.document as Web2FigmaDocument;
  if (thumbnail) doc.metadata.thumbnailDataUrl = thumbnail;
  return doc;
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

  if (msg.type === 'CAPTURE_ACTIVE_FRAME') {
    const tab = sender.tab;
    if (!tab?.id || sender.frameId !== 0 || tab.id !== captureState.tabId ||
        captureState.status !== 'capturing') return false;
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

  if (msg.type === 'GET_ACTIVE_TAB_INFO') {
    getActiveTabInfo()
      .then((info) => sendResponse({ ok: true, info }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (msg.type === 'GET_CAPTURE_STATE') {
    sendResponse({ ok: true, state: captureState });
    return false;
  }

  if (msg.type === 'CLEAR_CAPTURE_STATE') {
    updateState({ status: 'idle', document: undefined, error: undefined, progress: undefined });
    void setBadge('', '#69376F');
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'CAPTURE_PROGRESS') {
    if (sender.tab && sender.tab.id !== (activeJob?.tabId ?? captureState.tabId)) return false;
    if (captureState.status === 'idle') return false;
    updateState({ status: 'capturing', progress: msg.progress });
    return false;
  }

  if (msg.type === 'REQUEST_CAPTURE') {
    const job: CaptureJob = {
      panelTabId: msg.options.viewportPreset === 'current' ? undefined : sender.tab?.id,
    };
    activeJob = job;
    updateState({
      status: 'capturing',
      tabId: msg.tabId,
      error: undefined,
      document: undefined,
      progress: { stage: 'PREPARING', percent: 2, message: 'Starting capture...' },
    });
    void setBadge('...', '#69376F');

    runCaptureOnTab(msg, job, sender.tab?.windowId)
      .then((doc) => {
        if (activeJob !== job) return sendResponse({ ok: false, error: 'Capture cancelled.' });
        activeJob = undefined;
        updateState({
          status: 'completed',
          document: doc,
          error: undefined,
          progress: { stage: 'COMPLETED', percent: 100, message: 'Capture ready!' },
        });
        void setBadge('OK', '#16A34A');
        chrome.runtime.sendMessage({ type: 'CAPTURE_READY' } satisfies ExtensionMessage).catch(() => {});
        void showCaptureResult(msg.tabId, job.panelTabId).catch(() => {});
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
        void setBadge('!', '#DC2626');
        void showCaptureResult(msg.tabId, job.panelTabId).catch(() => {});
        sendResponse({ ok: false, error: errorMsg });
      });

    return true;
  }

  if (msg.type === 'START_SECTION_PICKER') {
    updateState({
      status: 'selecting',
      tabId: msg.tabId,
      error: undefined,
      progress: { stage: 'PREPARING', percent: 0, message: 'Select a section on the page...' },
    });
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
        void setBadge('!', '#DC2626');
        sendResponse({ ok: false, error: errorMsg });
      });

    return true;
  }

  if (msg.type === 'SECTION_CAPTURE_COMPLETE') {
    const winId = sender.tab?.windowId;
    captureThumbnailSafe(winId)
      .then((thumb) => {
        if (thumb) msg.document.metadata.thumbnailDataUrl = thumb;
        updateState({
          status: 'completed',
          document: msg.document,
          error: undefined,
          progress: { stage: 'COMPLETED', percent: 100, message: 'Section captured!' },
        });
        void setBadge('OK', '#16A34A');
      })
      .catch(() => {
        updateState({
          status: 'completed',
          document: msg.document,
          error: undefined,
        });
        void setBadge('OK', '#16A34A');
      });
    return false;
  }

  if (msg.type === 'SECTION_CAPTURE_ERROR') {
    updateState({ status: 'error', error: msg.error });
    void setBadge('!', '#DC2626');
    return false;
  }

  if (msg.type === 'SECTION_PICKER_CANCELLED') {
    updateState({ status: 'idle', error: undefined, progress: undefined });
    void setBadge('', '#69376F');
    return false;
  }

  if (msg.type === 'CANCEL_CAPTURE') {
    const targetTabId = activeJob?.tabId ?? msg.tabId ?? captureState.tabId;
    const panelTabId = activeJob?.panelTabId;
    if (activeJob?.windowId !== undefined) void chrome.windows.remove(activeJob.windowId).catch(() => {});
    activeJob = undefined;
    updateState({ status: 'idle', error: undefined, progress: undefined });
    if (panelTabId !== undefined && msg.tabId !== undefined) {
      void showCaptureResult(msg.tabId, panelTabId).catch(() => {});
    }
    void setBadge('', '#69376F');
    if (typeof targetTabId === 'number' && targetTabId >= 0) {
      chrome.tabs
        .sendMessage(targetTabId, { type: 'CONTENT_CANCEL_CAPTURE' } satisfies ExtensionMessage)
        .catch(() => {});
    }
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
