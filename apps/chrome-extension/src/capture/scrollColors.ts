import { EXTENSION_IGNORE_ATTR } from './visibility.js';

/**
 * Scroll-scrubbed text colour. Some pages paint each letter grey and darken it
 * while the paragraph scrolls past (Mews "Knowing your guest inside out…").
 * The scrub runs both ways, so back at the top of the page every letter is
 * grey again. Record the inline colour each element had last while the page
 * swept down, and pin the changed ones to it for the capture.
 */
export interface ScrollColorPose {
  first: string;
  last: string;
}

const ATTR = 'data-web2figma-scroll-color';

export function recordScrollColors(seen: Map<HTMLElement, ScrollColorPose>, viewportH: number): void {
  try {
    for (const el of Array.from(document.querySelectorAll<HTMLElement>('[style*="color"]'))) {
      const value = el.style.color;
      if (!value) continue;
      const known = seen.get(el);
      if (known) {
        known.last = value;
        continue;
      }
      const r = el.getBoundingClientRect();
      if (r.bottom < 0 || r.top > viewportH) continue;
      seen.set(el, { first: value, last: value });
    }
  } catch {
    // Best-effort pose tracking
  }
}

/** Pins every recorded element whose colour changed to the last colour seen. */
export function settleScrollColors(poses: ReadonlyMap<HTMLElement, ScrollColorPose>): (() => void) | undefined {
  const rules: string[] = [];
  const marked: HTMLElement[] = [];
  for (const [el, pose] of poses) {
    if (pose.first === pose.last || !el.isConnected || !CSS.supports('color', pose.last)) continue;
    el.setAttribute(ATTR, String(marked.length));
    rules.push(`[${ATTR}="${marked.length}"]{color:${pose.last} !important}`);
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
