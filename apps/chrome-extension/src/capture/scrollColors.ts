import { EXTENSION_IGNORE_ATTR } from './visibility.js';

/**
 * Scroll-scrubbed text colour. Some pages paint each letter grey and darken it
 * while the paragraph scrolls past (Mews "Knowing your guest inside out…").
 * The scrub runs both ways, so back at the top of the page every letter is
 * grey again. Record the inline colour each element had last while the page
 * swept down, and pin it for the capture.
 */
export type ScrollColors = Map<HTMLElement, string>;

const ATTR = 'data-web2figma-scroll-color';

export function recordScrollColors(seen: ScrollColors, viewportH: number): void {
  try {
    for (const el of Array.from(document.querySelectorAll<HTMLElement>('[style*="color"]'))) {
      const value = el.style.color;
      if (!value) continue;
      if (!seen.has(el)) {
        const r = el.getBoundingClientRect();
        if (r.bottom < 0 || r.top > viewportH) continue;
      }
      seen.set(el, value);
    }
  } catch {
    // Best-effort pose tracking
  }
}

function inStuckHeader(el: Element): boolean {
  for (let up: Element | null = el; up; up = up.parentElement) {
    if (/fixed|sticky/.test(getComputedStyle(up).position)) {
      return up.getBoundingClientRect().top + window.scrollY < window.innerHeight;
    }
  }
  return false;
}

/**
 * Pins every recorded element to the last colour seen. A big scroll step can
 * meet a letter only after it darkened, so "it never changed" proves nothing.
 * A header stuck to the first screen keeps the colour it has at the top.
 */
export function settleScrollColors(colors: ScrollColors): (() => void) | undefined {
  const rules: string[] = [];
  const marked: HTMLElement[] = [];
  for (const [el, color] of colors) {
    if (!el.isConnected || inStuckHeader(el)) continue;
    el.setAttribute(ATTR, String(marked.length));
    rules.push(`[${ATTR}="${marked.length}"]{color:${color} !important}`);
    marked.push(el);
  }
  if (!marked.length) return undefined;
  // A stylesheet rule with !important outranks the inline colour that the
  // page's scroll handler may write again.
  const style = document.createElement('style');
  style.setAttribute(EXTENSION_IGNORE_ATTR, 'true');
  style.textContent = rules.join('\n');
  (document.head || document.documentElement).appendChild(style);
  return () => {
    style.remove();
    for (const el of marked) el.removeAttribute(ATTR);
  };
}
