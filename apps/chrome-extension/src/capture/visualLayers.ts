import type { CaptureWarning, DesignNode, Web2FigmaDocument } from '@web2figma/shared-schema';
import type { VisualRequest, VisualSlice } from '../utils/messages.js';
import type { CaptureStateMachine } from './stateMachine.js';

export async function requestVisual(kind: VisualRequest['kind'], cropTop?: number, cropHeight?: number) {
  const response = await chrome.runtime.sendMessage({
    type: 'CAPTURE_VISUAL', kind, width: window.innerWidth, height: window.innerHeight,
    cropTop, cropHeight,
  } satisfies VisualRequest);
  if (!response || response.error) throw new Error(response?.error ?? 'Keep the popup open during capture.');
  return response.slice as VisualSlice | null;
}

export async function recordMotion(machine: CaptureStateMachine, fullPage: boolean, warnings: CaptureWarning[]) {
  const { scrollX, scrollY } = window;
  machine.transition('PREPARING', 8, 'Recording visible motion for 4 seconds, then encoding GIF…');
  try {
    const motion = await requestVisual('motion');
    if (!motion) throw new Error('No visible motion detected during the 4-second sample.');
    if (window.scrollX !== scrollX || window.scrollY !== scrollY) {
      throw new Error('Page moved while recording. Keep the viewport still and try again.');
    }
    if (fullPage) {
      motion.x += scrollX;
      motion.y += scrollY;
    }
    return motion;
  } catch (err) {
    warnings.push({ code: 'VISUAL_MISMATCH', message: 'Motion skipped. ' + String(err) });
    return null;
  }
}

export async function captureReference(machine: CaptureStateMachine, fullPage: boolean,
  pageHeight: number, warnings: CaptureWarning[]) {
  const tiles: VisualSlice[] = [];
  const restore: Array<() => void> = [];
  const height = window.innerHeight;
  const width = window.innerWidth;
  const { scrollX, scrollY } = window;
  let encodedSize = 0;
  try {
    for (let y = 0; y < pageHeight;) {
      machine.throwIfCancelled();
      if (fullPage) window.scrollTo({ left: 0, top: y, behavior: 'instant' });
      machine.transition('TRAVERSING', 65, 'Saving browser reference · screen ' + (tiles.length + 1));
      // Allow the compositor to publish the new tab frame after scrolling.
      await new Promise((resolve) => setTimeout(resolve, 220));
      machine.throwIfCancelled();
      const cropTop = fullPage ? y - window.scrollY : 0;
      const cropHeight = Math.min(height - cropTop, pageHeight - y);
      if (cropHeight < 1 || cropTop < 0 || height !== window.innerHeight || width !== window.innerWidth) {
        throw new Error('Page layout or scroll position changed.');
      }
      const tile = await requestVisual('tile', cropTop, cropHeight);
      if (!tile) throw new Error('Empty screen.');
      encodedSize += tile.dataUri.length;
      if (encodedSize > 20 * 1024 * 1024 || tiles.length >= 70) throw new Error('Reference size limit reached.');
      tiles.push({ ...tile, y });
      y += cropHeight;
      if (tiles.length === 1 && y < pageHeight) {
        // Leave fixed UI on the first screen only. Keep sticky UI in document flow.
        for (const el of document.querySelectorAll<HTMLElement>('body *')) {
          const position = getComputedStyle(el).position;
          if (position !== 'fixed' && position !== 'sticky') continue;
          const prop = position === 'fixed' ? 'opacity' : 'position';
          const old = el.style.getPropertyValue(prop);
          const priority = el.style.getPropertyPriority(prop);
          restore.push(() => el.style.setProperty(prop, old, priority));
          el.style.setProperty(prop, position === 'fixed' ? '0' : 'relative', 'important');
        }
      }
    }
  } catch (err) {
    machine.throwIfCancelled();
    warnings.push({ code: 'VISUAL_MISMATCH', message: 'Browser reference incomplete. ' + String(err) });
  } finally {
    for (const reset of restore) reset();
    if (fullPage) window.scrollTo({ left: scrollX, top: scrollY, behavior: 'instant' });
  }
  return tiles;
}

export function attachVisualLayers(doc: Web2FigmaDocument, tiles: VisualSlice[], motion: VisualSlice | null) {
  if (!tiles.length && !motion) return;
  const root = doc.root;
  const base: DesignNode = {
    id: 'browser-reference', name: 'Browser reference · hide to edit', type: 'FRAME',
    x: 0, y: 0, width: root.width, height: root.height, children: [],
    clipping: true, opacity: 1, layoutMode: 'NONE', layoutPositioning: 'ABSOLUTE',
    primaryAxisSizingMode: 'FIXED', counterAxisSizingMode: 'FIXED',
    padding: { top: 0, bottom: 0, left: 0, right: 0 }, itemSpacing: 0,
    cornerRadius: { topLeft: 0, topRight: 0, bottomLeft: 0, bottomRight: 0 },
    effects: [], fills: [], strokes: [], constraints: { horizontal: 'MIN', vertical: 'MIN' },
  };
  function image(slice: VisualSlice, id: string, name: string): DesignNode {
    const { dataUri, x, y, width, height } = slice;
    doc.assets[id] = { id, width, height, kind: 'image', status: 'embedded', dataUri,
      mimeType: dataUri.startsWith('data:image/gif') ? 'image/gif' : 'image/jpeg' };
    doc.stats.totalNodes++;
    doc.stats.imageNodes++;
    doc.stats.embeddedAssets++;
    return { ...base, id, name, type: 'IMAGE', x, y, width, height,
      reconstructionStrategy: 'RASTER_FALLBACK', imageAssetId: id,
      fills: [{ type: 'IMAGE', scaleMode: 'FILL', imageAssetId: id }] };
  }
  if (tiles.length) {
    const children = tiles.map((tile, i) => image(tile, 'browser-tile-' + i, 'Screen ' + (i + 1)));
    root.children.push({ ...base, children });
    doc.stats.totalNodes++;
    doc.stats.frameNodes++;
  }
  if (motion) root.children.push(image(motion, 'browser-motion', 'Motion · GIF · play in Present'));
}
