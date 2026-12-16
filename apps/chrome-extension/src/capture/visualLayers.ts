import { parseDataUri } from '@web2figma/asset-manager';
import type { CaptureWarning, DesignNode, Web2FigmaDocument } from '@web2figma/shared-schema';
import type { VisualRequest, VisualSlice } from '../utils/messages.js';
import type { CaptureStateMachine } from './stateMachine.js';
import { encodeMotion } from '../popup/visualCapture.js';

// A toolbar popup disappears on focus loss. Fall back to the active tab at
// Chrome's lower screenshot rate when its live video listener is gone.
async function sampleActiveTab(request: VisualRequest, signal: AbortSignal) {
  const { width, height, cropTop = 0, cropHeight = height } = request;
  const motion = request.kind === 'motion';
  const scale = motion ? Math.min(1, Math.sqrt(520000 / (width * height))) : Math.min(1, 4096 / Math.max(width, cropHeight));
  const canvas = document.createElement('canvas');
  const w = canvas.width = Math.max(1, Math.round(width * scale));
  const h = canvas.height = Math.max(1, Math.round(cropHeight * scale));
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Canvas unavailable.');
  const frames: Uint8ClampedArray[] = [];
  const times: number[] = [];
  for (let i = 0; i < (motion ? 8 : 1); i++) {
    await new Promise(resolve => setTimeout(resolve, 550));
    signal.throwIfAborted();
    const result = await chrome.runtime.sendMessage({ type: 'CAPTURE_ACTIVE_FRAME' });
    if (!result?.frame) throw new Error(result?.error || 'Tab screenshot unavailable.');
    const data = parseDataUri(result.frame);
    if (!data) throw new Error('Invalid screenshot.');
    const bitmap = await createImageBitmap(new Blob([data.bytes.slice()], { type: 'image/png' }));
    try {
      const sx = bitmap.width / (request.viewportWidth ?? width);
      const sy = bitmap.height / (request.viewportHeight ?? height);
      ctx.drawImage(bitmap, 0, cropTop * sy, width * sx,
        cropHeight * sy, 0, 0, w, h);
    } finally {
      bitmap.close();
    }
    if (!motion) return { x: 0, y: 0, width, height: cropHeight, dataUri: canvas.toDataURL('image/jpeg', 0.96) };
    frames.push(ctx.getImageData(0, 0, w, h).data);
    times.push(performance.now());
  }
  const gif = await encodeMotion(frames, w, h, times, signal);
  return gif && { dataUri: gif.dataUri, x: gif.x * width / w, y: gif.y * height / h,
    width: gif.width * width / w, height: gif.height * height / h };
}

export async function requestVisual(kind: VisualRequest['kind'], cropTop?: number, cropHeight?: number,
  signal = new AbortController().signal) {
  const request = {
    type: 'CAPTURE_VISUAL', kind, width: document.documentElement?.clientWidth || window.innerWidth,
    height: document.documentElement?.clientHeight || window.innerHeight,
    viewportWidth: window.innerWidth, viewportHeight: window.innerHeight,
    cropTop, cropHeight,
  } satisfies VisualRequest;
  const response = await chrome.runtime.sendMessage(request).catch(() => undefined);
  if (kind === 'stop') return null;
  if (!response) return sampleActiveTab(request, signal);
  if (response.error) throw new Error(response.error);
  return response.slice as VisualSlice | null;
}

// Prefer an actual running effect over guessing from CSS class names. Only
// move the page on full-page captures, after a static first sample.
function offscreenMotionTarget() {
  const candidates = new Set<Element>();
  for (const animation of document.getAnimations?.() ?? []) {
    const target = (animation.effect as KeyframeEffect | null)?.target;
    if (target && animation.playState === 'running') candidates.add(target);
  }
  for (const video of document.querySelectorAll('video')) {
    if (!video.paused || video.autoplay) candidates.add(video);
  }
  for (const element of document.querySelectorAll<SVGElement>('svg animate, svg animateTransform, svg animateMotion')) {
    if (element.ownerSVGElement) candidates.add(element.ownerSVGElement);
  }
  for (const element of candidates) {
    const rect = element.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1 || rect.right <= 0 || rect.left >= window.innerWidth) continue;
    if (rect.bottom <= 0 || rect.top >= window.innerHeight) return element;
  }
  return null;
}

export async function recordMotion(machine: CaptureStateMachine, fullPage: boolean, warnings: CaptureWarning[]) {
  const { scrollX, scrollY } = window;
  let moved = false;
  machine.transition('PREPARING', 8, 'Recording visible motion for 4 seconds, then encoding GIF…');
  try {
    let motion = await requestVisual('motion', undefined, undefined, machine.signal);
    machine.throwIfCancelled();
    let x = scrollX, y = scrollY;
    if (!motion && fullPage && window.scrollX === x && window.scrollY === y) {
      const target = offscreenMotionTarget();
      if (target) {
        machine.transition('PREPARING', 9, 'Checking another animated section for 4 seconds...');
        moved = true;
        window.scrollTo({ top: y + target.getBoundingClientRect().top - window.innerHeight / 4, behavior: 'instant' });
        await new Promise(resolve => setTimeout(resolve, 250));
        machine.throwIfCancelled();
        x = window.scrollX;
        y = window.scrollY;
        motion = await requestVisual('motion', undefined, undefined, machine.signal);
      }
    }
    if (window.scrollX !== x || window.scrollY !== y) {
      throw new Error('Page moved while recording. Keep the viewport still and try again.');
    }
    if (!motion) throw new Error('No movement detected. Start capture with the animation visible and playing.');
    if (fullPage) {
      motion.x += x;
      motion.y += y;
    }
    return motion;
  } catch (err) {
    machine.throwIfCancelled();
    warnings.push({ code: 'VISUAL_MISMATCH', message: 'Motion skipped. ' + String(err) });
    return null;
  } finally {
    if (moved) window.scrollTo({ left: scrollX, top: scrollY, behavior: 'instant' });
  }
}

export async function captureReference(machine: CaptureStateMachine, fullPage: boolean,
  pageHeight: number, warnings: CaptureWarning[]) {
  const tiles: VisualSlice[] = [];
  const restore: Array<() => void> = [];
  const height = document.documentElement.clientHeight || window.innerHeight;
  if (!fullPage) pageHeight = Math.min(pageHeight, height);
  const width = window.innerWidth;
  const { scrollX, scrollY } = window;
  // Recheck after scrolling because widgets can mount or replace their iframe late.
  const changed = new Map<Element, Set<string>>();
  function override(el: HTMLElement | SVGElement, prop: string, value: string) {
    const props = changed.get(el) ?? new Set<string>();
    if (!props.has(prop)) {
      const old = el.style.getPropertyValue(prop);
      const priority = el.style.getPropertyPriority(prop);
      restore.push(() => el.style.setProperty(prop, old, priority));
      props.add(prop);
      changed.set(el, props);
    }
    if (el.style.getPropertyValue(prop) !== value || el.style.getPropertyPriority(prop) !== 'important')
      el.style.setProperty(prop, value, 'important');
  }
  function suppressOverlays(root: Document | ShadowRoot) {
    const targets: [HTMLElement | SVGElement, string][] = [];
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) suppressOverlays(el.shadowRoot);
      if (!(el instanceof HTMLElement || el instanceof SVGElement) || el === document.body || el === document.documentElement) continue;
      const pos = getComputedStyle(el).position;
      if (pos === 'fixed' || pos === 'sticky') targets.push([el, pos]);
    }
    for (const [el, pos] of targets) {
      override(el, 'transition', 'none');
      if (pos === 'fixed') override(el, 'opacity', '0');
      else {
        override(el, 'position', 'relative');
        override(el, 'inset', 'auto');
      }
    }
  }
  let encodedSize = 0;
  try {
    for (let y = 0; y < pageHeight;) {
      machine.throwIfCancelled();
      if (fullPage) window.scrollTo({ left: 0, top: y, behavior: 'instant' });
      machine.transition('TRAVERSING', 65, 'Saving browser reference · screen ' + (tiles.length + 1));
      // Allow the compositor to publish the new tab frame after scrolling.
      await new Promise((resolve) => setTimeout(resolve, 220));
      machine.throwIfCancelled();
      if (fullPage && tiles.length) {
        suppressOverlays(document);
        await new Promise(resolve => setTimeout(resolve, 120));
        machine.throwIfCancelled();
      }
      const cropTop = fullPage ? y - window.scrollY : 0;
      const cropHeight = Math.min(height - cropTop, pageHeight - y);
      if (cropHeight < 1 || cropTop < 0 || height !== (document.documentElement.clientHeight || window.innerHeight) || width !== window.innerWidth) {
        throw new Error('Page layout or scroll position changed.');
      }
      const tile = await requestVisual('tile', cropTop, cropHeight, machine.signal);
      if (!tile) throw new Error('Empty screen.');
      encodedSize += tile.dataUri.length;
      if (encodedSize > 20 * 1024 * 1024 || tiles.length >= 70) throw new Error('Reference size limit reached.');
      tiles.push({ ...tile, y });
      y += cropHeight;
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
