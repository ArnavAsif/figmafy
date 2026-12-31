import type { Web2FigmaDocument } from '@web2figma/shared-schema';
import { figmaClipboard } from '../export/figma.js';
import { startVisualCapture } from '../popup/visualCapture.js';
import type { ExtensionMessage } from '../utils/messages.js';

// MV3 service workers have no clipboard or image decoder. This offscreen page
// builds the same Figma paste data as the popup's Copy to Figma button and
// copies it with execCommand, which Chrome allows here without a click.

function copyHtml(html: string): boolean {
  let copied = false;
  const onCopy = (event: ClipboardEvent) => {
    event.clipboardData?.setData('text/html', html);
    event.clipboardData?.setData('text/plain', 'Figmafy design. Paste it onto a Figma Design canvas.');
    event.preventDefault();
    copied = true;
  };
  document.addEventListener('copy', onCopy);
  try {
    return document.execCommand('copy') && copied;
  } finally {
    document.removeEventListener('copy', onCopy);
  }
}

let recording: AbortController | undefined;

chrome.runtime.onMessage.addListener((msg: ExtensionMessage, sender, sendResponse) => {
  if (msg?.type === 'OFFSCREEN_RECORD' && sender.id === chrome.runtime.id && !sender.tab) {
    recording?.abort();
    recording = undefined;
    if (!msg.streamId || msg.tabId === undefined || !msg.width || !msg.height) {
      sendResponse({ ok: !msg.streamId });
      return false;
    }
    recording = new AbortController();
    startVisualCapture(msg.tabId, msg.streamId, { width: msg.width, height: msg.height }, recording.signal)
      .then(() => sendResponse({ ok: true }), error => sendResponse({ ok: false, error: String(error) }));
    return true;
  }
  if (msg?.type !== 'OFFSCREEN_COPY_FIGMA' || sender.id !== chrome.runtime.id) return false;
  (async () => {
    const doc = JSON.parse(msg.document) as Web2FigmaDocument;
    const { html, missing, rasterized, text } = await figmaClipboard(doc);
    if (!copyHtml(html)) throw new Error('Chrome did not allow the clipboard write.');
    return { missing, rasterized, bytes: html.length, text };
  })()
    .then(result => sendResponse({ ok: true, result }))
    .catch(error => sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }));
  return true;
});
