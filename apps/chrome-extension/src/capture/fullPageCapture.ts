import { deepQuery } from '../utils/deepQuery.js';
import type { CaptureOptions, CaptureWarning, RawElementNode } from '@web2figma/shared-schema';
import type { CaptureStateMachine } from './stateMachine.js';
import { EXTENSION_IGNORE_ATTR } from './visibility.js';
import { captureVisibleSurfaces } from './captureEmbeds.js';
import { prepareVideoFrames, setVideoFrame, showsFrames, videoFrame } from './videoFrames.js';
import { entersFromBelow, peakOpacity, snapshotPinnedState, takesTurns, type PinnedSnapshot } from './captureState.js';
import { recordScrollVars, type ScrollVarPose } from './scrollVars.js';
import { recordScrollColors, type ScrollColors } from './scrollColors.js';


export interface SavedPageState {
  scrollX: number;
  scrollY: number;
  scrollBehavior: string;
}

export interface FullPagePrepResult {
  width: number;
  height: number;
  revealedElements: Set<HTMLElement>;
  visibleTransforms: Map<HTMLElement, string>;
  scrollTransforms: Map<HTMLElement, ScrollTransform>;
  scrollVars: Map<HTMLElement, ScrollVarPose>;
  scrollColors: ScrollColors;
  pinned?: PinnedSnapshot;
  canvasFrames: Map<HTMLCanvasElement, HTMLCanvasElement>;
  restoreLazyImages: () => void;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('CAPTURE_CANCELLED'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('CAPTURE_CANCELLED'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Bars fixed to the bottom of the window (tab bars, ads, chat buttons) lie at
 * the end of a full page, not across the content one window height down.
 */
export function moveBottomBars(root: RawElementNode, windowHeight: number, pageHeight: number): void {
  const down = pageHeight - windowHeight;
  if (down <= 0) return;
  const shift = (node: RawElementNode) => {
    node.geometry.y = Number((node.geometry.y + down).toFixed(2));
    node.children.forEach(shift);
  };
  const visit = (node: RawElementNode) => {
    const { top, bottom, height } = node.geometry;
    if (node.geometry.position === 'fixed') {
      if (height > 0 && top > windowHeight / 2 && top < windowHeight && windowHeight - bottom < top) shift(node);
      return;
    }
    node.children.forEach(visit);
  };
  visit(root);
}

const UNLOCKED = 'data-figmafy-unlocked';

/**
 * A popup that opens on its own often freezes the page behind it by pinning
 * the body (`position: fixed; top: -1500px`). Nothing scrolls then, and the
 * sections below never load or appear. Lets go of it until the capture ends.
 */
export function unlockScroll(): boolean {
  const { documentElement: page, body } = document;
  if (!body || page.hasAttribute(UNLOCKED) || getComputedStyle(body).position !== 'fixed') return false;
  page.setAttribute(UNLOCKED, '');
  return true;
}

function scrollInstant(x: number, y: number): void {
  try {
    window.scrollTo({ left: x, top: y, behavior: 'instant' as ScrollBehavior });
  } catch {
    window.scrollTo(x, y);
  }
  if (y > 0 && window.scrollY < 1 && unlockScroll()) window.scrollTo(x, y);
  try {
    window.dispatchEvent(new Event('scroll'));
  } catch {
    // Ignore in restricted environments
  }
}

/**
 * Waits after a scroll step until the visible part of the page stops
 * changing: content that observers mount when it enters the screen (lazy logo
 * rows, award badges), counters that count up or roll their digits, and
 * entrance transitions. A fixed short delay captured them half done. Returns
 * early once nothing has changed for a quiet spell; `maxMs` bounds pages that
 * never stop (tickers, video).
 */
async function settleStep(signal: AbortSignal, maxMs: number): Promise<void> {
  if (maxMs <= 0 || typeof MutationObserver === 'undefined') return;
  const viewportH = window.innerHeight || 800;
  const onScreen = (el: Element | null | undefined): boolean => {
    if (!el || !(el as Element).getBoundingClientRect) return false;
    const r = (el as Element).getBoundingClientRect();
    return r.bottom > 0 && r.top < viewportH && r.width > 0 && r.height > 0;
  };
  let lastChange = Date.now();
  const observer = new MutationObserver(records => {
    for (const record of records) {
      const target = record.target.nodeType === 1 ? record.target as Element : record.target.parentElement;
      if (target?.closest?.(`[${EXTENSION_IGNORE_ATTR}]`)) continue;
      if (onScreen(target)) {
        lastChange = Date.now();
        return;
      }
    }
  });
  observer.observe(document.documentElement, {
    subtree: true, childList: true, characterData: true,
    attributes: true, attributeFilter: ['class', 'src', 'srcset', 'hidden', 'aria-hidden'],
  });
  const quietMs = Math.min(300, Math.max(60, maxMs / 4));
  const start = Date.now();
  try {
    while (Date.now() - start < maxMs) {
      await sleep(Math.min(80, quietMs), signal);
      if (Date.now() - lastChange < quietMs) continue;
      const busy = (document.getAnimations?.() ?? []).some(anim => {
        if (anim.playState !== 'running') return false;
        // One that follows the scroll position stays "running" while nothing moves.
        if (typeof DocumentTimeline !== 'undefined' && anim.timeline && !(anim.timeline instanceof DocumentTimeline)) return false;
        const timing = anim.effect?.getComputedTiming?.();
        if (!timing || timing.iterations === Infinity || timing.activeDuration === Infinity) return false;
        return onScreen((anim.effect as KeyframeEffect | null)?.target);
      });
      if (busy) continue;
      const loading = Array.from(document.images).some(img =>
        !img.complete && (img.currentSrc || img.getAttribute('src')) && onScreen(img));
      if (loading) continue;
      break;
    }
  } finally {
    observer.disconnect();
  }
}

// Script deferrers keep a page's own scripts asleep until the visitor moves
// the mouse, touches or types (WP Rocket, Perfmatters, LiteSpeed, Flying
// Scripts). Nobody touches the capture tab, so sliders stay as skeleton boxes
// (LED Lighting Supply's customer logos). Send the events they wait for.
const DELAYED_SCRIPT_SELECTOR = [
  'script[type="rocketlazyloadscript"]', 'script[data-rocket-src]', 'script[type="pmdelayedscript"]',
  'script[type="litespeed/javascript"]', 'script[type="delay"]', 'script[data-delay-src]',
  'script[type="text/rocketscript"]',
].join(',');

async function wakeDelayedScripts(signal: AbortSignal, maxMs: number): Promise<void> {
  const before = document.querySelectorAll(DELAYED_SCRIPT_SELECTOR).length;
  const x = Math.round((window.innerWidth || 800) / 2);
  const y = Math.round((window.innerHeight || 600) / 2);
  const events: Array<[EventTarget, Event]> = [];
  for (const target of [window, document] as EventTarget[]) {
    events.push(
      [target, new MouseEvent('mousemove', { bubbles: true, clientX: x, clientY: y })],
      [target, new MouseEvent('mouseover', { bubbles: true, clientX: x, clientY: y })],
      [target, new Event('touchstart', { bubbles: true })],
      [target, new Event('touchmove', { bubbles: true })],
      [target, new KeyboardEvent('keydown', { bubbles: true, key: 'Shift' })],
      [target, new WheelEvent('wheel', { bubbles: true, deltaY: 1 })],
    );
  }
  for (const [target, event] of events) {
    try {
      target.dispatchEvent(event);
    } catch {
      // Best-effort
    }
  }
  if (!before || maxMs <= 0) return;
  // Wait until the deferred scripts have been swapped for real ones and run.
  const start = Date.now();
  while (Date.now() - start < maxMs && document.querySelectorAll(DELAYED_SCRIPT_SELECTOR).length) {
    await sleep(100, signal);
  }
  await settleStep(signal, Math.min(1500, maxMs));
}

/**
 * A covered window or a background tab is hidden to the page: Chrome stops
 * animation frames and observers there, so the sweep would record half-loaded
 * sections. Ask the background to keep the page rendering (or to bring an MCP
 * capture window to the front) and wait until it is visible again. Returns
 * false when it stays hidden.
 */
export async function ensureVisible(signal: AbortSignal, maxMs = 5000): Promise<boolean> {
  if (document.visibilityState !== 'hidden') return true;
  try {
    if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
      await chrome.runtime.sendMessage({ type: 'SHOW_CAPTURE_WINDOW' });
    }
  } catch {
    // The background is unavailable.
  }
  const start = Date.now();
  while (document.visibilityState === 'hidden' && Date.now() - start < maxMs) {
    await sleep(100, signal);
  }
  if (document.visibilityState === 'hidden') return false;
  // Give paused observers and animation frames a moment to catch up.
  await sleep(250, signal);
  return true;
}

/**
 * A loaded image still hidden under its skeleton placeholder. Pages fade the
 * image in when its load event arrives; a script that starts after the image
 * already loaded never hears it, and the slide keeps its grey shimmer box
 * (LED Lighting Supply's customer logos). Show such images and hide the box.
 */
export function revealSkeletonImages(): () => void {
  const restores: Array<() => void> = [];
  const set = (el: HTMLElement, prop: string, value: string) => {
    const old = el.style.getPropertyValue(prop);
    const priority = el.style.getPropertyPriority(prop);
    el.style.setProperty(prop, value, 'important');
    restores.push(() => el.style.setProperty(prop, old, priority));
  };
  try {
    const skeletons = Array.from(document.querySelectorAll<HTMLElement>('[class*="skel" i], [class*="shimmer" i]'))
      .filter(el => /(^|[\s_-])(skel|skeleton|shimmer)([\s_-]|$)/i.test(el.className.toString()) ||
        /(skel|skeleton|shimmer)$/i.test(el.className.toString().split(/\s+/)[0] ?? ''));
    for (const skeleton of skeletons.slice(0, 400)) {
      const box = skeleton.parentElement;
      if (!box) continue;
      const images = Array.from(box.querySelectorAll('img')).filter(img => {
        if (!img.complete || skeleton.contains(img)) return false;
        const loaded = img.naturalWidth > 0 || /\.svg(\?|#|$)/i.test(img.currentSrc || img.src);
        return loaded && parseFloat(getComputedStyle(img).opacity) < 0.1;
      });
      if (!images.length) continue;
      for (const img of images) {
        set(img, 'transition', 'none');
        set(img, 'opacity', '1');
      }
      set(skeleton, 'display', 'none');
    }
  } catch {
    // Best-effort
  }
  return () => {
    for (const restore of restores.reverse()) {
      try {
        restore();
      } catch {
        // Best-effort cleanup
      }
    }
  };
}

// Scripted parallax can keep easing back for many frames after scrollY
// reaches zero, also for sections far below the fold that a scroll handler
// moved (Docker). Wait for visible transformed content and for those
// scroll-linked elements, with a hard cap for scripts that animate forever.
async function settleTopTransforms(signal: AbortSignal, scrollLinked: Iterable<HTMLElement> = []) {
  const onScreen = Array.from(document.querySelectorAll<HTMLElement>('[style*="transform"]'))
    .filter(el => {
      const r = el.getBoundingClientRect();
      return r.bottom > 0 && r.top < window.innerHeight && r.width >= 80 && r.height >= 24;
    }).slice(0, 32);
  const linked = Array.from(scrollLinked).filter(el => el.isConnected).slice(0, 64);
  const targets = [...new Set([...onScreen, ...linked])];
  if (!targets.length) return;
  let last = targets.map(el => el.getBoundingClientRect());
  let stable = 0;
  for (let i = 0; i < (linked.length ? 75 : 25) && stable < 2; i++) {
    await sleep(40, signal);
    const next = targets.map(el => el.getBoundingClientRect());
    const moving = next.some((r, j) => Math.abs(r.left - last[j]!.left) > 0.15 ||
      Math.abs(r.top - last[j]!.top) > 0.15);
    stable = moving ? 0 : stable + 1;
    last = next;
  }
}

/**
 * A video from another site that sends no CORS headers cannot be read, only
 * seen: scroll to it and keep a picture of it from the tab.
 */
async function collectVideoFrames(machine: CaptureStateMachine) {
  await prepareVideoFrames(machine.signal);
  const unread = deepQuery<HTMLVideoElement>('video').filter(video => {
    const r = video.getBoundingClientRect();
    return !videoFrame(video) && showsFrames(video) && video.readyState >= 2 && r.width >= 100 && r.height >= 60 &&
      r.right > 0 && r.left < window.innerWidth && getComputedStyle(video).visibility === 'visible';
  }).slice(0, 6);
  for (const video of unread) {
    const r = video.getBoundingClientRect();
    scrollInstant(0, window.scrollY + r.top + r.height / 2 - window.innerHeight / 2);
    await sleep(300, machine.signal);
    const playing = !video.paused;
    if (playing) video.pause();
    await captureVisibleSurfaces([video], setVideoFrame, true).catch(() => undefined);
    if (playing) video.play().catch(() => undefined);
    machine.throwIfCancelled();
  }
}

// Lazy dashboards can mount after their scroll step and clear on exit.
// Revisit up to four rows and keep the most detailed visible frame per
// canvas. Score a thumbnail to avoid reading every full frame back to JS.
async function collectCanvasFrames(machine: CaptureStateMachine, canSampleTab: boolean) {
  const frames = new Map<HTMLCanvasElement, HTMLCanvasElement>();
  const candidates = deepQuery<HTMLCanvasElement>('canvas').filter(el => {
    const r = el.getBoundingClientRect();
    return r.right > 0 && r.left < window.innerWidth && r.width >= 100 && r.height >= 60 &&
      getComputedStyle(el).visibility === 'visible';
  }).slice(0, 16);
  if (!candidates.length) return frames;
  const thumbnail = document.createElement('canvas');
  thumbnail.width = 96;
  thumbnail.height = 54;
  const stride = thumbnail.width * 4;
  const ctx = thumbnail.getContext('2d', { willReadFrequently: true });
  if (!ctx) return frames;
  let budget = 24_000_000; // At most 96 MB of cached RGBA pixels.
  for (let row = 0; row < 10 && candidates.length && budget > 0; row++) {
    const first = candidates[0]!.getBoundingClientRect();
    const center = first.top + first.height / 2;
    const group = candidates.filter(el => {
      const r = el.getBoundingClientRect();
      return Math.abs(r.top + r.height / 2 - center) < window.innerHeight * 0.35;
    });
    for (const el of group) candidates.splice(candidates.indexOf(el), 1);
    scrollInstant(0, window.scrollY + center - window.innerHeight / 2);
    machine.transition('SCROLLING_LAZY_LOAD', 26, 'Waiting for canvas artwork...');
    const scores = new Map<HTMLCanvasElement, number>();
    const unreadable = new Set<HTMLCanvasElement>();
    let stable = 0;
    // Give the first rows time to finish drawing; many more would take too long.
    for (let sample = row < 4 ? 0 : 5; sample < 12; sample++) {
      await sleep(300, machine.signal);
      // WebGL artwork can be read only until the browser shows the frame, so
      // read right after the page drew it, not from a timer.
      await Promise.race([new Promise(resolve => requestAnimationFrame(resolve)), sleep(120, machine.signal)]);
      let changed = false;
      for (const el of group) {
        if (!el.isConnected || !el.width || !el.height || unreadable.has(el)) continue;
        try {
          ctx.clearRect(0, 0, 96, 54);
          ctx.drawImage(el, 0, 0, 96, 54);
          const pixels = ctx.getImageData(0, 0, 96, 54).data;
          let score = 0;
          for (let i = 0; i < pixels.length; i++) {
            if ((i % stride >= 4 && Math.abs(pixels[i]! - pixels[i - 4]!) > 12) ||
                (i >= stride && Math.abs(pixels[i]! - pixels[i - stride]!) > 12)) score++;
          }
          if (score <= (scores.get(el) ?? 0)) continue;
          const saved = frames.get(el) ?? document.createElement('canvas');
          // A Retina backing store can be several times larger than the
          // displayed box. Fit the whole surface into the CSS aspect ratio.
          const rect = el.getBoundingClientRect();
          if (rect.width < 1 || rect.height < 1) continue;
          const scale = Math.min(2, Math.max(el.width / rect.width, el.height / rect.height),
            Math.sqrt(2_000_000 / (rect.width * rect.height)));
          const width = Math.max(1, Math.round(rect.width * scale));
          const height = Math.max(1, Math.round(rect.height * scale));
          const cost = width * height - (frames.has(el) ? saved.width * saved.height : 0);
          if (cost > budget) continue;
          saved.width = width;
          saved.height = height;
          saved.getContext('2d')!.drawImage(el, 0, 0, width, height);
          budget -= cost;
          frames.set(el, saved);
          scores.set(el, score);
          changed = true;
        } catch {
          // A tainted source must not prevent reading the next canvas.
          unreadable.add(el);
          thumbnail.width = 96;
        }
      }
      stable = changed ? 0 : stable + 1;
      if (sample >= 6 && group.every(el => unreadable.has(el))) break;
      if (sample >= 8 && stable >= 3 && group.every(el => (scores.get(el) ?? 0) > 200)) break;
    }
    // WebGL can clear its drawing buffer after compositing. Read only visible
    // blank/unreadable canvases while the row is still centered on screen.
    // Artwork that became unreadable part way was only read half drawn.
    const missing = group.filter(el => !frames.has(el) || unreadable.has(el));
    if (canSampleTab && missing.length) {
      try {
        await captureVisibleSurfaces(missing, (el, snapshot) => {
          const cost = snapshot.width * snapshot.height;
          if (cost > budget) return;
          frames.set(el, snapshot);
          budget -= cost;
        }, true);
      } catch {
        machine.throwIfCancelled();
      }
    }
  }
  return frames;
}

/**
 * Waits until the page's main thread has a moment to spare. While a heavy page
 * is still starting up (2-3 frames a second), its observers and timers have
 * not run yet: nothing changes on screen, which looks like a settled page.
 * Returns the time spent, so that a page that is never idle has a limit.
 */
export async function waitForIdle(signal: AbortSignal, maxMs: number): Promise<number> {
  if (maxMs <= 0 || typeof requestIdleCallback === 'undefined') return 0;
  const start = performance.now();
  await Promise.race([new Promise(resolve => requestIdleCallback(resolve)), sleep(maxMs, signal)]);
  return performance.now() - start;
}

export interface SweepStep { y: number; from: number; to: number }

/**
 * Scroll positions left before the code or data they asked for had arrived.
 * On a busy computer or a slow connection a section that loads its script on
 * sight mounts only when it is on screen again (Stripe's product demos).
 */
export function unfinishedSteps(steps: SweepStep[], loads: Array<{ startTime: number; responseEnd: number; initiatorType: string; name: string }>): number[] {
  const late = loads.filter(load => {
    if (/^(script|link|other)$/.test(load.initiatorType)) return !/\.(png|jpe?g|webp|avif|gif|svg|woff2?|ttf|otf|mp4|webm)(\?|$)/i.test(load.name);
    return /^(fetch|xmlhttprequest)$/.test(load.initiatorType) && load.name.startsWith(location.origin + '/');
  });
  return steps.filter(step => late.some(load => load.startTime >= step.from && load.startTime < step.to && load.responseEnd > step.to))
    .map(step => step.y);
}

function injectInstantScrollOverride(): () => void {
  const styleEl = document.createElement('style');
  styleEl.id = 'web2figma-instant-scroll';
  styleEl.setAttribute(EXTENSION_IGNORE_ATTR, 'true');
  styleEl.textContent = `
    html, body {
      scroll-behavior: auto !important;
    }
    html[${UNLOCKED}] body {
      position: relative !important;
      inset: auto !important;
      height: auto !important;
      overflow: visible !important;
    }
  `;
  (document.head || document.documentElement).appendChild(styleEl);
  return () => {
    try {
      if (styleEl.parentNode) styleEl.parentNode.removeChild(styleEl);
      document.documentElement.removeAttribute(UNLOCKED);
    } catch {
      // Best-effort cleanup
    }
  };
}

/**
 * Temporarily promotes `loading="lazy"` images to `loading="eager"` so horizontal carousels
 * and below-the-fold sections start downloading immediately, and returns a cleanup callback.
 */
function promoteLazyImagesToEager(): () => void {
  const modified: Array<{ img: HTMLImageElement; prev: string | null }> = [];
  try {
    const lazyImgs = document.querySelectorAll<HTMLImageElement>('img[loading="lazy"]');
    for (const img of Array.from(lazyImgs)) {
      modified.push({ img, prev: img.getAttribute('loading') });
      img.setAttribute('loading', 'eager');
    }
  } catch {
    // Best-effort
  }
  return () => {
    for (const item of modified) {
      try {
        if (item.prev === null) item.img.removeAttribute('loading');
        else item.img.setAttribute('loading', item.prev);
      } catch {
        // Best-effort cleanup
      }
    }
  };
}

export interface ScrollTransform {
  /** The most settled inline transform seen while the element was on screen. */
  value: string;
  deviation: number;
  /** Largest distance from identity seen, to recognise a reveal in progress. */
  furthest: number;
  /** False once the element moved sideways, rotated or skewed (carousels, marquees). */
  vertical: boolean;
  /** First seen during the sweep, below the first screen. */
  belowFold: boolean;
  /** The computed transform on the first screen, before the sweep. */
  initial?: string;
}

/**
 * The pose to capture. A reveal eases toward identity as it scrolls into view
 * but the sweep moves on before it arrives (Docker stops 20-50px short), so a
 * transform that closed most of its distance to identity is captured at rest.
 */
export function settledScrollPose(pose: ScrollTransform): { value: string; deviation: number } {
  const revealing = pose.furthest >= 8 && pose.deviation <= pose.furthest * 0.6;
  return revealing || (pose.belowFold && entersFromBelow(pose.value)) ? { value: 'none', deviation: 0 } : pose;
}


/** Distance of a vertical translate/scale transform from identity, or null for other transforms. */
export function transformDeviation(transform: string): number | null {
  if (!transform || transform === 'none') return 0;
  let m: DOMMatrixReadOnly;
  try {
    m = new DOMMatrixReadOnly(transform);
  } catch {
    return null;
  }
  if (!m.is2D || Math.abs(m.b) > 1e-3 || Math.abs(m.c) > 1e-3 || Math.abs(m.e) > 0.5) return null;
  return Math.abs(m.f) + 100 * (Math.abs(m.a - 1) + Math.abs(m.d - 1));
}

/**
 * Scroll-linked reveals (Docker sections slide up 120px and grow from 96%) are
 * written as inline transforms by scroll handlers. At the top of the page the
 * lower sections sit in their offset "before" pose and overlap each other.
 * Keep the pose closest to identity seen while each element was on screen.
 */
function recordScrollTransforms(seen: Map<HTMLElement, ScrollTransform>, viewportH: number, belowFold: boolean): void {
  try {
    for (const el of Array.from(document.querySelectorAll<HTMLElement>('[style*="transform"]'))) {
      if (!el.style.transform) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 4 || r.height < 4 || r.bottom < 0 || r.top > viewportH) continue;
      const value = getComputedStyle(el).transform;
      const deviation = transformDeviation(value);
      const known = seen.get(el);
      const initial = belowFold ? undefined : value;
      if (deviation === null) {
        if (!known) seen.set(el, { value, deviation: Infinity, furthest: Infinity, vertical: false, belowFold, initial });
        else known.vertical = false;
      } else if (!known) {
        seen.set(el, { value, deviation, furthest: deviation, vertical: true, belowFold, initial });
      } else if (known.vertical) {
        known.furthest = Math.max(known.furthest, deviation);
        if (deviation < known.deviation) {
          known.value = value;
          known.deviation = deviation;
        }
      }
    }
  } catch {
    // Best-effort pose tracking
  }
}

/**
 * Records elements currently intersecting the viewport that have animated to visible (`opacity >= 0.8`)
 * and carry animation/transition/transform/reveal styling, so returning to y = 0 cannot re-hide them.
 */
function recordRevealedInViewport(
  revealedSet: Set<HTMLElement>,
  viewportH: number,
  visibleTransforms: Map<HTMLElement, string>,
): void {
  try {
    const candidates = document.querySelectorAll<HTMLElement>(
      'section, article, main > div, [class*="section"], [data-aos], [data-framer-appear-id], [style*="opacity"], [style*="transform"]',
    );
    for (const el of Array.from(candidates)) {
      const faded = Boolean(el.style.opacity);
      if (revealedSet.has(el) && !faded) continue;
      const r = el.getBoundingClientRect();
      if (r.height < 4 || r.width < 4) continue;
      if (r.bottom < -40 || r.top > viewportH + 40) continue;
      const cs = window.getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      const op = parseFloat(cs.opacity);
      // A fade tied to the scroll position may never be complete at one of our
      // stops. Half way in is enough to know that it is meant to be seen.
      if (faded && op >= 0.45 && op > (peakOpacity.get(el) ?? 0) && r.right > 0 && r.left < window.innerWidth) {
        peakOpacity.set(el, op);
        const sliding = /^matrix\(1, 0, 0, 1, /.test(cs.transform);
        visibleTransforms.set(el, op < 0.8 && sliding ? 'none' : cs.transform);
      }
      if (Number.isFinite(op) && op >= 0.8) revealedSet.add(el);
    }
  } catch {
    // Best-effort reveal tracking
  }
}

/**
 * Elements that wait invisibly for their turn. Some sites fade them out again
 * as soon as they leave the window, by an attribute or a class, so being seen
 * once in the window is what tells them from a closed menu.
 */
export function watchHidden(waiting: Set<HTMLElement>): void {
  for (const el of Array.from(document.body?.querySelectorAll<HTMLElement>('*') ?? [])) {
    if (waiting.size > 3000) return;
    if (!waiting.has(el) && el.style && parseFloat(getComputedStyle(el).opacity) < 0.1) waiting.add(el);
  }
}

/**
 * Scroll stops that show each element still waiting in full. Some sites
 * reveal a card only when all of it is in the window, which a sweep in large
 * steps can miss.
 */
export function waitingStops(waiting: ReadonlySet<HTMLElement>, viewportH: number): number[] {
  const centres: number[] = [];
  for (const el of waiting) {
    if (!el.isConnected || !(parseFloat(getComputedStyle(el).opacity) < 0.1)) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 60 || r.height < 40 || r.height > viewportH || r.right < 1 || r.left > window.innerWidth - 1) continue;
    // A card inside a hidden one shows together with it.
    let outer = el.parentElement;
    while (outer && !waiting.has(outer)) outer = outer.parentElement;
    if (outer || el.closest('[aria-hidden="true"], [inert], [role="menu"], [role="dialog"]') ||
        getComputedStyle(el).pointerEvents === 'none' || takesTurns(el)) continue;
    let pinned: HTMLElement | null = el;
    while (pinned && !/fixed|sticky/.test(getComputedStyle(pinned).position)) pinned = pinned.parentElement;
    if (!pinned) centres.push(r.top + window.scrollY + r.height / 2);
  }
  const stops: number[] = [];
  for (const centre of centres.sort((a, b) => a - b)) {
    const y = Math.max(0, Math.round(centre - viewportH / 2));
    if (!stops.length || y - stops[stops.length - 1]! > viewportH * 0.2) stops.push(y);
  }
  return stops.slice(0, 10);
}

export function recordArrived(waiting: Set<HTMLElement>, revealed: Set<HTMLElement>, viewportH: number): void {
  for (const el of waiting) {
    if (!el.isConnected) { waiting.delete(el); continue; }
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4 || r.bottom < 0 || r.top > viewportH || r.right < 0 || r.left > window.innerWidth) continue;
    const style = getComputedStyle(el);
    const arriving = parseFloat(style.opacity) >= 0.2 && typeof el.getAnimations === 'function' &&
      el.getAnimations().some(a => a.playState === 'running');
    if (!(parseFloat(style.opacity) >= 0.8 || arriving) || style.visibility !== 'visible' || style.position === 'fixed') continue;
    waiting.delete(el);
    if (!takesTurns(el)) revealed.add(el);
  }
}

export function captureCurrentPageState(): SavedPageState {
  return {
    scrollX: window.scrollX,
    scrollY: window.scrollY,
    scrollBehavior: document.documentElement.style.scrollBehavior,
  };
}

export function restorePageState(state: SavedPageState): void {
  try {
    document.documentElement.style.scrollBehavior = 'auto';
    scrollInstant(state.scrollX, state.scrollY);
    document.documentElement.style.scrollBehavior = state.scrollBehavior;
  } catch {
    // Best-effort restore
  }
}

export function getFullPageDimensions(): { width: number; height: number } {
  const docEl = document.documentElement;
  const body = document.body;
  const width = Math.max(
    window.innerWidth,
    docEl?.scrollWidth ?? 0,
    docEl?.clientWidth ?? 0,
    body?.scrollWidth ?? 0,
  );
  const height = Math.max(
    window.innerHeight,
    docEl?.scrollHeight ?? 0,
    docEl?.clientHeight ?? 0,
    body?.scrollHeight ?? 0,
  );
  return { width, height };
}

/**
 * Carefully steps through a long page to trigger lazy-loaded images and scroll-reveal animations
 * (GSAP ScrollTrigger, Framer Motion, AOS, IntersectionObserver), tracks revealed sections,
 * invokes `onBeforeReturnToTop` so Stable Mode can lock animations BEFORE returning to (0, 0),
 * and guarantees `window.scrollY === 0` even on `html { scroll-behavior: smooth !important }` pages.
 */
export async function prepareFullPageForCapture(
  options: CaptureOptions,
  machine: CaptureStateMachine,
  warnings: CaptureWarning[],
  onBeforeReturnToTop?: (revealedElements: Set<HTMLElement>) => void,
  canSampleTab = false,
): Promise<FullPagePrepResult> {
  const removeScrollOverride = injectInstantScrollOverride();
  const restoreLazyImages = promoteLazyImagesToEager();
  const revealedElements = new Set<HTMLElement>();
  const waiting = new Set<HTMLElement>();
  const visibleTransforms = new Map<HTMLElement, string>();
  const scrollTransforms = new Map<HTMLElement, ScrollTransform>();
  const scrollVars = new Map<HTMLElement, ScrollVarPose>();
  const scrollColors = new Map() as ScrollColors;
  let stopWatchingVisibility: (() => void) | undefined;
  let loadObserver: PerformanceObserver | undefined;

  try {
    document.documentElement.style.scrollBehavior = 'auto';

    const viewportH = Math.max(320, window.innerHeight || 800);
    const stepPx = Math.max(360, Math.round(viewportH * 0.85));
    const initialDims = getFullPageDimensions();

    // Chrome pauses animation frames and slows timers in a hidden or covered
    // window: scroll effects and lazy sections then stop half way.
    let hiddenSeen = false;
    const onVisibility = () => {
      if (document.visibilityState !== 'hidden') return;
      // Brought back to the front within a moment: the sweep waits for it.
      setTimeout(() => { hiddenSeen ||= document.visibilityState === 'hidden'; }, 5500);
    };
    document.addEventListener('visibilitychange', onVisibility);
    stopWatchingVisibility = () => {
      document.removeEventListener('visibilitychange', onVisibility);
      if (hiddenSeen) {
        warnings.push({
          code: 'PAGE_HIDDEN',
          message: 'The capture window was hidden or covered by another window during the capture, so animations and lazy content may be incomplete. Keep it visible and capture again.',
        });
      }
    };

    if (!(await ensureVisible(machine.signal))) hiddenSeen = true;
    scrollInstant(0, 0);
    await wakeDelayedScripts(machine.signal, Math.min(4000, options.scrollStepDelayMs * 20));

    // Record initially visible hero elements at y = 0, once a headline that
    // slides into place on load has arrived (BrightAnts).
    scrollInstant(0, 0);
    await waitForIdle(machine.signal, 4000);
    await settleStep(machine.signal, Math.min(1500, options.scrollStepDelayMs * 8));
    if (options.scrollStepDelayMs > 0) await settleTopTransforms(machine.signal);
    recordRevealedInViewport(revealedElements, viewportH, visibleTransforms);
    recordScrollTransforms(scrollTransforms, viewportH, false);
    recordScrollVars(scrollVars, viewportH);
    recordScrollColors(scrollColors, viewportH);
    watchHidden(waiting);
    const pinned = snapshotPinnedState();

    // Only scroll if the page actually extends below the viewport
    if (initialDims.height > viewportH + 40) {
      let currentY = 0;
      let steps = 0;
      let lastKnownHeight = initialDims.height;
      const sweep: SweepStep[] = [];
      const loads: PerformanceResourceTiming[] = [];
      if (typeof PerformanceObserver !== 'undefined') {
        try {
          loadObserver = new PerformanceObserver(list => loads.push(...list.getEntries() as PerformanceResourceTiming[]));
          loadObserver.observe({ type: 'resource' });
        } catch {
          // Resource timing is unavailable.
        }
      }
      let idleBudget = 20_000;
      const settle = async () => {
        const waited = await waitForIdle(machine.signal, Math.min(4000, idleBudget));
        idleBudget -= waited;
        await settleStep(machine.signal, Math.min(1500, options.scrollStepDelayMs * 8));
      };
      const record = () => {
        recordArrived(waiting, revealedElements, viewportH);
        watchHidden(waiting);
        recordRevealedInViewport(revealedElements, viewportH, visibleTransforms);
        recordScrollTransforms(scrollTransforms, viewportH, true);
        recordScrollVars(scrollVars, viewportH);
        recordScrollColors(scrollColors, viewportH);
      };

      while (currentY < lastKnownHeight - viewportH && steps < options.maxScrollSteps) {
        machine.throwIfCancelled();
        steps += 1;
        const from = performance.now();
        currentY = Math.min(lastKnownHeight - viewportH, currentY + stepPx);
        scrollInstant(0, currentY);

        const swept = Math.min(1, Math.max(currentY / Math.max(1, lastKnownHeight - viewportH), steps / Math.max(1, options.maxScrollSteps)));
        machine.transition(
          'SCROLLING_LAZY_LOAD',
          10 + Math.round(swept * 16),
          `Loading page sections (${Math.round(swept * 100)}%)...`,
        );

        await sleep(options.scrollStepDelayMs, machine.signal);
        if (document.visibilityState === 'hidden' && !(await ensureVisible(machine.signal))) hiddenSeen = true;
        await settle();
        record();
        sweep.push({ y: currentY, from, to: performance.now() });

        // Update height, but cap runaway infinite-scroll growth at 3x initial height or 45,000px
        const updated = getFullPageDimensions();
        const maxAllowedHeight = Math.min(45000, Math.max(initialDims.height * 3, 20000));
        if (updated.height > maxAllowedHeight) {
          lastKnownHeight = maxAllowedHeight;
          warnings.push({
            code: 'SCROLL_LIMIT_REACHED',
            message: `Infinite scroll guard stopped expansion at ${maxAllowedHeight}px.`,
          });
          break;
        }
        lastKnownHeight = updated.height;
      }

      if (steps >= options.maxScrollSteps && currentY < lastKnownHeight - viewportH) {
        warnings.push({
          code: 'SCROLL_LIMIT_REACHED',
          message: `Reached max scroll steps (${options.maxScrollSteps}); lazy content further down may not be loaded.`,
        });
      }

      for (const y of unfinishedSteps(sweep, loads).slice(0, 10)) {
        machine.throwIfCancelled();
        scrollInstant(0, y);
        machine.transition('SCROLLING_LAZY_LOAD', 26, 'Loading late sections...');
        await sleep(options.scrollStepDelayMs, machine.signal);
        await settle();
        record();
      }

      for (const y of waitingStops(waiting, viewportH)) {
        machine.throwIfCancelled();
        scrollInstant(0, y);
        machine.transition('SCROLLING_LAZY_LOAD', 26, 'Loading late sections...');
        await sleep(options.scrollStepDelayMs, machine.signal);
        await settle();
        record();
      }

      // Wait briefly for newly triggered images to decode (bounded at 900ms)
      const pendingImgs = Array.from(document.querySelectorAll('img')).filter(
        (img) => !img.complete && (img.currentSrc || img.getAttribute('src')),
      );
      if (pendingImgs.length > 0) {
        await Promise.race([
          Promise.all(
            pendingImgs.slice(0, 40).map(
              (img) =>
                new Promise<void>((res) => {
                  img.addEventListener('load', () => res(), { once: true });
                  img.addEventListener('error', () => res(), { once: true });
                }),
            ),
          ),
          sleep(900, machine.signal),
        ]);
      }
    }

    if (!(await ensureVisible(machine.signal))) hiddenSeen = true;
    const canvasFrames = options.includeImages && options.animationMode === 'stable' && initialDims.height > viewportH + 40
      ? await collectCanvasFrames(machine, canSampleTab) : new Map<HTMLCanvasElement, HTMLCanvasElement>();

    if (options.includeImages && options.captureVideoPosters !== false && canSampleTab && initialDims.height > viewportH + 40) {
      await collectVideoFrames(machine);
    }

    // CRITICAL FIX (Bidirectional ScrollTrigger / AOS / Framer Motion):
    // Lock animations & revealed elements BEFORE scrolling back to (0, 0) so scroll-back
    // never reverses lower sections back to `opacity: 0`!
    onBeforeReturnToTop?.(revealedElements);

    // Return to top (0,0) with instant scroll and confirm scrollY settled at 0 so fixed headers align cleanly
    scrollInstant(0, 0);
    for (let attempt = 0; attempt < 4; attempt++) {
      await sleep(30, machine.signal);
      if (window.scrollY <= 1) break;
      scrollInstant(0, 0);
    }
    if (onBeforeReturnToTop && initialDims.height > viewportH + 40) {
      await settleTopTransforms(machine.signal,
        [...scrollTransforms].filter(([, pose]) => pose.vertical).map(([el]) => el));
    }

    const finalDims = getFullPageDimensions();
    return {
      width: finalDims.width,
      height: finalDims.height,
      revealedElements,
      visibleTransforms,
      scrollTransforms,
      scrollVars,
      scrollColors,
      pinned,
      canvasFrames,
      restoreLazyImages,
    };
  } catch (err) {
    restoreLazyImages();
    throw err;
  } finally {
    stopWatchingVisibility?.();
    loadObserver?.disconnect();
    removeScrollOverride();
  }
}
