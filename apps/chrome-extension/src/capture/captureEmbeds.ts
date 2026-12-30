import { withoutStatus } from '../content/statusPill.js';
import { pageElement } from '../utils/deepQuery.js';
import { ensureVisible } from './fullPageCapture.js';
import { parseDataUri, type AssetRegistry } from '@web2figma/asset-manager';
import type { RawElementNode } from '@web2figma/shared-schema';
import type { CaptureStateMachine } from './stateMachine.js';

type Surface = HTMLIFrameElement | HTMLCanvasElement | HTMLVideoElement | SVGSVGElement;

/**
 * The part of a surface in the window, when nobody can scroll to the rest: a
 * backdrop that runs past the side of the page (Stripe's wave) or past its
 * top or end. Null while scrolling would show more of it.
 */
export function shownPart(rect: DOMRect): DOMRect | null {
  const page = document.documentElement;
  if (rect.top < 0 && window.scrollY > 1) return null;
  if (rect.bottom > window.innerHeight && window.scrollY + window.innerHeight < page.scrollHeight - 2) return null;
  const left = Math.max(0, rect.left), top = Math.max(0, rect.top);
  const width = Math.min(window.innerWidth, rect.right) - left, height = Math.min(window.innerHeight, rect.bottom) - top;
  return width >= 1 && height >= 1 ? new DOMRect(left, top, width, height) : null;
}

function exposed(frame: Surface, box: DOMRect) {
  const rect = frame.isConnected ? shownPart(box) : null;
  if (!rect) return false;
  const shown = pageElement(frame);
  // Background videos often disable hit testing. Override only during this
  // synchronous check so the player never receives user input as a side effect.
  const old = frame.style.pointerEvents;
  const priority = frame.style.getPropertyPriority('pointer-events');
  try {
    frame.style.setProperty('pointer-events', 'auto', 'important');
    for (const x of [0.1, 0.5, 0.9]) {
      for (const y of [0.1, 0.5, 0.9]) {
        const hit = document.elementFromPoint(rect.left + rect.width * x, rect.top + rect.height * y);
        if (hit !== shown && !(frame instanceof SVGSVGElement && hit && frame.contains(hit))) return false;
      }
    }
    return true;
  } finally {
    frame.style.setProperty('pointer-events', old, priority);
  }
}

/**
 * Hides, for one screenshot, what paints over a surface: the headline and
 * buttons above a WebGL backdrop. They are captured as their own editable
 * layers, so they must not also be baked into the surface's picture.
 */
function uncover(surface: Surface): () => void {
  const rect = shownPart(surface.getBoundingClientRect());
  if (!rect) return () => {};
  const shown = pageElement(surface);
  const covering = new Set<Element>();
  // Text often ignores the pointer. Make it count for this synchronous check.
  const hittable = document.createElement('style');
  hittable.textContent = '* { pointer-events: auto !important; }';
  document.documentElement.append(hittable);
  try {
    // Close enough together that no line of text slips through.
    const columns = Math.min(48, Math.ceil(rect.width / 24)), rows = Math.min(64, Math.ceil(rect.height / 12));
    for (let column = 0; column < columns; column++) {
      for (let row = 0; row < rows; row++) {
        const stack = document.elementsFromPoint(rect.left + rect.width * (column + 0.5) / columns, rect.top + rect.height * (row + 0.5) / rows);
        // Outside the surface's own clip nothing tells what lies above it.
        if (!stack.includes(shown)) continue;
        for (const hit of stack) {
          if (hit === shown || shown.contains(hit)) break;
          if (!hit.contains(shown)) covering.add(hit);
        }
      }
    }
  } finally {
    hittable.remove();
  }
  const hidden = new Set<HTMLElement | SVGElement>();
  for (const el of covering) {
    if (!(el instanceof HTMLElement || el instanceof SVGElement)) continue;
    hidden.add(el);
    // A descendant may set visibility back to visible.
    for (const child of el.querySelectorAll('*')) {
      if (child instanceof HTMLElement || child instanceof SVGElement) hidden.add(child);
    }
  }
  const restore: Array<() => void> = [];
  for (const el of hidden) {
    const old = el.style.getPropertyValue('visibility');
    const priority = el.style.getPropertyPriority('visibility');
    restore.push(() => el.style.setProperty('visibility', old, priority));
    el.style.setProperty('visibility', 'hidden', 'important');
  }
  return () => restore.forEach(reset => reset());
}

const nextFrame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

// Read one compositor frame for a row of surfaces. Never save the surrounding
// page or pixels from another tab, a moving element or an overlapping widget.
// With `uncoverSurfaces`, content painted over the surfaces is hidden for
// that one frame (a backdrop canvas under a headline).
export async function captureVisibleSurfaces<T extends Surface>(elements: T[],
  save: (element: T, canvas: HTMLCanvasElement) => void, uncoverSurfaces = false) {
  if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) return;
  if (!uncoverSurfaces) return captureFrame(elements, save);
  const restores = elements.map(uncover);
  try {
    await nextFrame();
    await nextFrame();
    return await captureFrame(elements, save);
  } finally {
    // Two surfaces can share what covers them. The last one saw it already
    // hidden, so only the reverse order brings the original back.
    restores.reverse().forEach(restore => restore());
  }
}

async function captureFrame<T extends Surface>(elements: T[],
  save: (element: T, canvas: HTMLCanvasElement) => void) {
  const visible = elements.map(element => ({ element, rect: element.getBoundingClientRect() }))
    .filter(({ element, rect }) => rect.width > 0 && rect.height > 0 && exposed(element, rect));
  if (!visible.length) return;
  const { innerWidth, innerHeight } = window;
  const result = await withoutStatus(() => chrome.runtime.sendMessage({ type: 'CAPTURE_ACTIVE_FRAME' }));
  if (!result?.frame || innerWidth !== window.innerWidth || innerHeight !== window.innerHeight) return;
  const data = parseDataUri(result.frame);
  if (!data) return;
  const bitmap = await createImageBitmap(new Blob([data.bytes.slice()], { type: 'image/png' }));
  try {
    const sx = bitmap.width / innerWidth;
    const sy = bitmap.height / innerHeight;
    if (Math.abs(sx / sy - 1) > 0.05) return;
    for (const { element, rect } of visible) {
      const now = element.getBoundingClientRect();
      if (!exposed(element, now) || Math.abs(now.left - rect.left) > 1 ||
          Math.abs(now.top - rect.top) > 1 || now.width !== rect.width || now.height !== rect.height) continue;
      const canvas = document.createElement('canvas');
      const scale = Math.min(1, 4096 / Math.max(rect.width * sx, rect.height * sy));
      canvas.width = Math.max(1, Math.round(rect.width * sx * scale));
      canvas.height = Math.max(1, Math.round(rect.height * sy * scale));
      const ctx = canvas.getContext('2d');
      if (!ctx) continue;
      const part = shownPart(rect);
      if (!part) continue;
      ctx.drawImage(bitmap, part.left * sx, part.top * sy, part.width * sx, part.height * sy,
        (part.left - rect.left) * sx * scale, (part.top - rect.top) * sy * scale,
        part.width * sx * scale, part.height * sy * scale);
      save(element, canvas);
    }
  } finally {
    bitmap.close();
  }
}

const MAX_EMBEDS = 20;

// Keep the surrounding design editable. For a cross-origin player or widget,
// use only its visible pixels from the background's active-tab-checked capture.
export async function captureEmbeds(embeds: Map<HTMLIFrameElement | SVGSVGElement, RawElementNode>,
  registry: AssetRegistry, machine: CaptureStateMachine) {
  if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) return 0;
  const { scrollX, scrollY } = window;
  let captured = 0;
  // A covered window gives no pixels to read.
  if (document.visibilityState === 'hidden') await ensureVisible(machine.signal).catch(() => false);
  try {
    let left = MAX_EMBEDS;
    for (const [frame, node] of embeds) {
      machine.throwIfCancelled();
      const { width, height } = node.geometry;
      const place = frame.getBoundingClientRect();
      if (place.right <= 0 || place.left >= window.innerWidth) continue;
      if (height > window.innerHeight || width > window.innerWidth * 1.02) continue;
      if (left-- <= 0) break;
      const restore: Array<() => void> = [];
      try {
        const initial = frame.getBoundingClientRect();
        if (initial.bottom > window.innerHeight || initial.top < 0) {
          window.scrollTo({ top: window.scrollY + initial.top - (window.innerHeight - height) / 2, behavior: 'instant' });
        }
        // Pinned controls already have their own layers. Keep them out of the crop.
        const target = frame.getBoundingClientRect();
        const pinned = Array.from(document.querySelectorAll<HTMLElement>('body *')).filter(el => {
          if (!(el instanceof HTMLElement) || el.contains(pageElement(frame))) return false;
          const position = getComputedStyle(el).position;
          if (position !== 'fixed' && position !== 'sticky') return false;
          const box = el.getBoundingClientRect();
          return box.left < target.right && box.right > target.left && box.top < target.bottom && box.bottom > target.top;
        });
        // A descendant may explicitly reset visibility (e.g. a consent dialog).
        const covered = new Set<HTMLElement | SVGElement>(pinned);
        for (const el of pinned) {
          for (const child of el.querySelectorAll('*')) {
            if (child instanceof HTMLElement || child instanceof SVGElement) covered.add(child);
          }
        }
        for (const el of covered) {
          const old = el.style.visibility;
          const priority = el.style.getPropertyPriority('visibility');
          restore.push(() => el.style.setProperty('visibility', old, priority));
          el.style.setProperty('visibility', 'hidden', 'important');
        }
        await new Promise(resolve => setTimeout(resolve, 550));
        machine.throwIfCancelled();
        const rect = frame.getBoundingClientRect();
        if (Math.abs(rect.width - width) > 1 || Math.abs(rect.height - height) > 1) continue;
        await captureVisibleSurfaces([frame], (_, canvas) => {
          const asset = registry.registerImageUrl(canvas.toDataURL('image/png'), 'image',
            { width: canvas.width, height: canvas.height });
          if (asset.status !== 'embedded') return;
          node.media = { kind: 'canvas', assetId: asset.id,
            alt: (frame instanceof HTMLIFrameElement ? frame.title : frame.getAttribute('aria-label')) || 'Embedded content' };
          captured++;
        }, true);
      } catch {
        machine.throwIfCancelled();
        // Leave this frame counted as unsupported when tab capture is unavailable.
      } finally {
        for (const reset of restore) reset();
      }
    }
  } finally {
    window.scrollTo({ left: scrollX, top: scrollY, behavior: 'instant' });
  }
  return captured;
}
