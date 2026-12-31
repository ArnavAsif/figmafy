import type { ExtensionMessage } from '../utils/messages.js';

const OFFSCREEN_URL = 'offscreen.html';
let creating: Promise<void> | null = null;

export async function ensureOffscreen(): Promise<void> {
  const url = chrome.runtime.getURL(OFFSCREEN_URL);
  const contexts = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    documentUrls: [url],
  });
  if (contexts.length) return;
  creating ??= chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: [chrome.offscreen.Reason.CLIPBOARD, chrome.offscreen.Reason.USER_MEDIA],
    justification: 'Copy a captured design as Figma paste data when Claude asks for it, and record motion on the captured tab.',
  }).finally(() => {
    creating = null;
  });
  await creating;
}

export interface ClipboardCopyResult {
  missing: number;
  rasterized: number;
  bytes: number;
}

/** Copies a Web2Figma design JSON to the system clipboard in Figma's paste format. */
export async function copyDesignToClipboard(documentJson: string): Promise<ClipboardCopyResult> {
  if (!chrome.offscreen) throw new Error('This Chrome version cannot write to the clipboard in the background.');
  await ensureOffscreen();
  const response = await chrome.runtime.sendMessage({
    type: 'OFFSCREEN_COPY_FIGMA',
    document: documentJson,
  } satisfies ExtensionMessage) as { ok: boolean; result?: ClipboardCopyResult; error?: string } | undefined;
  if (!response?.ok || !response.result) throw new Error(response?.error ?? 'The clipboard page did not answer.');
  return response.result;
}
