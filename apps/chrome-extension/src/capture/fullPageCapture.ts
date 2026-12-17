import type { CaptureOptions, CaptureWarning } from '@web2figma/shared-schema';
import type { CaptureStateMachine } from './stateMachine.js';
import { EXTENSION_IGNORE_ATTR } from './visibility.js';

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

function scrollInstant(x: number, y: number): void {
  try {
    window.scrollTo({ left: x, top: y, behavior: 'instant' as ScrollBehavior });
  } catch {
    window.scrollTo(x, y);
  }
  try {
    window.dispatchEvent(new Event('scroll'));
  } catch {
    // Ignore in restricted environments
  }
}

function injectInstantScrollOverride(): () => void {
  const styleEl = document.createElement('style');
  styleEl.id = 'web2figma-instant-scroll';
  styleEl.setAttribute(EXTENSION_IGNORE_ATTR, 'true');
  styleEl.textContent = `
    html, body {
      scroll-behavior: auto !important;
    }
  `;
  (document.head || document.documentElement).appendChild(styleEl);
  return () => {
    try {
      if (styleEl.parentNode) styleEl.parentNode.removeChild(styleEl);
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
      if (revealedSet.has(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.height < 4 || r.width < 4) continue;
      if (r.bottom < -40 || r.top > viewportH + 40) continue;
      const cs = window.getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      const op = parseFloat(cs.opacity);
      if (Number.isFinite(op) && op >= 0.8) {
        revealedSet.add(el);
        if (el.style.opacity && r.right > 0 && r.left < window.innerWidth) {
          visibleTransforms.set(el, cs.transform);
        }
      }
    }
  } catch {
    // Best-effort reveal tracking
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
): Promise<FullPagePrepResult> {
  const removeScrollOverride = injectInstantScrollOverride();
  const restoreLazyImages = promoteLazyImagesToEager();
  const revealedElements = new Set<HTMLElement>();
  const visibleTransforms = new Map<HTMLElement, string>();

  try {
    document.documentElement.style.scrollBehavior = 'auto';

    const viewportH = Math.max(320, window.innerHeight || 800);
    const stepPx = Math.max(360, Math.round(viewportH * 0.85));
    const initialDims = getFullPageDimensions();

    // Record initially visible hero elements at y = 0
    scrollInstant(0, 0);
    recordRevealedInViewport(revealedElements, viewportH, visibleTransforms);

    // Only scroll if the page actually extends below the viewport
    if (initialDims.height > viewportH + 40) {
      let currentY = 0;
      let steps = 0;
      let lastKnownHeight = initialDims.height;

      while (currentY < lastKnownHeight - viewportH && steps < options.maxScrollSteps) {
        machine.throwIfCancelled();
        steps += 1;
        currentY = Math.min(lastKnownHeight - viewportH, currentY + stepPx);
        scrollInstant(0, currentY);

        const pct = 10 + Math.round((steps / Math.max(1, options.maxScrollSteps)) * 18);
        machine.transition(
          'SCROLLING_LAZY_LOAD',
          Math.min(28, pct),
          `Loading page sections (${steps}/${options.maxScrollSteps})...`,
        );

        await sleep(options.scrollStepDelayMs, machine.signal);
        recordRevealedInViewport(revealedElements, viewportH, visibleTransforms);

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

    const finalDims = getFullPageDimensions();
    return {
      width: finalDims.width,
      height: finalDims.height,
      revealedElements,
      visibleTransforms,
      restoreLazyImages,
    };
  } catch (err) {
    restoreLazyImages();
    throw err;
  } finally {
    removeScrollOverride();
  }
}
