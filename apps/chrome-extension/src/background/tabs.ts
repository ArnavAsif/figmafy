import type { ExtensionMessage } from '../utils/messages.js';

// Tab helpers shared by manual captures and MCP automation.

export async function ensureContentScriptInjected(tabId: number): Promise<void> {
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

export async function captureThumbnailSafe(windowId?: number): Promise<string | undefined> {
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

/**
 * Waits for a tab that started on about:blank to load its page. A page that
 * never finishes loading (a stalled tracker) is captured as it is.
 */
export async function waitForPageLoad(tabId: number, timeoutMs = 30000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const tab = await chrome.tabs.get(tabId);
    const opened = !!tab.url && tab.url !== 'about:blank';
    if (opened && tab.status === 'complete') break;
    if (Date.now() >= deadline) {
      if (opened) break;
      throw new Error('The page did not open in time.');
    }
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  await new Promise(resolve => setTimeout(resolve, 500));
}

export async function waitForTabComplete(tabId: number, timeoutMs = 15000): Promise<void> {
  // A fast tab can finish between tabs.get and registering onUpdated.
  // Checking the tab also stops the wait promptly when its window closes.
  const deadline = Date.now() + timeoutMs;
  while ((await chrome.tabs.get(tabId)).status !== 'complete') {
    if (Date.now() >= deadline) throw new Error('Simulated viewport page load timed out.');
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  await new Promise(resolve => setTimeout(resolve, 500));
}

