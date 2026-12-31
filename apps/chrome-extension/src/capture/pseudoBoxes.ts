import { EXTENSION_IGNORE_ATTR } from './visibility.js';

type Side = 'before' | 'after';

/** Where the browser paints a pseudo-element, from the top left corner of its element. */
export interface PseudoBox { centreX: number; centreY: number; width: number; height: number }
export type PseudoBoxes = Map<Element, Partial<Record<Side, PseudoBox>>>;

const PROBE = 'data-figmafy-probe';
const LIMIT = 3000;
// Elements whose children are not laid out as ordinary content.
const NO_CHILDREN = /^(input|textarea|select|img|br|video|audio|canvas|iframe|object|embed|details|progress|meter)$/;
const SIDES = ['top', 'right', 'bottom', 'left'];
const LAYOUT_PROPERTIES = [
  'display', 'position', 'float', 'clear', 'box-sizing', ...SIDES,
  'width', 'height', 'min-width', 'min-height', 'max-width', 'max-height', 'aspect-ratio',
  ...SIDES.flatMap(side => [`margin-${side}`, `padding-${side}`, `border-${side}-style`, `border-${side}-width`]),
  'font-family', 'font-size', 'font-weight', 'font-style', 'font-stretch', 'font-variant', 'font-feature-settings',
  'line-height', 'letter-spacing', 'word-spacing', 'text-indent', 'text-transform', 'text-align', 'white-space',
  'direction', 'writing-mode', 'vertical-align', 'overflow-x', 'overflow-y', 'contain',
  'order', 'align-self', 'justify-self', 'grid-row-start', 'grid-row-end', 'grid-column-start', 'grid-column-end',
  'flex-direction', 'align-items', 'justify-content',
  'transform', 'transform-origin', 'translate', 'scale', 'rotate',
];

function paints(style: CSSStyleDeclaration, text: string): boolean {
  return Boolean(text.trim()) || !/^(transparent|rgba\(0, 0, 0, 0\)|)$/.test(style.backgroundColor) ||
    !/^(none|)$/.test(style.backgroundImage) ||
    SIDES.some(side => parseFloat(style.getPropertyValue(`border-${side}-width`)) > 0);
}

/**
 * Measures the ::before and ::after boxes inside `root`. The DOM gives them no
 * rectangle, and working it out from their CSS misplaced menu arrows and font
 * icons (centred by auto margins, by a positioned ancestor, by the line). A
 * stand-in element with the same layout styles takes each one's place for a
 * single synchronous layout, so nothing of it is ever painted. An element that
 * changes size meanwhile is left out, and its position is worked out from CSS.
 */
export function measurePseudoBoxes(root: Element,
  textOf: (el: Element, side: Side, style: CSSStyleDeclaration) => string | null): PseudoBoxes {
  const boxes: PseudoBoxes = new Map();
  const found: Array<{ el: Element; side: Side; probe: HTMLElement; host: DOMRect }> = [];
  for (const el of [root, ...Array.from(root.querySelectorAll('*'))]) {
    if (found.length >= LIMIT) break;
    if (!(el instanceof HTMLElement) || NO_CHILDREN.test(el.localName) || el.shadowRoot || el.closest(`[${EXTENSION_IGNORE_ATTR}]`)) continue;
    for (const side of ['before', 'after'] as const) {
      const style = getComputedStyle(el, `::${side}`);
      if (/^(none|normal|)$/.test(style.content) || /^(none|contents)$/.test(style.display) || style.visibility !== 'visible') continue;
      const text = textOf(el, side, style);
      if (text === null || !paints(style, text)) continue;
      const probe = document.createElement('figmafy-probe');
      probe.setAttribute(EXTENSION_IGNORE_ATTR, 'true');
      probe.textContent = text;
      // Its used width already holds what a flex row gave it.
      probe.style.cssText = 'all:unset!important;' + LAYOUT_PROPERTIES
        .map(name => `${name}:${style.getPropertyValue(name)}!important;`).join('') +
        'flex:0 0 auto!important;animation:none!important;transition:none!important;';
      found.push({ el, side, probe, host: el.getBoundingClientRect() });
    }
  }
  if (!found.length) return boxes;

  // Out of the flow, not `content: none`: that would restart its animations.
  const sheet = document.createElement('style');
  sheet.setAttribute(EXTENSION_IGNORE_ATTR, 'true');
  sheet.textContent = ['before', 'after'].map(side =>
    `[${PROBE}~="${side}"]:not(#_):not(#_)::${side}{position:fixed!important}`).join('');
  try {
    (document.head || document.documentElement).append(sheet);
    for (const { el, side, probe } of found) {
      el.setAttribute(PROBE, `${el.getAttribute(PROBE) ?? ''} ${side}`.trim());
      if (side === 'before') el.prepend(probe);
      else el.append(probe);
    }
    for (const { el, side, probe, host } of found) {
      const now = el.getBoundingClientRect();
      const box = probe.getBoundingClientRect();
      if ((!box.width && !box.height) || Math.abs(now.width - host.width) > 0.5 || Math.abs(now.height - host.height) > 0.5 ||
          getComputedStyle(el, `::${side}`).position !== 'fixed') continue;
      boxes.set(el, { ...boxes.get(el), [side]: {
        centreX: box.left + box.width / 2 - now.left, centreY: box.top + box.height / 2 - now.top,
        width: box.width, height: box.height,
      } });
    }
  } finally {
    for (const { el, probe } of found) {
      probe.remove();
      el.removeAttribute(PROBE);
    }
    sheet.remove();
  }
  return boxes;
}
