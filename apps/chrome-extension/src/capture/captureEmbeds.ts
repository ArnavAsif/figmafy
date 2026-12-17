import { parseDataUri, type AssetRegistry } from '@web2figma/asset-manager';
import type { RawElementNode } from '@web2figma/shared-schema';
import type { CaptureStateMachine } from './stateMachine.js';

function exposed(frame: HTMLIFrameElement, rect: DOMRect) {
  if (!frame.isConnected || rect.top < 0 || rect.bottom > window.innerHeight ||
      rect.left < -rect.width * 0.02 || rect.right > window.innerWidth + rect.width * 0.02) return false;
  // Background videos often disable hit testing. Override only during this
  // synchronous check so the player never receives user input as a side effect.
  const old = frame.style.pointerEvents;
  const priority = frame.style.getPropertyPriority('pointer-events');
  try {
    frame.style.setProperty('pointer-events', 'auto', 'important');
    for (const x of [0.1, 0.5, 0.9]) {
      for (const y of [0.1, 0.5, 0.9]) {
        if (document.elementFromPoint(rect.left + rect.width * x, rect.top + rect.height * y) !== frame) return false;
      }
    }
    return true;
  } finally {
    frame.style.setProperty('pointer-events', old, priority);
  }
}

// Keep the surrounding design editable. For a cross-origin player or widget,
// use only its visible pixels from the background's active-tab-checked capture.
export async function captureEmbeds(embeds: Map<HTMLIFrameElement, RawElementNode>,
  registry: AssetRegistry, machine: CaptureStateMachine) {
  if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) return 0;
  const { scrollX, scrollY } = window;
  let captured = 0;
  try {
    for (const [frame, node] of [...embeds].slice(0, 6)) {
      machine.throwIfCancelled();
      const { width, height } = node.geometry;
      if (height > window.innerHeight || width > window.innerWidth * 1.02) continue;
      const restore: Array<() => void> = [];
      try {
        const initial = frame.getBoundingClientRect();
        if (initial.bottom > window.innerHeight || initial.top < 0) {
          window.scrollTo({ top: window.scrollY + initial.top - (window.innerHeight - height) / 2, behavior: 'instant' });
        }
        // Pinned controls already have their own layers. Keep them out of the crop.
        const target = frame.getBoundingClientRect();
        const pinned = Array.from(document.querySelectorAll<HTMLElement>('body *')).filter(el => {
          if (!(el instanceof HTMLElement) || el.contains(frame)) return false;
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
        if (Math.abs(rect.width - width) > 1 || Math.abs(rect.height - height) > 1 || !exposed(frame, rect)) continue;
        const result = await chrome.runtime.sendMessage({ type: 'CAPTURE_ACTIVE_FRAME' });
        const now = frame.getBoundingClientRect();
        if (!result?.frame || !exposed(frame, now) || Math.abs(now.left - rect.left) > 1 ||
            Math.abs(now.top - rect.top) > 1 || now.width !== rect.width || now.height !== rect.height) continue;
        const data = parseDataUri(result.frame);
        if (!data) continue;
        const bitmap = await createImageBitmap(new Blob([data.bytes.slice()], { type: 'image/png' }));
        try {
          const sx = bitmap.width / window.innerWidth;
          const sy = bitmap.height / window.innerHeight;
          const canvas = document.createElement('canvas');
          canvas.width = Math.min(4096, Math.round(rect.width * sx));
          canvas.height = Math.min(4096, Math.round(rect.height * sy));
          const ctx = canvas.getContext('2d');
          if (!ctx) continue;
          ctx.drawImage(bitmap, rect.left * sx, rect.top * sy, rect.width * sx, rect.height * sy,
            0, 0, canvas.width, canvas.height);
          const asset = registry.registerImageUrl(canvas.toDataURL('image/png'), 'image',
            { width: canvas.width, height: canvas.height });
          if (asset.status !== 'embedded') continue;
          node.media = { kind: 'canvas', assetId: asset.id, alt: frame.title || 'Embedded content' };
          captured++;
        } finally {
          bitmap.close();
        }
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
