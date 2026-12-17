import { parseDataUri } from '@web2figma/asset-manager';
import type { CaptureWarning, DesignNode, Web2FigmaDocument } from '@web2figma/shared-schema';
import type { VisualRequest, VisualSlice } from '../utils/messages.js';
import type { CaptureStateMachine } from './stateMachine.js';
import { encodeMotion, MOTION_DURATION_MS } from '../popup/visualCapture.js';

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
  // Space screenshot requests from their start, including time spent decoding
  // the previous PNG. The first wait also accounts for the capture thumbnail.
  const interval = 550;
  let nextRequest = performance.now() + interval;
  while (true) {
    await new Promise(resolve => setTimeout(resolve, Math.max(0, nextRequest - performance.now())));
    signal.throwIfAborted();
    const now = performance.now();
    if (times.length && now - times[0]! >= MOTION_DURATION_MS) break;
    nextRequest = now + interval;
    const result = await chrome.runtime.sendMessage({ type: 'CAPTURE_ACTIVE_FRAME' });
    if (!result?.frame) throw new Error(result?.error || 'Tab screenshot unavailable.');
    const data = parseDataUri(result.frame);
    if (!data) throw new Error('Invalid screenshot.');
    const bitmap = await createImageBitmap(new Blob([data.bytes.slice()], { type: 'image/png' }));
    try {
      const sx = bitmap.width / (request.viewportWidth ?? width);
      const sy = bitmap.height / (request.viewportHeight ?? height);
      if (Math.abs(sx / sy - 1) > 0.05) {
        throw new Error('Tab screenshot size changed. Keep the window at its original size during capture.');
      }
      ctx.drawImage(bitmap, 0, cropTop * sy, width * sx,
        cropHeight * sy, 0, 0, w, h);
    } finally {
      bitmap.close();
    }
    if (!motion) return { x: 0, y: 0, width, height: cropHeight, dataUri: canvas.toDataURL('image/jpeg', 0.96) };
    frames.push(ctx.getImageData(0, 0, w, h).data);
    times.push(now);
    if (nextRequest - times[0]! >= MOTION_DURATION_MS) break;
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

// A finished CSS entrance can still have its original keyframes. Play a
// temporary copy so the site's timeline and animation events stay untouched.
function replayEntrances() {
  const copies: Animation[] = [];
  for (const animation of document.getAnimations?.() ?? []) {
    if (animation.playState !== 'finished' || !('animationName' in animation)) continue;
    const effect = animation.effect as KeyframeEffect | null;
    const target = effect?.target;
    if (!effect || !target || effect.pseudoElement || copies.length >= 32) continue;
    const rect = target.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 4 || rect.bottom <= 0 || rect.top >= window.innerHeight ||
        rect.right <= 0 || rect.left >= window.innerWidth) continue;
    try {
      const frames = effect.getKeyframes();
      const timing = effect.getTiming();
      if (timing.iterations !== 1 || timing.direction !== 'normal' ||
          !(Number(timing.duration) > 0 && Number(timing.duration) <= 2500) ||
          Number(frames[0]?.opacity) !== 0 || Number(frames.at(-1)?.opacity) !== 1) continue;
      const copy = new KeyframeEffect(effect);
      // Keep the first frame as the fully visible poster, including on slow screenshots.
      copy.updateTiming({ fill: 'none', delay: 700 + Math.min(700, Math.max(0, timing.delay ?? 0)) });
      const replay = new Animation(copy, document.timeline);
      replay.play();
      copies.push(replay);
    } catch { /* Uncloneable or detached target. */ }
  }
  return () => copies.forEach(animation => animation.cancel());
}

// Rank distinct screens by the area of their active effects, so multiple
// animations in the same row only consume one recording.
function offscreenMotionTargets() {
  const candidates = new Set<Element>();
  for (const animation of document.getAnimations?.() ?? []) {
    const target = (animation.effect as KeyframeEffect | null)?.target;
    if (target && animation.playState === 'running') candidates.add(target);
  }
  for (const video of document.querySelectorAll('video')) {
    if (!video.paused || video.autoplay || (video.loop && video.muted)) candidates.add(video);
  }
  for (const canvas of document.querySelectorAll('canvas')) candidates.add(canvas);
  for (const gif of document.querySelectorAll('img[src*=".gif" i]')) candidates.add(gif);
  for (const element of document.querySelectorAll<SVGElement>('svg animate, svg animateTransform, svg animateMotion')) {
    if (element.ownerSVGElement) candidates.add(element.ownerSVGElement);
  }
  const screens: { top: number; area: number }[] = [];
  const height = window.innerHeight;
  for (const element of candidates) {
    const rect = element.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1 || rect.right <= 0 || rect.left >= window.innerWidth) continue;
    if (rect.bottom > 0 && rect.top < height) continue;
    const top = Math.max(0, window.scrollY + rect.top - height / 4);
    const area = Math.min(rect.width, window.innerWidth) * Math.min(rect.height, height);
    const screen = screens.find(s => Math.abs(s.top - top) < height / 2);
    if (screen) screen.area += area;
    else screens.push({ top, area });
  }
  return screens.sort((a, b) => b.area - a.area).slice(0, 2);
}

export async function recordMotion(machine: CaptureStateMachine, fullPage: boolean, warnings: CaptureWarning[]) {
  const { scrollX, scrollY } = window;
  const clips: VisualSlice[] = [];
  let moved = false;
  let size = 0;
  const screens = fullPage ? offscreenMotionTargets() : [];
  try {
    for (let i = 0; i <= screens.length; i++) {
      machine.throwIfCancelled();
      machine.transition('PREPARING', i ? 9 : 8, 'Recording motion ' + (i + 1) + ' of ' + (screens.length + 1) + ' (4s GIF)...');
      if (i) {
        moved = true;
        window.scrollTo({ top: screens[i - 1]!.top, behavior: 'instant' });
        await new Promise(resolve => setTimeout(resolve, 250));
        machine.throwIfCancelled();
      }
      const { scrollX: x, scrollY: y } = window;
      if (i && y === scrollY) continue;
      const reset = replayEntrances();
      try {
        const motion = await requestVisual('motion', undefined, undefined, machine.signal);
        machine.throwIfCancelled();
        if (window.scrollX !== x || window.scrollY !== y) {
          throw new Error('Page moved while recording. Keep the viewport still and try again.');
        }
        if (!motion) continue;
        if (fullPage) {
          motion.x += x;
          motion.y += y;
        }
        if (clips.some(c => c.y < motion.y + motion.height && motion.y < c.y + c.height &&
            c.x < motion.x + motion.width && motion.x < c.x + c.width)) continue;
        size += motion.dataUri.length;
        if (size > 20 * 1024 * 1024) throw new Error('Motion size limit reached.');
        clips.push(motion);
      } finally {
        reset();
      }
    }
    if (!clips.length) throw new Error('No movement detected. Start capture with the animation visible and playing.');
  } catch (err) {
    machine.throwIfCancelled();
    warnings.push({ code: 'VISUAL_MISMATCH', message: 'Motion skipped. ' + String(err) });
  } finally {
    if (moved) window.scrollTo({ left: scrollX, top: scrollY, behavior: 'instant' });
  }
  return clips;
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

export function attachVisualLayers(doc: Web2FigmaDocument, tiles: VisualSlice[], clips: VisualSlice[]) {
  if (!tiles.length && !clips.length) return;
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
  clips.forEach((clip, i) => root.children.push(image(clip, i ? 'browser-motion-' + (i + 1) : 'browser-motion',
    'Motion ' + (i + 1) + ' · GIF · play in Present')));
}
