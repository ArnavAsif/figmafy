/**
 * Keeps a tab rendering while the user works elsewhere. Chrome stops animation
 * frames and observers in a background tab or a covered window, so lazy
 * sections stay empty and the capture stalls. The debugger's focus emulation
 * tells Chrome the page is being watched, and its device metrics give the page
 * an exact viewport width whatever the size of the window or the screen.
 */

interface Hold {
  onLost?: () => void;
}

export interface PageMetrics {
  width: number;
  height: number;
}

const holds = new Map<number, Hold>();
let listening = false;

function listen(): void {
  if (listening) return;
  listening = true;
  chrome.debugger.onDetach.addListener((source) => {
    if (source.tabId === undefined) return;
    const hold = holds.get(source.tabId);
    holds.delete(source.tabId);
    hold?.onLost?.();
  });
  chrome.debugger.onEvent.addListener((source, method, params) => {
    if (method !== 'Page.screencastFrame') return;
    const { sessionId } = params as { sessionId: number };
    chrome.debugger.sendCommand(source, 'Page.screencastFrameAck', { sessionId }).catch(() => {});
  });
}

export function isPageHeld(tabId: number | undefined): boolean {
  return tabId !== undefined && holds.has(tabId);
}

/**
 * Returns false when Chrome does not allow the debugger here (company policy,
 * a restricted page); the caller then falls back to a visible window.
 * `onLost` runs when the user ends it from Chrome's debugging bar.
 */
export async function holdPage(tabId: number, metrics?: PageMetrics, onLost?: () => void): Promise<boolean> {
  if (typeof chrome === 'undefined' || !chrome.debugger) return false;
  const target = { tabId };
  const send = (method: string, params: object) => chrome.debugger.sendCommand(target, method, params as Record<string, unknown>);
  const hold = holds.get(tabId);
  try {
    listen();
    if (!hold) {
      await chrome.debugger.attach(target, '1.3');
      holds.set(tabId, { onLost });
      await send('Emulation.setFocusEmulationEnabled', { enabled: true });
      // A tiny screencast keeps frames coming at full rate in a covered window.
      await send('Page.startScreencast', { format: 'jpeg', quality: 1, maxWidth: 64, maxHeight: 64 }).catch(() => {});
    } else if (onLost) hold.onLost = onLost;
    if (metrics) {
      await send('Emulation.setDeviceMetricsOverride', { ...metrics, deviceScaleFactor: 0, mobile: false });
      // A classic scrollbar would leave a blank strip on the right of the frame.
      await send('Emulation.setScrollbarsHidden', { hidden: true }).catch(() => {});
    }
    return true;
  } catch {
    if (!hold) await releasePage(tabId);
    return false;
  }
}

export async function releasePage(tabId: number | undefined): Promise<void> {
  if (tabId === undefined || !holds.delete(tabId)) return;
  await chrome.debugger.detach({ tabId }).catch(() => {});
}

/** The page's own pixels. Works for a held tab that is not the active one. */
export async function screenshotPage(tabId: number, format: 'png' | 'jpeg'): Promise<string> {
  const shot = await chrome.debugger.sendCommand({ tabId }, 'Page.captureScreenshot',
    { format, ...(format === 'jpeg' && { quality: 65 }) }) as { data: string };
  return `data:image/${format};base64,${shot.data}`;
}
