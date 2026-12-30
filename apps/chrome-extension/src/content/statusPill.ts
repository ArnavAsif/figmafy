import { EXTENSION_IGNORE_ATTR } from '../capture/visibility.js';
import type { CaptureStatusNote } from '../utils/messages.js';

/**
 * Capture progress in the corner of the website. Chrome closes the toolbar
 * popup on the first click elsewhere, which left no sign of a running capture.
 * Clicks pass through it and the capture engine ignores it.
 */
let host: HTMLElement | undefined;
let bar: HTMLElement | undefined;
let label: HTMLElement | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;

function build(): void {
  host = document.createElement('div');
  host.setAttribute(EXTENSION_IGNORE_ATTR, 'true');
  host.style.cssText = 'all:initial!important;position:fixed!important;right:16px!important;bottom:16px!important;' +
    'z-index:2147483647!important;pointer-events:none!important;';
  const root = host.attachShadow({ mode: 'closed' });
  const style = document.createElement('style');
  style.textContent = `
    .pill { width: 270px; box-sizing: border-box; padding: 11px 14px; border-radius: 12px; background: #241a27; color: #fff;
      font: 500 13px/1.4 system-ui, sans-serif; box-shadow: 0 6px 24px rgba(0,0,0,.35); }
    .track { height: 4px; margin-top: 8px; border-radius: 2px; background: rgba(255,255,255,.2); overflow: hidden; }
    .bar { height: 100%; background: #c987d3; }
    .done .track { display: none; }
  `;
  const pill = document.createElement('div');
  pill.className = 'pill';
  pill.setAttribute('role', 'status');
  label = document.createElement('div');
  const track = document.createElement('div');
  track.className = 'track';
  bar = document.createElement('div');
  bar.className = 'bar';
  track.append(bar);
  pill.append(label, track);
  root.append(style, pill);
}

export function showStatus(note: CaptureStatusNote | undefined): void {
  clearTimeout(timer);
  if (!note) {
    host?.remove();
    return;
  }
  if (!host) build();
  if (!host!.isConnected) document.documentElement.append(host!);
  const done = note.state !== 'running';
  label!.textContent = done ? note.message : `Figmafy ${note.percent}% · ${note.message}`;
  label!.parentElement!.className = done ? 'pill done' : 'pill';
  bar!.style.width = `${note.percent}%`;
  if (done) timer = setTimeout(() => host?.remove(), 12_000);
}

/** Keeps the pill out of a screenshot of the page it is shown on. */
export async function withoutStatus<T>(shoot: () => Promise<T>): Promise<T> {
  if (!host?.isConnected) return shoot();
  host.style.setProperty('visibility', 'hidden', 'important');
  try {
    await new Promise<void>(resolve => {
      const fallback = setTimeout(resolve, 200);
      requestAnimationFrame(() => requestAnimationFrame(() => {
        clearTimeout(fallback);
        resolve();
      }));
    });
    return await shoot();
  } finally {
    host.style.removeProperty('visibility');
  }
}
