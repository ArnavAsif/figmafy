import { EXTENSION_IGNORE_ATTR } from './visibility.js';

// A stylesheet also covers late-mounted widgets. Leave consent, focus,
// dialogs and the site's saved preferences under the user's control.
export function hideCaptureWidgets(): () => void {
  const style = document.createElement('style');
  style.setAttribute(EXTENSION_IGNORE_ATTR, 'true');
  style.textContent = `
    #CybotCookiebotDialogModal, #CybotCookiebotDialog, #CybotCookiebotDialogBodyUnderlay,
    #CookiebotWidget, .CybotCookiebotOffscreenIframe, #onetrust-consent-sdk, #ot-sdk-btn-floating,
    #onetrust-banner-sdk, #cookie-law-info-bar, .cky-consent-container, .cky-overlay,
    #maya-shadow-root, #intercom-container, #hubspot-messages-iframe-container,
    #drift-widget-container, .crisp-client, #chat-widget-container, #qualified-launcher,
    #qualified-messenger, #qualified-chat, #qualified-container, #chat-widget, #chat-widget-minimized,
    #q-messenger, #q-messenger-frame, #chatwoot_live_chat_widget,
    .woot-widget-holder, #tidio-chat, #fc_frame,
    iframe[src*="qualified.com/messenger"], iframe[src*="widget.intercom.io"],
    iframe[title*="chat widget" i], iframe[title*="chat launcher" i],
    iframe[title*="chat window" i], iframe[title*="chat messenger" i],
    #CybotCookiebotDialogModal::backdrop { display: none !important; }
  `;
  (document.head || document.documentElement).appendChild(style);
  return () => style.remove();
}

const SCROLL_REVEAL_SELECTOR = [
  '[data-aos]',
  '.aos-init',
  '.elementor-invisible',
  '.wow',
  '[data-sal]',
  '[data-scroll-reveal]',
  '[data-framer-appear-id]',
  '[data-reveal]',
  '[data-animate]',
  '[data-animation]',
  '.reveal',
].join(', ');

// Script-driven entrances (GSAP, AOS, Framer, Docker's scroll handler) start
// below and slightly smaller, then come to rest at identity. Chrome pauses the
// scripts of a covered window, so the sweep may never see them move.
export function entersFromBelow(transform: string): boolean {
  let m: DOMMatrixReadOnly;
  try {
    m = new DOMMatrixReadOnly(transform);
  } catch {
    return false;
  }
  return Math.abs(m.e) < 0.5 && Math.abs(m.b) < 1e-3 && Math.abs(m.c) < 1e-3 && m.f >= 0 && m.f <= 300 && m.a >= 0.8 && m.a <= 1 && Math.abs(m.a - m.d) < 1e-3 &&
    (m.f > 0.5 || m.a < 0.999);
}

const GENUINELY_HIDDEN_ANCESTOR_SELECTOR = [
  '[hidden]',
  '[aria-hidden="true"]',
  'nav',
  '[role="menu"]',
  '[role="menubar"]',
  '[role="dialog"]',
  '[role="alertdialog"]',
  'dialog:not([open])',
  '.modal',
  '.dropdown-menu',
  '.submenu',
  '.mega-menu',
  '.js-megamenu',
  '#onetrust-consent-sdk',
  '.ot-hide',
].join(', ');

interface SavedInlineRevealStyle {
  el: HTMLElement;
  opacity: string;
  opacityPriority: string;
  visibility: string;
  visibilityPriority: string;
}

interface SavedWebAnimationState {
  anim: Animation;
  playState: AnimationPlayState;
  currentTime: CSSNumberish | null;
}

function isInsideGenuinelyHiddenContext(el: Element): boolean {
  if (el.closest(GENUINELY_HIDDEN_ANCESTOR_SELECTOR)) return true;
  if (el.classList.contains('hidden') || el.classList.contains('sr-only') || el.classList.contains('visually-hidden')) {
    return true;
  }
  let cur: Element | null = el;
  while (cur && cur !== document.body && cur !== document.documentElement) {
    const cs = window.getComputedStyle(cur);
    if (cs.display === 'none') return true;
    cur = cur.parentElement;
  }
  return false;
}

/**
 * Puts scroll-linked elements back in the settled pose recorded during the
 * sweep when the return to the top moved them away from it again.
 */
export function settleScrollTransforms<T extends { vertical: boolean; initial?: string }>(
  poses: ReadonlyMap<HTMLElement, T>,
  deviationOf: (transform: string) => number | null,
  settled: (pose: T) => { value: string; deviation: number },
): () => void {
  const restores: Array<() => void> = [];
  for (const [el, recorded] of poses) {
    if (!el.isConnected || el.closest('[aria-roledescription="slide"], [inert]')) continue;
    const current = getComputedStyle(el).transform;
    let target: string | undefined;
    if (recorded.initial !== undefined) {
      // On the first screen: the pose before the sweep is what the visitor sees.
      // A paused page can leave it where the sweep ended (Docker's hero copy -48px).
      // A page still starting up can finish its entrance during the sweep: an
      // element now closer to its place has arrived there.
      const now = deviationOf(current), then = deviationOf(recorded.initial);
      if (current !== recorded.initial && !(now !== null && then !== null && now < then)) target = recorded.initial;
    } else if (recorded.vertical) {
      const pose = settled(recorded);
      const now = deviationOf(current);
      if (now !== null && now > pose.deviation + 0.5) target = pose.value;
    }
    if (target === undefined) continue;
    const old = el.style.getPropertyValue('transform');
    const priority = el.style.getPropertyPriority('transform');
    restores.push(() => el.style.setProperty('transform', old, priority));
    el.style.setProperty('transform', target, 'important');
  }
  return () => restores.forEach(restore => restore());
}

const PINNED_ATTRIBUTE = /^(class|data-(?!web2figma)[\w-]+)$/;

export interface PinnedSnapshot {
  elements: Array<{ el: Element; attributes: Map<string, string | null> }>;
}

/**
 * Fixed and sticky bars (headers, nav) change their class or data-* state as
 * the page scrolls under them (Docker's header turns blue over a blue
 * section). Record that state on the first screen, before the sweep.
 */
export function snapshotPinnedState(): PinnedSnapshot {
  const elements: PinnedSnapshot['elements'] = [];
  try {
    const roots: Element[] = [];
    const viewportH = window.innerHeight;
    for (const el of Array.from(document.body?.querySelectorAll('*') ?? []).slice(0, 20_000)) {
      if (roots.some(root => root.contains(el))) continue;
      const position = getComputedStyle(el).position;
      if (position !== 'fixed' && position !== 'sticky') continue;
      const r = el.getBoundingClientRect();
      if (r.bottom <= 0 || r.top >= viewportH || r.width < 120 || r.height < 16) continue;
      roots.push(el);
      if (roots.length >= 6) break;
    }
    for (const root of roots) {
      for (const el of [root, ...Array.from(root.querySelectorAll('*')).slice(0, 400)]) {
        const attributes = new Map<string, string | null>();
        for (const attr of Array.from(el.attributes)) {
          if (PINNED_ATTRIBUTE.test(attr.name)) attributes.set(attr.name, attr.value);
        }
        if (!attributes.has('class')) attributes.set('class', null);
        elements.push({ el, attributes });
      }
    }
  } catch {
    // Best-effort snapshot
  }
  return { elements };
}

/** Puts pinned bars back in their first-screen state; returns the undo. */
export function restorePinnedState(snapshot: PinnedSnapshot): () => void {
  const restores: Array<() => void> = [];
  const set = (el: Element, name: string, value: string | null) => {
    if (value === null) el.removeAttribute(name);
    else el.setAttribute(name, value);
  };
  for (const { el, attributes } of snapshot.elements) {
    if (!el.isConnected) continue;
    const names = new Set([...attributes.keys(),
      ...Array.from(el.attributes).map(a => a.name).filter(n => PINNED_ATTRIBUTE.test(n))]);
    for (const name of names) {
      const before = attributes.get(name) ?? null;
      const now = el.getAttribute(name);
      if (before === now) continue;
      set(el, name, before);
      restores.push(() => set(el, name, now));
    }
  }
  return () => restores.reverse().forEach(restore => restore());
}

/** Slides of a crossfade lie on top of each other: only one of them shows at a time. */
export function takesTurns(el: HTMLElement): boolean {
  const own = el.getBoundingClientRect();
  const area = own.width * own.height;
  return Array.from(el.parentElement?.children ?? []).some(other => {
    if (other === el || !(other instanceof HTMLElement)) return false;
    const r = other.getBoundingClientRect();
    const shared = Math.max(0, Math.min(own.right, r.right) - Math.max(own.left, r.left)) *
      Math.max(0, Math.min(own.bottom, r.bottom) - Math.max(own.top, r.top));
    return shared > area * 0.5 && other.localName === el.localName;
  });
}

/** The strongest opacity each scroll-faded element had while it was on screen. */
export const peakOpacity = new WeakMap<HTMLElement, number>();

// Scroll handlers can replace even inline !important styles after the sweep.
// Recover the visible pose only for observed elements that faded out again.
export function recoverScrollPoses(poses: ReadonlyMap<HTMLElement, string>): () => void {
  const restores: Array<() => void> = [];
  for (const [el, transform] of poses) {
    if (!el.isConnected || !(parseFloat(el.style.opacity) < Math.min(0.75, (peakOpacity.get(el) ?? 1) - 0.1)) || takesTurns(el) ||
        isInsideGenuinelyHiddenContext(el) || el.closest('[aria-roledescription="slide"], [inert]')) continue;
    for (const [key, value] of [['opacity', '1'], ['transform', transform]] as const) {
      const old = el.style.getPropertyValue(key);
      const priority = el.style.getPropertyPriority(key);
      restores.push(() => el.style.setProperty(key, old, priority));
      el.style.setProperty(key, value, 'important');
    }
  }
  return () => restores.forEach(restore => restore());
}

/**
 * Reversibly locks scroll-revealed elements (elements observed visible during scroll sweep,
 * plus unrevealed scroll-reveal library targets like AOS / Framer / Elementor / WOW / SAL)
 * so scrolling back to top (0, 0) NEVER reverses GSAP ScrollTrigger / AOS / Framer sections back to opacity: 0.
 * Always returns a cleanup function that restores every element's exact original inline styles.
 */
export function lockScrollRevealedElements(
  revealedDuringScroll?: ReadonlySet<HTMLElement>,
): () => void {
  const saved: SavedInlineRevealStyle[] = [];
  const transforms: Array<() => void> = [];
  const locked = new Set<HTMLElement>();

  const lockEl = (el: HTMLElement): void => {
    if (locked.has(el)) return;
    if (isInsideGenuinelyHiddenContext(el)) return;
    locked.add(el);
    const before = window.getComputedStyle(el);
    const wasHidden = parseFloat(before.opacity) < 0.95 || before.visibility === 'hidden';
    saved.push({
      el,
      opacity: el.style.getPropertyValue('opacity'),
      opacityPriority: el.style.getPropertyPriority('opacity'),
      visibility: el.style.getPropertyValue('visibility'),
      visibilityPriority: el.style.getPropertyPriority('visibility'),
    });
    el.style.setProperty('opacity', '1', 'important');
    el.style.setProperty('visibility', 'visible', 'important');
    // A hidden entrance usually also waits below its resting place.
    if (wasHidden && entersFromBelow(before.transform)) {
      const transform = el.style.getPropertyValue('transform');
      const priority = el.style.getPropertyPriority('transform');
      transforms.push(() => el.style.setProperty('transform', transform, priority));
      el.style.setProperty('transform', 'none', 'important');
    }
    // The same entrance written with the separate `translate` property.
    if (wasHidden && before.translate && before.translate !== 'none') {
      const translate = el.style.getPropertyValue('translate');
      const priority = el.style.getPropertyPriority('translate');
      transforms.push(() => el.style.setProperty('translate', translate, priority));
      el.style.setProperty('translate', 'none', 'important');
    }
  };

  // 1. Lock every element observed visible while scrolled into view during full-page sweep
  if (revealedDuringScroll) {
    for (const el of revealedDuringScroll) {
      if (el.isConnected) {
        lockEl(el);
      }
    }
  }

  // 2. Settle any remaining explicit scroll-reveal library elements still stuck at opacity < 0.99
  try {
    const revealTargets = document.querySelectorAll<HTMLElement>(SCROLL_REVEAL_SELECTOR);
    for (const el of Array.from(revealTargets)) {
      const cs = window.getComputedStyle(el);
      const op = parseFloat(cs.opacity);
      if ((Number.isFinite(op) && op < 0.95) || cs.visibility === 'hidden') {
        lockEl(el);
      }
    }
  } catch {
    // Best-effort selector query
  }

  return () => {
    transforms.forEach(restore => restore());
    for (const item of saved) {
      try {
        if (item.opacity) {
          item.el.style.setProperty('opacity', item.opacity, item.opacityPriority);
        } else {
          item.el.style.removeProperty('opacity');
        }
        if (item.visibility) {
          item.el.style.setProperty('visibility', item.visibility, item.visibilityPriority);
        } else {
          item.el.style.removeProperty('visibility');
        }
      } catch {
        // Best-effort cleanup
      }
    }
  };
}

/** True for a looping animation that only slides its element (marquees, tickers). */
function slidesByTranslate(anim: Animation): boolean {
  try {
    const frames = (anim.effect as KeyframeEffect | null)?.getKeyframes?.() ?? [];
    const moves = frames.some(f => /translate/i.test(String(f.transform ?? f.translate ?? '')));
    const other = frames.some(f => Object.keys(f).some(k =>
      !['offset', 'computedOffset', 'easing', 'composite', 'transform', 'translate'].includes(k)));
    return moves && !other;
  } catch {
    return false;
  }
}

type TimelineClass = (new () => AnimationTimeline) | undefined;

/**
 * CSS animations tied to scrolling (`animation-timeline`). One bound to an
 * element's way through the window (`view()`) fades it in and out again, so
 * away from the window it is invisible: it is held where it stands mid-window,
 * or as near to that as the page can scroll. One bound to the page's scroll keeps following it, back to
 * the top. Returns the animations handled here.
 */
function settleScrollTimelines(restores: Array<() => void>): Set<Animation> {
  const handled = new Set<Animation>();
  const { ViewTimeline: View, ScrollTimeline: Scroll } = globalThis as { ViewTimeline?: TimelineClass; ScrollTimeline?: TimelineClass };
  if (!Scroll) return handled;
  const override = (el: HTMLElement, property: string, value: string) => {
    const old = el.style.getPropertyValue(property), priority = el.style.getPropertyPriority(property);
    restores.push(() => old ? el.style.setProperty(property, old, priority) : el.style.removeProperty(property));
    el.style.setProperty(property, value, 'important');
  };
  const byElement = new Map<HTMLElement, Animation[]>();
  for (const anim of document.getAnimations()) {
    if (!(anim.timeline instanceof Scroll)) continue;
    handled.add(anim);
    const effect = anim.effect as KeyframeEffect | null;
    const el = effect?.target as HTMLElement | null;
    if (el?.style && !effect?.pseudoElement) byElement.set(el, [...(byElement.get(el) ?? []), anim]);
  }
  for (const [el, anims] of byElement) {
    if (!View || !anims.every(anim => anim.timeline instanceof View)) {
      override(el, 'animation-play-state', 'running');
      continue;
    }
    const before = parseFloat(getComputedStyle(el).opacity);
    const held = holdMidWindow(el, anims);
    if (held) {
      restores.push(held);
      if (parseFloat(getComputedStyle(el).opacity) >= 0.1) continue;
    }
    override(el, 'animation-name', 'none');
    // Hidden by its own style and shown only by the animation.
    if (parseFloat(getComputedStyle(el).opacity) < 0.1 && (before >= 0.1 || anims.some(fades))) override(el, 'opacity', '1');
  }
  return handled;
}

/** Stops view() animations of the page's own scroll at mid-window. Undefined when that is not possible. */
function holdMidWindow(el: HTMLElement, anims: readonly Animation[]): (() => void) | undefined {
  const units = (globalThis as { CSS?: { percent?: (value: number) => CSSNumberish } }).CSS;
  const page = document.scrollingElement ?? document.documentElement;
  const onPage = (anim: Animation) => {
    const { source, axis } = anim.timeline as AnimationTimeline & { source?: Element | null; axis?: string };
    return (source === page || source === document.documentElement) && (axis === 'block' || axis === 'y');
  };
  if (!units?.percent || !anims.every(onPage)) return undefined;
  const undo = () => { for (const anim of anims) { try { anim.play(); } catch { /* The page dropped it. */ } } };
  try {
    for (const anim of anims) {
      const subject = (anim.timeline as AnimationTimeline & { subject?: Element }).subject ?? el;
      const box = subject.getBoundingClientRect();
      const view = page.clientHeight || window.innerHeight;
      const top = box.top + window.scrollY;
      const scroll = Math.min(Math.max(0, page.scrollHeight - view), Math.max(0, top + box.height / 2 - view / 2));
      const progress = (view - (top - scroll)) / Math.max(1, view + box.height);
      anim.pause();
      anim.currentTime = units.percent(Math.max(0, Math.min(100, progress * 100)));
    }
    return undo;
  } catch {
    undo();
    return undefined;
  }
}

function fades(anim: Animation): boolean {
  try {
    return ((anim.effect as KeyframeEffect | null)?.getKeyframes?.() ?? []).some(frame => parseFloat(String(frame.opacity)) > 0.5);
  } catch {
    return false;
  }
}

/**
 * When an endless fade (a scroll hint's dot, a blinking light) is at its
 * clearest: stopped at any other moment it is faint or missing. Undefined for
 * an animation without a fade, and for a ring that grows until it is gone.
 */
export function clearestTime(effect: Pick<KeyframeEffect, 'getKeyframes' | 'getTiming'>): number | undefined {
  const { delay = 0, duration, direction } = effect.getTiming();
  const frames = effect.getKeyframes().filter(frame => frame.opacity !== undefined && frame.opacity !== null);
  if (typeof duration !== 'number' || !duration || frames.length < 2) return undefined;
  const levels = frames.map(frame => parseFloat(String(frame.opacity)));
  const top = Math.max(...levels), low = Math.min(...levels);
  if (!(top - low > 0.05)) return undefined;
  const grows = frames.some(frame => /scale|matrix/.test(String(frame.transform)) || (frame.scale && frame.scale !== 'none'));
  if (grows && low < 0.05) return undefined;
  const offset = frames[levels.indexOf(top)]!.computedOffset;
  const at = direction === 'reverse' || direction === 'alternate-reverse' ? 1 - offset : offset;
  // The very end already belongs to the next round.
  return delay + Math.min(at * duration, duration - 1);
}

/** The endless fades to stop at their clearest. Layers that take turns in one place (a slideshow) are left as they stand. */
function clearestFades(animations: readonly Animation[]): Map<Animation, number> {
  const fades: Array<{ anim: Animation; at: number; duration: number; el: Element | null }> = [];
  for (const anim of animations) {
    const effect = anim.effect as KeyframeEffect | null;
    if (effect?.getTiming?.().iterations !== Infinity) continue;
    const at = clearestTime(effect);
    if (at !== undefined) fades.push({ anim, at, duration: Number(effect.getTiming().duration), el: effect.pseudoElement ? null : effect.target });
  }
  const takesTurns = (a: typeof fades[number]) => a.el !== null && fades.some(b => {
    if (!b.el || b.el === a.el || b.el.parentElement !== a.el!.parentElement || b.duration !== a.duration) return false;
    if (Math.abs(a.at - b.at) < a.duration * 0.05) return false;
    const p = a.el!.getBoundingClientRect(), q = b.el.getBoundingClientRect();
    return Math.min(p.right, q.right) - Math.max(p.left, q.left) > Math.min(p.width, q.width) / 2 &&
      Math.min(p.bottom, q.bottom) - Math.max(p.top, q.top) > Math.min(p.height, q.height) / 2;
  });
  return new Map(fades.filter(fade => !takesTurns(fade)).map(({ anim, at }) => [anim, at]));
}

/**
 * Temporarily stabilizes heavy CSS, Web Animations API (WAAPI), GSAP, Framer Motion, and scroll-reveal animations:
 *   1. Fast-forwards finite entrance animations (`iterations !== Infinity`) to their settled final visible frame.
 *   2. Pauses infinite looping animations (marquees, floating icons, pulse rings) in place, fades at their clearest.
 *   3. Locks scroll-revealed elements so returning to top (0, 0) never re-hides lower sections.
 * Always returns a cleanup function that completely restores the original page animations and inline styles.
 */
export function pausePageAnimations(
  revealedDuringScroll?: ReadonlySet<HTMLElement>,
): () => void {
  // 1. Settle Web Animations API (CSS Animations, Transitions, Framer Motion / Motion One / WAAPI)
  const savedAnims: SavedWebAnimationState[] = [];
  const timelineRestores: Array<() => void> = [];
  if (typeof document !== 'undefined' && typeof document.getAnimations === 'function') {
    try {
      const scrollBound = settleScrollTimelines(timelineRestores);
      const animations = document.getAnimations();
      const clearest = clearestFades(animations);
      for (const anim of animations) {
        if (anim.playState === 'idle' || scrollBound.has(anim)) continue;
        const timing = anim.effect?.getComputedTiming?.();
        const isInfinite =
          timing?.iterations === Infinity ||
          timing?.activeDuration === Infinity;

        savedAnims.push({
          anim,
          playState: anim.playState,
          currentTime: anim.currentTime,
        });

        try {
          if (!isInfinite && anim.playState === 'running') {
            // Fast-forward finite entrance animations (fade-in / slide-up / scale-in) to their final visible frame!
            anim.finish();
          } else if (isInfinite && slidesByTranslate(anim)) {
            // A marquee frozen mid-loop shows its row shifted out of its
            // section. Its first frame is where the page lays it out.
            anim.currentTime = 0;
            anim.pause();
          } else if (clearest.has(anim)) {
            anim.pause();
            anim.currentTime = clearest.get(anim)!;
          } else {
            anim.pause();
          }
        } catch {
          // Some timeline-bound animations (e.g. ScrollTimeline) may throw on finish()/pause()
        }
      }
    } catch {
      // Ignore environments without full WAAPI support
    }
  }

  // 2. Inject CSS stylesheet to freeze CSS animations & transitions and disable smooth scrolling
  const styleEl = document.createElement('style');
  styleEl.id = 'web2figma-pause-animations';
  styleEl.setAttribute(EXTENSION_IGNORE_ATTR, 'true');
  styleEl.textContent = `
    *, *::before, *::after {
      animation-play-state: paused !important;
      transition-duration: 0s !important;
      transition-delay: 0s !important;
      scroll-behavior: auto !important;
    }
    html, body {
      scroll-behavior: auto !important;
    }
  `;
  (document.head || document.documentElement).appendChild(styleEl);

  // 3. Lock scroll-revealed elements so returning to y = 0 cannot reverse ScrollTrigger/AOS/Framer reveals
  const unlockRevealed = lockScrollRevealedElements(revealedDuringScroll);

  return () => {
    unlockRevealed();
    timelineRestores.reverse().forEach(restore => restore());
    try {
      if (styleEl.parentNode) {
        styleEl.parentNode.removeChild(styleEl);
      }
    } catch {
      // Best-effort cleanup
    }
    for (const item of savedAnims) {
      try {
        if (item.currentTime !== null) {
          item.anim.currentTime = item.currentTime;
        }
        if (item.playState === 'running') {
          item.anim.play();
        } else if (item.playState === 'paused') {
          item.anim.pause();
        }
      } catch {
        // Best-effort WAAPI restore
      }
    }
  };
}

/**
 * Waits for N `requestAnimationFrame` cycles (with bounded timeout fallback) so browser layout,
 * style recalculation, and paint stabilize before capturing bounding boxes.
 */
export async function waitForLayoutStabilization(
  signal: AbortSignal,
  frames = 2,
): Promise<void> {
  if (signal.aborted) throw new Error('CAPTURE_CANCELLED');

  const nextFrame = (): Promise<void> =>
    new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error('CAPTURE_CANCELLED'));
        return;
      }
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(safetyTimer);
        signal.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        clearTimeout(safetyTimer);
        reject(new Error('CAPTURE_CANCELLED'));
      };
      // Guard against backgrounded tabs where rAF may be throttled
      const safetyTimer = setTimeout(done, 80);
      signal.addEventListener('abort', onAbort, { once: true });

      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(() => done());
      } else {
        setTimeout(done, 1);
      }
    });

  for (let i = 0; i < Math.max(1, frames); i++) {
    await nextFrame();
  }
}

// With font-display: optional Chrome can keep painting fallback glyphs even
// after fonts.ready resolves. Figma uses the declared font, so measure with
// the loaded face during capture and restore Chrome's choice afterwards.
export async function activateOptionalFonts(): Promise<() => void> {
  const noop = () => {};
  if (!document.fonts || typeof FontFace === 'undefined' || typeof CSSFontFaceRule === 'undefined') return noop;
  const loaded = Array.from(document.fonts).filter(f => f.display === 'optional' && f.status === 'loaded');
  if (!loaded.length) return noop;
  const copies: FontFace[] = [];
  for (const sheet of document.styleSheets) {
    if (sheet.disabled) continue;
    try {
      for (const rule of sheet.cssRules) {
        if (!(rule instanceof CSSFontFaceRule)) continue;
        const style = rule.style;
        if (style.getPropertyValue('font-display') !== 'optional') continue;
        const src = style.getPropertyValue('src');
        // Never resolve a relative stylesheet URL against the document instead.
        const urls = Array.from(src.matchAll(/url\(\s*["']?([^"')]+)/gi), match => match[1]!);
        if (!urls.length || urls.some(url => !/^(https?:|data:|blob:)/i.test(url))) continue;
        const family = style.fontFamily.replace(/^["']|["']$/g, '');
        const face = loaded.find(f => f.family === family && f.weight === (style.fontWeight || 'normal') &&
          f.style === (style.fontStyle || 'normal') &&
          f.unicodeRange === (style.getPropertyValue('unicode-range') || 'U+0-10FFFF'));
        if (!face) continue;
        copies.push(new FontFace(face.family, src, {
          weight: face.weight, style: face.style, stretch: face.stretch, unicodeRange: face.unicodeRange,
          featureSettings: face.featureSettings, display: 'swap',
        }));
      }
    } catch {
      // Cross-origin stylesheets may not expose their rules.
    }
  }
  if (!copies.length) return noop;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled(copies.map(f => f.load())),
    new Promise(resolve => { timer = setTimeout(resolve, 500); }),
  ]);
  clearTimeout(timer);
  const ready = copies.filter(f => f.status === 'loaded');
  for (const face of ready) document.fonts.add(face);
  return () => { for (const face of ready) document.fonts.delete(face); };
}

/**
 * Waits for `document.fonts.ready` and currently loading/decoding visible images
 * (with bounded timeout so slow CDNs or infinite animations never stall capture).
 */
export async function waitForFontsAndImages(
  signal: AbortSignal,
  maxWaitMs = 2500,
): Promise<void> {
  if (signal.aborted) throw new Error('CAPTURE_CANCELLED');

  const tasks: Promise<unknown>[] = [];

  if (typeof document !== 'undefined' && document.fonts && document.fonts.ready) {
    tasks.push(document.fonts.ready.catch(() => {}));
  }

  const candidateImgs = Array.from(document.querySelectorAll('img')).filter(
    (img) => Boolean(img.currentSrc || img.getAttribute('src')),
  );

  for (const img of candidateImgs.slice(0, 32)) {
    if (!img.complete) {
      tasks.push(
        new Promise<void>((resolve) => {
          const done = () => resolve();
          img.addEventListener('load', done, { once: true });
          img.addEventListener('error', done, { once: true });
        }),
      );
    } else if (typeof img.decode === 'function' && img.naturalWidth > 0) {
      tasks.push(img.decode().catch(() => {}));
    }
  }

  if (tasks.length === 0) return;

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve();
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error('CAPTURE_CANCELLED'));
    };

    const timer = setTimeout(finish, maxWaitMs);
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.allSettled(tasks).then(finish);
  });
}

/**
 * Optional safe countdown delay allowing the user to trigger a hover, open dropdown, menu,
 * modal, accordion, or tab state manually without Web2Figma ever executing untrusted scripts.
 */
export async function waitForInteractiveStateDelay(
  delayMs: number,
  signal: AbortSignal,
  onTick?: (secondsLeft: number) => void,
): Promise<void> {
  if (!delayMs || delayMs <= 0) return;

  const totalSec = Math.max(1, Math.ceil(delayMs / 1000));
  for (let sec = totalSec; sec >= 1; sec--) {
    if (signal.aborted) throw new Error('CAPTURE_CANCELLED');
    onTick?.(sec);
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, 1000);
      const onAbort = () => {
        clearTimeout(t);
        reject(new Error('CAPTURE_CANCELLED'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }
}
