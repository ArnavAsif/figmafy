import type { CaptureOptions } from '@web2figma/shared-schema';
import type { ActiveTabInfo } from '../utils/messages.js';

export interface CaptureLaunch {
  tabInfo: ActiveTabInfo;
  options: CaptureOptions;
}

export function workArea() {
  const display = screen as Screen & { availLeft?: number; availTop?: number };
  return { left: display.availLeft ?? 0, top: display.availTop ?? 0,
    width: display.availWidth, height: display.availHeight,
    frameWidth: Math.max(0, window.outerWidth - window.innerWidth) };
}

// Toolbar popups are destroyed when a second window takes focus. Hand the
// exact selection (including one-shot settings) to a normal extension window.
export async function openCaptureWindow(launch: CaptureLaunch) {
  const area = workArea();
  const width = Math.min(448, area.width);
  const key = 'capture-' + crypto.randomUUID();
  await chrome.storage.session.set({ [key]: launch });
  try {
    await chrome.windows.create({
      type: 'popup', focused: true, url: chrome.runtime.getURL('popup.html#' + key),
      width, height: Math.min(736, area.height),
      left: area.left + area.width - width, top: area.top,
    });
  } catch (error) {
    await chrome.storage.session.remove(key);
    throw error;
  }
}

export async function takeCaptureLaunch(): Promise<CaptureLaunch | undefined> {
  const key = location.hash.slice(1);
  if (!key.startsWith('capture-')) return;
  const data = await chrome.storage.session.get(key);
  await chrome.storage.session.remove(key);
  history.replaceState(null, '', 'popup.html');
  return data[key];
}
