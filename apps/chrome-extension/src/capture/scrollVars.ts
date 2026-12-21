/**
 * Scroll-driven CSS custom properties.
 *
 * Many sites write scroll progress into an inline custom property (Docker's
 * footer sets `--footer-p` from 0 to 1) and let stylesheet rules turn it into
 * transforms, opacity or clip paths. The capture traverses the page from the
 * top, where such a section is still in its "before" state. Keep the values
 * each element had when it was most fully on screen during the sweep.
 */
export interface ScrollVarPose {
  /** The values seen when the element was most visible. */
  values: Record<string, string>;
  /** The share of the element (or of the viewport, for tall ones) on screen then. */
  visible: number;
  /** True once any of its values changed during the sweep. */
  changed: boolean;
}

const MAX_ELEMENTS = 200;

function inlineVars(el: HTMLElement): Record<string, string> | undefined {
  let found: Record<string, string> | undefined;
  for (let i = 0; i < el.style.length; i++) {
    const name = el.style.item(i);
    if (!name.startsWith('--')) continue;
    (found ??= {})[name] = el.style.getPropertyValue(name).trim();
  }
  return found;
}

/** Share of a box on screen, relative to the part of it that could fit. */
export function visibleShare(top: number, bottom: number, viewportH: number): number {
  const height = bottom - top;
  if (height <= 0) return 0;
  const overlap = Math.min(bottom, viewportH) - Math.max(top, 0);
  return Math.max(0, overlap) / Math.min(height, viewportH);
}

/** Merges one sample. The first sample with the best view wins ties. */
export function mergeScrollVarSample(known: ScrollVarPose | undefined,
  values: Record<string, string>, visible: number): ScrollVarPose {
  if (!known) return { values, visible, changed: false };
  const changed = known.changed || Object.keys({ ...known.values, ...values })
    .some(name => known.values[name] !== values[name]);
  if (visible > known.visible + 0.01) return { values, visible, changed };
  return { ...known, changed };
}

export function recordScrollVars(seen: Map<HTMLElement, ScrollVarPose>, viewportH: number): void {
  try {
    for (const el of Array.from(document.querySelectorAll<HTMLElement>('[style*="--"]'))) {
      if (!seen.has(el) && seen.size >= MAX_ELEMENTS) continue;
      const values = inlineVars(el);
      if (!values) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 4 || r.height < 4) continue;
      seen.set(el, mergeScrollVarSample(seen.get(el), values, visibleShare(r.top, r.bottom, viewportH)));
    }
  } catch {
    // Best-effort pose tracking
  }
}

/**
 * Pins the recorded values with an `!important` rule, so the page's own
 * scroll handler cannot write the top-of-page values back during the capture,
 * and finishes the transitions this starts.
 */
export function settleScrollVars(poses: ReadonlyMap<HTMLElement, ScrollVarPose>): (() => void) | undefined {
  const rules: string[] = [];
  const marked: HTMLElement[] = [];
  for (const [el, pose] of poses) {
    if (!pose.changed || !el.isConnected || pose.visible <= 0) continue;
    const current = inlineVars(el) ?? {};
    const declarations = Object.entries(pose.values)
      .filter(([name, value]) => current[name] !== value && /^[\w\s.,%()+\-*/#]*$/.test(value))
      .map(([name, value]) => `${name}: ${value} !important;`);
    if (!declarations.length) continue;
    el.setAttribute('data-web2figma-sv', String(marked.length));
    rules.push(`[data-web2figma-sv="${marked.length}"] { ${declarations.join(' ')} }`);
    marked.push(el);
  }
  if (!marked.length) return undefined;
  const style = document.createElement('style');
  style.setAttribute('data-web2figma', 'scroll-vars');
  style.textContent = rules.join('\n');
  (document.head ?? document.documentElement).appendChild(style);
  try {
    for (const el of marked) void getComputedStyle(el).transform;
    for (const animation of document.getAnimations()) {
      const target = (animation.effect as KeyframeEffect | null)?.target;
      if (animation instanceof CSSTransition && target && marked.some(el => el.contains(target))) {
        animation.finish();
      }
    }
  } catch {
    // Transitions settle on their own
  }
  return () => {
    style.remove();
    for (const el of marked) el.removeAttribute('data-web2figma-sv');
  };
}
