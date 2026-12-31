import type { ExtensionMessage } from '../utils/messages.js';
import { ensureOffscreen } from './clipboard.js';

const popupOpen = async () =>
  (await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.POPUP] })).length > 0;

/**
 * Records the tab in the offscreen page. Chrome takes the focus from the
 * toolbar popup when a recording starts, which closes it: a recorder inside
 * the popup ended with it. Resolves when frames can be read.
 */
export async function startRecording(tabId: number, windowId: number): Promise<void> {
  const watching = await popupOpen();
  await ensureOffscreen();
  const [page] = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => {
      const scale = Math.min(devicePixelRatio, 4096 / Math.max(innerWidth, innerHeight));
      return { width: Math.round(innerWidth * scale), height: Math.round(innerHeight * scale) };
    },
  });
  const streamId = await new Promise<string>((resolve, reject) => {
    chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (id) => {
      if (id) resolve(id);
      else reject(new Error(chrome.runtime.lastError?.message ?? 'Tab recording unavailable.'));
    });
  });
  const reply = await chrome.runtime.sendMessage({ type: 'OFFSCREEN_RECORD', tabId, streamId, ...page?.result } satisfies ExtensionMessage);
  if (!reply?.ok) throw new Error(reply?.error ?? 'Tab recording unavailable.');
  if (watching) void reopenPopup(windowId).catch(() => {});
}

/** Brings the progress back when starting the recording closed the popup. */
async function reopenPopup(windowId: number): Promise<void> {
  for (let i = 0; i < 12; i++) {
    if (!(await popupOpen())) return chrome.action.openPopup({ windowId });
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

export async function stopRecording(): Promise<void> {
  await chrome.runtime.sendMessage({ type: 'OFFSCREEN_RECORD' } satisfies ExtensionMessage).catch(() => {});
}
