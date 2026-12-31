import type { AssetRegistry } from '@web2figma/asset-manager';
import { parseCssColor } from '@web2figma/converter';
import {
  sanitizeText,
  sanitizeUrl,
  type CaptureOptions,
  type CaptureStats,
  type CaptureWarning,
  type RawElementNode,
} from '@web2figma/shared-schema';
import {
  extractAllBackgroundImageAssets,
  extractBackgroundImageAsset,
  extractCanvasElement,
  extractImageElement,
  extractInlineSvg,
  extractVideoPosterElement,
  imageFilter,
  isBlankCanvas,
} from '../assets/mediaExtractor.js';
import type { CaptureStateMachine } from './stateMachine.js';
import { clipShapesOf, passRingOn } from './cssMask.js';
import { readMaskIcon } from './maskIcons.js';
import { svgNeedsPixels } from './svgPixels.js';
import { rotationOf, type UprightPage } from './rotations.js';
import {
  ComputedStyleCache,
  extractGeometry,
  extractLayoutStyles,
  extractTypography,
  inheritedDecoration,
  extractVisualStyles,
  parsePseudoContent,
  px,
} from './styleExtractor.js';
import {
  intersectsViewport,
  isElementHidden,
  isPlacedOutside,
  paintsPastClip,
  isExtensionUiElement,
  isIgnoredTag,
} from './visibility.js';
import { measurePseudoBoxes, type PseudoBox } from './pseudoBoxes.js';

export interface TraversalResult {
  root: RawElementNode;
  embeds: Map<HTMLIFrameElement, RawElementNode>;
  /** Inline SVGs that Figma cannot draw from markup (masks, filters, HTML). */
  pixelSvgs: Map<SVGSVGElement, RawElementNode>;
  stats: CaptureStats;
  fontsDetected: string[];
}

function yieldToMainThread(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function maskIconOf(style: CSSStyleDeclaration, width: number, height: number) {
  const maskIcon = readMaskIcon(style, width, height);
  return maskIcon ? { maskIcon } : {};
}

const noBorder = { width: 0, style: 'none', color: 'transparent' };

/** Document-space box around the painted children of a box-less element. */
export function unionGeometry(children: RawElementNode[]) {
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  const viewportX = children[0] ? children[0].geometry.x - children[0].geometry.left : 0;
  const viewportY = children[0] ? children[0].geometry.y - children[0].geometry.top : 0;
  for (const { geometry: g } of children) {
    if (!(g.width > 0 || g.height > 0)) continue;
    left = Math.min(left, g.x);
    top = Math.min(top, g.y);
    right = Math.max(right, g.x + g.width);
    bottom = Math.max(bottom, g.y + g.height);
  }
  if (!Number.isFinite(left)) return undefined;
  const round = (v: number) => Number(v.toFixed(2));
  return {
    x: round(left), y: round(top), width: round(right - left), height: round(bottom - top),
    left: round(left - viewportX), top: round(top - viewportY),
    right: round(right - viewportX), bottom: round(bottom - viewportY),
  };
}

function textScale(style: CSSStyleDeclaration) {
  let scale = 1;
  if (style.transform?.startsWith('matrix(')) {
    const [a, b, c, d] = style.transform.slice(7, -1).split(',').map(Number);
    const sx = Math.hypot(a!, b!), sy = Math.hypot(c!, d!);
    if (Math.abs(sx - sy) < 0.001) scale = sy;
  }
  if (style.scale && style.scale !== 'none') {
    const [x, y = x] = style.scale.split(/\s+/).map(Number);
    if (x === y) scale *= Math.abs(x!);
  }
  return scale > 0 && Number.isFinite(scale) ? scale : 1;
}

/**
 * How a pseudo-element's own transform paints its box: scale about the
 * transform origin, then translate. Hover effects keep a line or badge at
 * `scaleX(0)` (or `scale: 0`) until hovered; such a box paints nothing.
 */
export function pseudoPaint(style: Pick<CSSStyleDeclaration, 'transform' | 'transformOrigin' | 'scale' | 'translate'>) {
  let sx = 1, sy = 1, tx = 0, ty = 0, shareX = 0, shareY = 0, turned = false;
  const t = style.transform ?? 'none';
  const m = /^matrix(3d)?\(([^)]*)\)$/.exec(t.trim());
  if (m) {
    const v = m[2]!.split(',').map(Number);
    const [a, b, c, d, e, f] = m[1] ? [v[0], v[1], v[4], v[5], v[12], v[13]] : v;
    if (Math.abs(a! * d! - b! * c!) < 1e-4) return { hidden: true, sx: 0, sy: 0, tx: 0, ty: 0, ox: 0, oy: 0, turned, shareX: 0, shareY: 0 };
    turned = Math.abs(b!) > 1e-3 || Math.abs(c!) > 1e-3;
    if (!turned) { sx = a!; sy = d!; }
    tx = e ?? 0; ty = f ?? 0;
  }
  if (style.scale && style.scale !== 'none') {
    const [x, y = x] = style.scale.split(/\s+/).map(v => v.endsWith('%') ? parseFloat(v) / 100 : Number(v));
    sx *= x ?? 1; sy *= y ?? 1;
  }
  if (style.translate && style.translate !== 'none') {
    const [x = '0', y = '0'] = style.translate.split(/\s+/);
    // Tailwind 4 centres with `translate: -50% -50%`, a share of the box's own size.
    if (x.endsWith('px')) tx += parseFloat(x); else if (x.endsWith('%')) shareX = parseFloat(x) / 100;
    if (y.endsWith('px')) ty += parseFloat(y); else if (y.endsWith('%')) shareY = parseFloat(y) / 100;
  }
  const [ox = 0, oy = 0] = (style.transformOrigin ?? '').split(/\s+/).map(v => parseFloat(v) || 0);
  const hidden = !(Math.abs(sx) > 0.01 && Math.abs(sy) > 0.01);
  return { hidden, sx: Math.abs(sx), sy: Math.abs(sy), tx, ty, ox, oy, turned, ...((shareX || shareY) && { shareX, shareY }) };
}

function getDirectTextNodes(el: Element): Text[] {
  const textNodes: Text[] = [];
  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      const val = child.textContent?.trim();
      if (val && val.length > 0) {
        textNodes.push(child as Text);
      }
    }
  }
  return textNodes;
}

// Locate soft wraps without changing the source string or measuring every glyph.
// One rect per line excludes bidi fragments and more complex shaping cases.
/**
 * One run of text that renders as a single string: a Text node, or adjacent
 * Text nodes split only by comments (React writes `flights<!-- -->.`).
 */
interface TextSpan {
  data: string;
  length: number;
  /** Sets a range over [start, end) of the joined string. */
  select(range: Range, start: number, end: number): void;
}

function textSpan(nodes: Text[]): TextSpan {
  const data = nodes.map(n => n.data).join('');
  const point = (offset: number): [Text, number] => {
    for (const node of nodes) {
      if (offset <= node.length) return [node, offset];
      offset -= node.length;
    }
    const last = nodes[nodes.length - 1]!;
    return [last, last.length];
  };
  return {
    data,
    length: data.length,
    select(range, start, end) {
      range.setStart(...point(start));
      range.setEnd(...point(end));
    },
  };
}

/** The part of a text the browser shows before it draws "…", and the width of that sign. */
export interface EllipsisCut {
  text: string;
  sign: number;
}

/**
 * `text-overflow: ellipsis` and `-webkit-line-clamp` leave the whole text in
 * the page and only draw its start. Finds how much of this text is drawn.
 * An empty text means all of it lies past the cut.
 */
export function ellipsisCut(span: TextSpan, parent: Element | null, scale = 1): EllipsisCut | undefined {
  const range = document.createRange();
  if (!parent || typeof range.getClientRects !== 'function') return undefined;
  const rectAt = (index: number): DOMRect | undefined => {
    for (let i = index; i >= 0; i--) {
      span.select(range, i, i + 1);
      const rects = range.getClientRects();
      const rect = rects[rects.length - 1];
      if (rect && rect.width > 0) return rect;
    }
    return undefined;
  };
  let block = false;
  for (let box: Element | null = parent, depth = 0; box && depth < 5; box = box.parentElement, depth++) {
    const style = getComputedStyle(box);
    const clamp = Number(style.webkitLineClamp) > 0 && style.overflowY !== 'visible' && box.scrollHeight > box.clientHeight + 1;
    // Only the box that holds the line cuts it; a clamp also counts the lines of blocks inside it.
    const oneLine = !clamp && !block && (style.textOverflow || '').includes('ellipsis') && style.overflowX !== 'visible' &&
      box.scrollWidth > box.clientWidth;
    if (clamp || oneLine) {
      if (style.direction === 'rtl') return undefined;
      const rect = box.getBoundingClientRect();
      const right = rect.right - (px(style.paddingRight) + px(style.borderRightWidth)) * scale;
      const bottom = rect.bottom - (px(style.paddingBottom) + px(style.borderBottomWidth)) * scale;
      const end = span.data.trimEnd().length;
      const middle = (r: DOMRect) => (r.top + r.bottom) / 2;
      const last = end ? rectAt(end - 1) : undefined;
      if (!last || (clamp ? middle(last) <= bottom : last.right <= right + 0.5)) return undefined;
      const sign = (measurePseudoText('…', getComputedStyle(parent)) ?? 0) * scale;
      const lineHeight = (parseFloat(style.lineHeight) || px(style.fontSize) * 1.2) * scale;
      const fits = (count: number) => {
        const r = count ? rectAt(count - 1) : rectAt(0);
        if (!r) return count === 0;
        const edge = count ? r.right : r.left;
        if (!clamp) return edge + sign <= right + 0.5;
        return middle(r) <= bottom && (middle(r) <= bottom - lineHeight || edge + sign <= right + 0.5);
      };
      const start = rectAt(span.data.length - span.data.trimStart().length);
      if (!start || (clamp ? middle(start) > bottom : start.left >= right)) return { text: '', sign: 0 };
      let lo = 0, hi = end;
      while (lo < hi) {
        const mid = (lo + hi + 1) >>> 1;
        if (fits(mid)) lo = mid;
        else hi = mid - 1;
      }
      // Never split a surrogate pair, such as an emoji.
      if (/[\uD800-\uDBFF]/.test(span.data[lo - 1] ?? '')) lo--;
      return { text: span.data.slice(0, lo).trimEnd(), sign };
    }
    block ||= !/^(inline|contents)$/.test(style.display);
  }
  return undefined;
}

/** The start of a text, as a text of its own. */
function spanStart(span: TextSpan, length: number): TextSpan {
  return { data: span.data.slice(0, length), length, select: (range, start, end) => span.select(range, start, Math.min(end, length)) };
}

function measureLines(text: TextSpan, rects: DOMRect[], origin?: number) {
  if (!rects.length || rects.length > 64 || text.length > 8192 ||
      rects.some((r, i) => i && r.top <= rects[i - 1]!.top + 2)) return undefined;
  const range = document.createRange();
  const line = (start: number, rect: DOMRect) => ({
    start, width: Number(rect.width.toFixed(2)), left: rect.left + window.scrollX, top: rect.top + window.scrollY, height: rect.height,
    ...(origin !== undefined && { x: Number((rect.left - origin).toFixed(2)) }),
  });
  const lines = [line(0, rects[0]!)];
  let offset = 0;
  for (const rect of rects.slice(1)) {
    let lo = offset + 1;
    let hi = text.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      text.select(range, mid, mid + 1);
      if (range.getBoundingClientRect().top < rect.top - 1) lo = mid + 1;
      else hi = mid;
    }
    if (lo >= text.length) return undefined;
    offset = lo;
    const start = text.data.slice(0, lo).trimStart().replace(/\s+/g, ' ').length;
    if (start <= lines[lines.length - 1]!.start) return undefined;
    lines.push(line(start, rect));
  }
  return lines;
}

/** How far vertical writing turns its letters. Undefined where they stand upright: horizontal, or Chinese and Japanese. */
export function sidewaysTurn(style: Pick<CSSStyleDeclaration, 'writingMode' | 'textOrientation'>, text: string): 90 | -90 | undefined {
  if (!/^(vertical|sideways)-/.test(style.writingMode ?? '')) return undefined;
  // shortcut: upright letters stay one horizontal text, stack them when a site needs it.
  if (style.writingMode.startsWith('vertical') && (style.textOrientation === 'upright' ||
      /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(text))) return undefined;
  return style.writingMode === 'sideways-lr' ? -90 : 90;
}

/** The upright box, around the same centre, of text that vertical writing lays on its side. */
function sidewaysBox(node: Text, style: CSSStyleDeclaration, scale: number): { rect: DOMRect; lineCount: number } | undefined {
  const range = document.createRange();
  const value = node.data;
  range.setStart(node, value.length - value.trimStart().length);
  range.setEnd(node, value.trimEnd().length);
  const box = range.getBoundingClientRect();
  if (box.width < 0.5 || box.height < 0.5) return undefined;
  const columns: number[] = [];
  for (const { left, width, height } of Array.from(range.getClientRects())) {
    if (width >= 0.5 && height >= 0.5 && !columns.some(x => Math.abs(x - left) < 3)) columns.push(left);
  }
  const lineCount = Math.max(1, columns.length);
  const height = parseFloat(style.lineHeight) * scale * lineCount || box.width;
  return { lineCount, rect: new DOMRect(box.left + (box.width - box.height) / 2, box.top + (box.height - height) / 2, box.height, height) };
}

function measureTextNodeMetrics(
  textNode: Text | TextSpan,
  parentRect: DOMRect,
  style: CSSStyleDeclaration,
  scale = 1,
): { rect: DOMRect; lines?: ReturnType<typeof measureLines>; lineCount?: number; firstLineIndentPx?: number; firstLeft?: number; cut?: EllipsisCut; isMeasuredFromRange: boolean } | null {
  try {
    const range = document.createRange();
    let span = textNode instanceof Text ? textSpan([textNode]) : textNode;
    span.select(range, 0, 0);
    const cut = ellipsisCut(span, range.startContainer.parentElement, scale);
    if (cut) {
      if (!cut.text.trim()) return { rect: parentRect, cut, isMeasuredFromRange: false };
      span = spanStart(span, cut.text.length);
    }
    // The exported string is trimmed. Exclude separator spaces from the
    // range too, so a preceding bold span retains its gap.
    const value = span.data;
    span.select(range, value.length - value.trimStart().length, value.trimEnd().length);
    const rect = range.getBoundingClientRect();
    let lineCount: number | undefined;
    let lines: ReturnType<typeof measureLines>;
    let firstLineIndentPx: number | undefined;
    let firstLeft: number | undefined;
    if (typeof range.getClientRects === 'function') {
      const clientRects = Array.from(range.getClientRects()).filter(
        (r) => r.width >= 0.5 && r.height >= 0.5,
      );
      if (clientRects.length > 0) {
        // Group client rects by distinct vertical lines (tolerance 3px)
        const lineTops: number[] = [];
        for (const r of clientRects) {
          if (!lineTops.some((t) => Math.abs(t - r.top) < 3)) {
            lineTops.push(r.top);
          }
        }
        lineCount = Math.max(1, lineTops.length);
        // Text split over several nodes (`flights<!-- -->.`) gives one rect
        // per node on a line. Join those into one rect per line.
        const lineRects = lineTops.map((top) => {
          const parts = clientRects.filter((r) => Math.abs(r.top - top) < 3);
          const left = Math.min(...parts.map((r) => r.left));
          const right = Math.max(...parts.map((r) => r.right));
          return new DOMRect(left, parts[0]!.top, right - left, parts[0]!.height);
        });
        // Right-to-left text next to numbers gives several rects on a line too.
        // Columns do not: there a later rect sits higher than an earlier one.
        if (clientRects.every((r, i) => !i || r.top > clientRects[i - 1]!.top - 3)) {
          lines = measureLines(span, lineRects, style.display === 'inline' ? rect.left : undefined);
        }

        firstLeft = lineRects[0]!.left;
        // The browser's ellipsis takes room on the last line.
        const tail = lines?.[lines.length - 1];
        if (cut && tail) tail.width = Number((tail.width + cut.sign).toFixed(2));

        // CRITICAL FIX (Mixed-inline multi-line text overlap):
        // When a wrapped #text node starts mid-line right after an inline <span> (e.g. gradient span in <h1>),
        // clientRects[0].left is much farther right than union rect.left (where line 2 starts).
        // Recording `firstLineIndentPx = clientRects[0].left - rect.left` maps cleanly to Figma `paragraphIndent`!
        if (lineCount > 1 && clientRects[0]) {
          const indent = clientRects[0].left - rect.left;
          if (indent >= 4) {
            firstLineIndentPx = Number(indent.toFixed(2));
          }
        }
      }
    }
    if (rect.width >= 0.5 && rect.height >= 0.5) {
      // A Range measures glyphs, whereas a Figma text box starts at the line box.
      // Center the browser glyphs within their CSS line height (including negative leading).
      const lineHeight = parseFloat(style.lineHeight) * scale;
      if (lineCount && lineHeight > 0 && style.lineHeight.endsWith('px')) {
        const height = lineHeight * lineCount;
        const lineBox = new DOMRect(rect.left, rect.top + (rect.height - height) / 2,
          rect.width + (cut && lineCount === 1 ? cut.sign : 0), height);
        return { rect: lineBox, lines, lineCount, firstLineIndentPx, firstLeft, cut, isMeasuredFromRange: true };
      }
      const shown = cut && lineCount === 1 ? new DOMRect(rect.left, rect.top, rect.width + cut.sign, rect.height) : rect;
      return { rect: shown, lines, lineCount, firstLineIndentPx, firstLeft, cut, isMeasuredFromRange: true };
    }
  } catch {
    // Fall through to safe parent content box fallback
  }

  // Fallback: NEVER silently discard visible direct text when Range.getBoundingClientRect() returns 0x0
  if (parentRect.width >= 1 && parentRect.height >= 1) {
    const padL = px(style.paddingLeft) + px(style.borderLeftWidth);
    const padR = px(style.paddingRight) + px(style.borderRightWidth);
    const padT = px(style.paddingTop) + px(style.borderTopWidth);
    const padB = px(style.paddingBottom) + px(style.borderBottomWidth);
    const fallbackW = Math.max(1, parentRect.width - padL - padR);
    const fallbackH = Math.max(1, parentRect.height - padT - padB);
    return {
      rect: {
        x: parentRect.left + padL,
        y: parentRect.top + padT,
        left: parentRect.left + padL,
        top: parentRect.top + padT,
        right: parentRect.left + padL + fallbackW,
        bottom: parentRect.top + padT + fallbackH,
        width: fallbackW,
        height: fallbackH,
        toJSON: () => ({}),
      } as DOMRect,
      lineCount: undefined,
      isMeasuredFromRange: false,
    };
  }

  return null;
}

/**
 * Extracts a snapshot of visible text inside an interactive element (button/link)
 * while excluding hidden elements, sr-only spans, and SVG internal <title> tags.
 */
function extractVisibleInteractiveText(
  el: Element,
  styleCache: ComputedStyleCache,
): string {
  const parts: string[] = [];
  const collect = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      const parent = node.parentElement;
      if (parent) {
        const style = styleCache.get(parent);
        const color = style.getPropertyValue('-webkit-text-fill-color') || style.color;
        if (parseCssColor(color)?.a === 0 && !style.backgroundClip?.includes('text') &&
            !(parseFloat(style.getPropertyValue('-webkit-text-stroke-width')) > 0) &&
            (!style.textShadow || style.textShadow === 'none')) return;
      }
      const t = (node.textContent ?? '').replace(/\s+/g, ' ').trim();
      if (t) parts.push(t);
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const childEl = node as Element;
    const tag = childEl.tagName.toLowerCase();
    if (tag === 'svg' || isIgnoredTag(tag) || isExtensionUiElement(childEl)) return;
    const st = styleCache.get(childEl);
    const r = childEl.getBoundingClientRect();
    if (isElementHidden(childEl, st, r)) return;
    for (const c of Array.from(childEl.childNodes)) collect(c);
  };
  for (const c of Array.from(el.childNodes)) collect(c);
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

let measureCanvas: CanvasRenderingContext2D | null | undefined;

/** Width of pseudo-element text in its own font. */
function measurePseudoText(text: string, style: CSSStyleDeclaration): number | undefined {
  measureCanvas ??= document.createElement('canvas').getContext('2d');
  if (!measureCanvas) return undefined;
  measureCanvas.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  const spacing = px(style.letterSpacing) * [...text].length;
  const width = measureCanvas.measureText(text).width + spacing;
  return width > 0 ? width : undefined;
}

const ROMAN: Array<[number, string]> = [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'],
  [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']];

function alpha(n: number): string {
  let out = '';
  for (let v = n; v > 0; v = Math.floor((v - 1) / 26)) out = String.fromCharCode(97 + ((v - 1) % 26)) + out;
  return out;
}

/** The list item's number, as CSS counts it (start, reversed and value). */
function listOrdinal(li: Element): number {
  const list = li.parentElement;
  const items = list ? Array.from(list.children).filter(c => getComputedStyle(c).display === 'list-item') : [li];
  const reversed = list?.localName === 'ol' && list.hasAttribute('reversed');
  const startAttr = list?.localName === 'ol' ? Number(list.getAttribute('start')) : NaN;
  let n = Number.isFinite(startAttr) && list?.hasAttribute('start') ? startAttr : reversed ? items.length : 1;
  for (const item of items) {
    const value = Number(item.getAttribute('value'));
    if (item.hasAttribute('value') && Number.isFinite(value)) n = value;
    if (item === li) return n;
    n += reversed ? -1 : 1;
  }
  return n;
}

/** Marker text for a list-style-type, with its trailing separator. */
export function listMarkerText(type: string, ordinal: number): string | undefined {
  const t = type.trim().toLowerCase();
  if (!t || t === 'none') return undefined;
  if (/^["']/.test(t)) return parsePseudoContent(type) ?? undefined;
  switch (t) {
    case 'disc': return '\u2022 ';
    case 'circle': return '\u25e6 ';
    case 'square': return '\u25aa ';
    case 'disclosure-closed': return '\u25b8 ';
    case 'disclosure-open': return '\u25be ';
    case 'decimal-leading-zero': return `${ordinal < 10 && ordinal >= 0 ? '0' : ''}${ordinal}. `;
    case 'lower-alpha': case 'lower-latin': return `${alpha(ordinal)}. `;
    case 'upper-alpha': case 'upper-latin': return `${alpha(ordinal).toUpperCase()}. `;
    case 'lower-roman': case 'upper-roman': {
      let v = ordinal;
      let out = '';
      for (const [value, letters] of ROMAN) while (v >= value) { out += letters; v -= value; }
      return `${t === 'upper-roman' ? out.toUpperCase() : out}. `;
    }
    default: return `${ordinal}. `;
  }
}

/**
 * The bullet or number of a `display: list-item` element. Browsers paint it
 * outside the box by default, so it is not part of any text range.
 */
function createMarkerNode(el: Element, parentId: string, rect: DOMRect, style: CSSStyleDeclaration,
  styleCache: ComputedStyleCache, scrollX: number, scrollY: number, detectedFonts: Set<string>): RawElementNode | null {
  if (style.display !== 'list-item' || (style.listStyleImage && style.listStyleImage !== 'none')) return null;
  const mStyle = styleCache.getPseudo(el, '::marker') ?? style;
  const content = mStyle.content && mStyle.content !== 'normal' ? parsePseudoContent(mStyle.content) : undefined;
  const text = content ?? listMarkerText(style.listStyleType, listOrdinal(el));
  if (!text?.trim()) return null;
  const width = measurePseudoText(text, mStyle) ?? px(mStyle.fontSize) * 0.6 * text.length;
  const contentLeft = rect.left + px(style.borderLeftWidth) + px(style.paddingLeft);
  const range = document.createRange();
  range.selectNodeContents(el);
  const first = Array.from(range.getClientRects()).find(r => r.width > 0 && r.height > 0);
  const lineHeight = parseFloat(mStyle.lineHeight) || px(mStyle.fontSize) * 1.2;
  const top = first ? first.top + (first.height - lineHeight) / 2 : rect.top + px(style.paddingTop) + px(style.borderTopWidth);
  const left = style.listStylePosition === 'inside' ? contentLeft : contentLeft - width;
  const box = new DOMRect(left, top, width, lineHeight);
  return {
    id: `${parentId}-marker`,
    tag: el.tagName.toLowerCase(),
    classNames: [],
    isPseudo: 'marker',
    isTextLeaf: true,
    text: sanitizeText(text.trimEnd()),
    // Out of flow, so a flex or grid list does not lay it out as an item.
    geometry: { ...extractGeometry(box, mStyle, scrollX, scrollY), position: 'absolute' },
    typography: { ...extractTypography(mStyle, detectedFonts), whiteSpace: 'nowrap' },
    visual: { ...extractVisualStyles(style), backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none',
      boxShadow: 'none', opacity: 1,
      borderTop: { width: 0, style: 'none', color: 'transparent' },
      borderRight: { width: 0, style: 'none', color: 'transparent' },
      borderBottom: { width: 0, style: 'none', color: 'transparent' },
      borderLeft: { width: 0, style: 'none', color: 'transparent' } },
    layout: { ...extractLayoutStyles(mStyle), display: 'inline' },
    children: [],
  };
}

/** The rect of the first or last rendered character of an element's text. */
function textEdge(el: Element, side: 'before' | 'after'): DOMRect | undefined {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let first: Text | undefined;
  let last: Text | undefined;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!(node as Text).data.trim()) continue;
    first ??= node as Text;
    last = node as Text;
  }
  const node = side === 'before' ? first : last;
  if (!node) return undefined;
  const data = node.data;
  const index = side === 'before' ? data.length - data.trimStart().length : data.trimEnd().length - 1;
  if (index < 0) return undefined;
  const range = document.createRange();
  range.setStart(node, index);
  range.setEnd(node, index + 1);
  const rect = range.getClientRects()[0];
  return rect && rect.height > 0 ? rect : undefined;
}

/**
 * A block pseudo-element beside text (the rule under a heading, the bar over a
 * paragraph) is the first or last box of its element, moved by its margins.
 * shortcut: an ::after in an element taller than its content is placed at the
 * bottom; measure the content's end if a site needs it.
 */
export function blockPseudoOrigin(el: Element, pseudo: 'before' | 'after', rect: DOMRect,
  parent: CSSStyleDeclaration, style: CSSStyleDeclaration, height: number): { left: number; top: number } {
  const inset = (side: 'Top' | 'Bottom') => px(parent[`padding${side}`]) + px(parent[`border${side}Width`]);
  // Without padding, a border or a formatting context of its own, the element's
  // edge margin collapses out of it and does not move the pseudo-element inside.
  const contained = /flow-root|inline-block|table/.test(parent.display) || !/^(visible|)$/.test(parent.overflowY || '') ||
    /absolute|fixed/.test(parent.position) || (parent.float || 'none') !== 'none' ||
    (el.parentElement ? /flex|grid/.test(getComputedStyle(el.parentElement).display) : false);
  const margin = (side: 'Top' | 'Bottom') => inset(side) > 0 || contained ? px(style[`margin${side}`]) : 0;
  const relative = style.position === 'relative';
  return {
    left: rect.left + px(parent.paddingLeft) + px(parent.borderLeftWidth) + px(style.marginLeft) +
      (relative ? px(style.left) : 0),
    top: (pseudo === 'before' ? rect.top + inset('Top') + margin('Top')
      : rect.bottom - inset('Bottom') - margin('Bottom') - height) + (relative ? px(style.top) : 0),
  };
}

/**
 * A pseudo-element of a flex box is an item like any other: it stands right
 * beside its first or last item, a gap away. Undefined when there is no item
 * to measure from.
 */
export function flexPseudoOrigin(el: Element, pseudo: 'before' | 'after', rect: DOMRect,
  parent: CSSStyleDeclaration, style: CSSStyleDeclaration, width: number, height: number): { left: number; top: number } | undefined {
  if (!/flex/.test(parent.display) || /^wrap/.test(parent.flexWrap || '') || !/^(0|)$/.test(style.order || '')) return undefined;
  const items: { box: DOMRect; style?: CSSStyleDeclaration }[] = [];
  for (const node of Array.from(el.childNodes)) {
    if (node.nodeType === Node.TEXT_NODE && node.textContent?.trim()) {
      const range = document.createRange();
      range.selectNodeContents(node);
      items.push({ box: range.getBoundingClientRect?.() ?? new DOMRect() });
    } else if (node instanceof Element) {
      const own = getComputedStyle(node);
      if (own.display === 'none' || /absolute|fixed/.test(own.position)) continue;
      if (own.display === 'contents' || !/^(0|)$/.test(own.order || '')) return undefined;
      items.push({ box: node.getBoundingClientRect(), style: own });
    }
  }
  const item = pseudo === 'before' ? items[0] : items[items.length - 1];
  if (!item || (!item.box.width && !item.box.height)) return undefined;
  const margin = (of: CSSStyleDeclaration | undefined, side: 'Top' | 'Right' | 'Bottom' | 'Left') => px(of?.[`margin${side}`]);
  const column = /^column/.test(parent.flexDirection || '');
  const first = (pseudo === 'before') !== (/reverse$/.test(parent.flexDirection || '') !== (!column && parent.direction === 'rtl'));
  const gap = px(column ? parent.rowGap : parent.columnGap);
  const align = !style.alignSelf || style.alignSelf === 'auto' ? parent.alignItems : style.alignSelf;
  const across = (start: number, end: number, size: number, before: number, after: number) =>
    /center|baseline/.test(align || '') ? (start + before + end - after - size) / 2 : /end$/.test(align || '') ? end - after - size : start + before;
  if (column) {
    return {
      left: across(rect.left + px(parent.borderLeftWidth) + px(parent.paddingLeft), rect.right - px(parent.borderRightWidth) - px(parent.paddingRight),
        width, margin(style, 'Left'), margin(style, 'Right')),
      top: first ? item.box.top - margin(item.style, 'Top') - gap - margin(style, 'Bottom') - height
        : item.box.bottom + margin(item.style, 'Bottom') + gap + margin(style, 'Top'),
    };
  }
  return {
    left: first ? item.box.left - margin(item.style, 'Left') - gap - margin(style, 'Right') - width
      : item.box.right + margin(item.style, 'Right') + gap + margin(style, 'Left'),
    top: across(rect.top + px(parent.borderTopWidth) + px(parent.paddingTop), rect.bottom - px(parent.borderBottomWidth) - px(parent.paddingBottom),
      height, margin(style, 'Top'), margin(style, 'Bottom')),
  };
}

/** An offset worked out in CSS px, in a box drawn at another scale; without a start it hung from the end. */
function placed(offset: number, size: number, box: number, zoom: number, start: string): number {
  return start && start !== 'auto' ? offset * zoom : box - (box - offset - size) * zoom - size * zoom;
}

/** The text a pseudo-element shows, or null when it generates no box. */
function pseudoText(el: Element, pseudo: 'before' | 'after', style: CSSStyleDeclaration): string | null {
  // Native <q> marks: count the quotes ancestors opened. ::after closes the
  // quote this element opened.
  let quoteDepth = pseudo === 'after' ? 1 : 0;
  for (let up = el.parentElement; up; up = up.parentElement) if (up.localName === 'q') quoteDepth++;
  return parsePseudoContent(style.content, {
    quotes: style.quotes, depth: quoteDepth,
    lang: (el.closest('[lang]')?.getAttribute('lang') || document.documentElement.lang || 'en'),
    attr: name => el.getAttribute(name),
  });
}

function createPseudoNode(
  el: Element,
  pseudo: 'before' | 'after',
  parentId: string,
  parentRect: DOMRect,
  parentStyle: CSSStyleDeclaration,
  styleCache: ComputedStyleCache,
  scrollX: number,
  scrollY: number,
  detectedFonts: Set<string>,
  registry: AssetRegistry,
  options: CaptureOptions,
  measured?: PseudoBox,
): RawElementNode | null {
  const pStyle = styleCache.getPseudo(el, pseudo === 'before' ? '::before' : '::after');
  if (!pStyle || pStyle.display === 'none') return null;
  // A hover underline or badge waits unpainted: hidden, transparent or
  // scaled to nothing. Drawing it shows every hover state at once.
  if (pStyle.visibility === 'hidden' || pStyle.visibility === 'collapse') return null;
  if (parseFloat(pStyle.opacity) <= 0.001) return null;
  const paint = pseudoPaint(pStyle);
  if (paint.hidden) return null;
  const contentText = pseudoText(el, pseudo, pStyle);
  if (contentText === null) return null;

  const width = px(pStyle.width);
  const height = px(pStyle.height);
  const bTopW = pStyle.borderTopStyle !== 'none' && pStyle.borderTopStyle !== 'hidden' ? px(pStyle.borderTopWidth) : 0;
  const bRightW = pStyle.borderRightStyle !== 'none' && pStyle.borderRightStyle !== 'hidden' ? px(pStyle.borderRightWidth) : 0;
  const bBottomW = pStyle.borderBottomStyle !== 'none' && pStyle.borderBottomStyle !== 'hidden' ? px(pStyle.borderBottomWidth) : 0;
  const bLeftW = pStyle.borderLeftStyle !== 'none' && pStyle.borderLeftStyle !== 'hidden' ? px(pStyle.borderLeftWidth) : 0;
  const isVisibleBorderColor = (c: string | undefined) =>
    Boolean(c && c !== 'transparent' && c !== 'rgba(0, 0, 0, 0)');
  const hasVisibleBorder =
    (bTopW > 0 && isVisibleBorderColor(pStyle.borderTopColor)) ||
    (bRightW > 0 && isVisibleBorderColor(pStyle.borderRightColor)) ||
    (bBottomW > 0 && isVisibleBorderColor(pStyle.borderBottomColor)) ||
    (bLeftW > 0 && isVisibleBorderColor(pStyle.borderLeftColor));

  const hasVisibleBg =
    pStyle.backgroundColor !== 'rgba(0, 0, 0, 0)' && pStyle.backgroundColor !== 'transparent';
  const hasBgImg = pStyle.backgroundImage && pStyle.backgroundImage !== 'none';

  if (!contentText.trim() && !hasVisibleBg && !hasBgImg && !hasVisibleBorder) return null;

  const boxW = Math.max(width, bLeftW + bRightW);
  const boxH = Math.max(height, bTopW + bBottomW);
  // An empty box needs area to paint: a line grown with `width: 0 -> 100%`
  // on hover has none until then. An inline box reports no width.
  const sized = !/inline$/.test(pStyle.display) || /inline-/.test(pStyle.display);
  if (!contentText.trim() && (boxW < 0.5 || boxH < 0.5) && (sized || (boxW < 1 && boxH < 1))) return null;

  const textWidth = contentText.trim() ? measurePseudoText(contentText, pStyle) : undefined;
  const resolvedW = boxW || textWidth || Math.max(8, contentText.length * (px(pStyle.fontSize) * 0.6));
  const resolvedH = boxH || Math.max(8, px(pStyle.fontSize) * 1.2);
  const pPos = (pStyle.position || 'static').toLowerCase();

  let leftCoord = parentRect.left;
  let topCoord = parentRect.top;
  // An inline quote mark or icon flows with the element's text: before its
  // first character or after its last, on that character's line.
  const flowEdge = pPos !== 'absolute' && pPos !== 'fixed' && pStyle.display === 'inline' &&
    !/flex|grid/.test(parentStyle.display) ? textEdge(el, pseudo) : undefined;

  const beside = pPos !== 'absolute' && pPos !== 'fixed'
    ? flexPseudoOrigin(el, pseudo, parentRect, parentStyle, pStyle, resolvedW, resolvedH) : undefined;

  if (beside) {
    leftCoord = beside.left + (pPos === 'relative' ? px(pStyle.left) : 0);
    topCoord = beside.top + (pPos === 'relative' ? px(pStyle.top) : 0);
  } else if (flowEdge) {
    leftCoord = pseudo === 'after' ? flowEdge.right : flowEdge.left - resolvedW;
    topCoord = flowEdge.top + (flowEdge.height - resolvedH) / 2;
  } else if (pPos === 'absolute' || pPos === 'fixed') {
    const leftRaw = pStyle.left;
    const rightRaw = pStyle.right;
    const topRaw = pStyle.top;
    const bottomRaw = pStyle.bottom;
    if (leftRaw && leftRaw !== 'auto') {
      leftCoord = parentRect.left + px(leftRaw);
    } else if (rightRaw && rightRaw !== 'auto') {
      leftCoord = parentRect.right - px(rightRaw) - resolvedW;
    } else if (pseudo === 'after') {
      leftCoord = parentRect.right - px(parentStyle.paddingRight) - px(parentStyle.borderRightWidth) - resolvedW;
    }
    if (topRaw && topRaw !== 'auto') {
      topCoord = parentRect.top + px(topRaw);
    } else if (bottomRaw && bottomRaw !== 'auto') {
      topCoord = parentRect.bottom - px(bottomRaw) - resolvedH;
    } else {
      topCoord = parentRect.top + (parentRect.height - resolvedH) / 2;
    }
  } else if (/^(block|flow-root|table|list-item|flex|grid)$/.test(pStyle.display) && (pStyle.float || 'none') === 'none' &&
      !/flex|grid|contents/.test(parentStyle.display) && el.textContent?.trim()) {
    ({ left: leftCoord, top: topCoord } = blockPseudoOrigin(el, pseudo, parentRect, parentStyle, pStyle, resolvedH));
  } else {
    // In-flow pseudo-element (e.g. ::after arrow icon inside flex button, or centered ::before dashed connector line)
    const padL = px(parentStyle.paddingLeft) + px(parentStyle.borderLeftWidth);
    const padR = px(parentStyle.paddingRight) + px(parentStyle.borderRightWidth);
    const padT = px(parentStyle.paddingTop) + px(parentStyle.borderTopWidth);
    const padB = px(parentStyle.paddingBottom) + px(parentStyle.borderBottomWidth);
    const parentAlign = (parentStyle.alignItems || '').toLowerCase();
    const parentJustify = (parentStyle.justifyContent || '').toLowerCase();
    const isSoleChild = el.children.length === 0 && !el.textContent?.trim();
    const isVertCentered =
      parentAlign === 'center' ||
      parentStyle.display.includes('inline') ||
      parentStyle.display.includes('flex');

    // A bar or curtain across a grid or a column is its first or last row.
    const stacked = !isSoleChild && (/grid/.test(parentStyle.display) || /^column/.test(parentStyle.flexDirection || '')) &&
      !/reverse/.test(parentStyle.flexDirection || '') && resolvedW >= parentRect.width - padL - padR - 1;

    if (isSoleChild && parentJustify === 'center') {
      leftCoord = parentRect.left + (parentRect.width - resolvedW) / 2;
    } else if (pseudo === 'after') {
      leftCoord = Math.max(parentRect.left + padL, parentRect.right - padR - resolvedW);
    } else {
      leftCoord = parentRect.left + padL;
    }
    if (stacked) {
      leftCoord = parentRect.left + padL;
      topCoord = pseudo === 'before' ? parentRect.top + padT + px(pStyle.marginTop)
        : parentRect.bottom - padB - px(pStyle.marginBottom) - resolvedH;
    } else if (isVertCentered) {
      topCoord = parentRect.top + (parentRect.height - resolvedH) / 2;
    } else {
      topCoord = parentRect.top + padT + Math.max(0, (parentRect.height - padT - padB - resolvedH) / 2);
    }
  }

  // Apply the pseudo-element's own scale and translate (not a rotation).
  const paintW = paint.turned ? resolvedW : resolvedW * paint.sx;
  const paintH = paint.turned ? resolvedH : resolvedH * paint.sy;
  leftCoord += (paint.shareX ?? 0) * resolvedW;
  topCoord += (paint.shareY ?? 0) * resolvedH;
  if (!paint.turned) {
    leftCoord += paint.ox * (1 - paint.sx) + paint.tx;
    topCoord += paint.oy * (1 - paint.sy) + paint.ty;
  }
  // Inside a box drawn at another scale the pseudo-element shrinks with it.
  const own = el as HTMLElement;
  const zoomX = own.offsetWidth ? parentRect.width / own.offsetWidth : 1;
  const zoomY = own.offsetHeight ? parentRect.height / own.offsetHeight : 1;
  const zoomed = pPos === 'absolute' && Math.abs(zoomX - zoomY) < 0.02 && Math.abs(zoomX - 1) > 0.02;
  const worked = zoomed
    ? new DOMRect(parentRect.left + placed(leftCoord - parentRect.left, resolvedW, parentRect.width, zoomX, pStyle.left),
      parentRect.top + placed(topCoord - parentRect.top, resolvedH, parentRect.height, zoomY, pStyle.top), paintW * zoomX, paintH * zoomY)
    : new DOMRect(leftCoord, topCoord, paintW, paintH);
  // The browser's own box wins. A turned box keeps its upright size, and a run
  // of inline text gets the height of its line, as its text layer has.
  const ownSize = measured && !paint.turned && (pStyle.display !== 'inline' || hasVisibleBg || hasBgImg || hasVisibleBorder);
  const pseudoW = ownSize ? measured.width : worked.width;
  const pseudoH = ownSize ? measured.height
    : pStyle.display === 'inline' && !paint.turned && parseFloat(pStyle.lineHeight) || worked.height;
  const pseudoRect = measured
    ? new DOMRect(parentRect.left + measured.centreX - pseudoW / 2, parentRect.top + measured.centreY - pseudoH / 2, pseudoW, pseudoH)
    : worked;

  let backgroundAssetId: string | undefined;
  if (options.includeBackgroundImages && hasBgImg) {
    backgroundAssetId = extractBackgroundImageAsset(pStyle.backgroundImage, registry);
  }

  const geometry = extractGeometry(pseudoRect, pStyle, scrollX, scrollY);
  const flip = rotationOf(pStyle);
  if (flip?.mirrored) Object.assign(geometry, { rotation: Number(flip.angle.toFixed(2)), mirrored: true });

  return {
    id: `${parentId}-${pseudo}`,
    tag: el.tagName.toLowerCase(),
    classNames: [],
    isPseudo: pseudo,
    isTextLeaf: Boolean(contentText.trim() && !hasVisibleBg && !hasBgImg && !hasVisibleBorder),
    text: contentText.trim() ? sanitizeText(contentText) : undefined,
    geometry,
    // The box is where the glyphs are, with any indent already in it.
    typography: { ...extractTypography(pStyle, detectedFonts), textIndent: '0px' },
    visual: extractVisualStyles(pStyle, new DOMRect(0, 0, resolvedW, resolvedH)),
    layout: extractLayoutStyles(pStyle),
    backgroundAssetId,
    ...(options.includeBackgroundImages ? maskIconOf(pStyle, resolvedW, resolvedH) : {}),
    children: [],
  };
}

/**
 * Traverses a DOM subtree in batched non-blocking steps, building a RawElementNode tree
 * without mutating the page or duplicating nested text.
 */
export async function traverseDomTree(
  rootElement: Element,
  options: CaptureOptions,
  registry: AssetRegistry,
  machine: CaptureStateMachine,
  warnings: CaptureWarning[],
  unfilteredCache?: Map<string, Uint8Array>,
  canvasFrames?: ReadonlyMap<HTMLCanvasElement, HTMLCanvasElement>,
  /** The elements turned upright for this capture. */
  upright?: Pick<UprightPage, 'angles' | 'mirrored'>,
): Promise<TraversalResult> {
  const startMs = performance.now();
  const styleCache = new ComputedStyleCache();
  const detectedFonts = new Set<string>();
  const embeds = new Map<HTMLIFrameElement, RawElementNode>();
  const pixelSvgs = new Map<SVGSVGElement, RawElementNode>();
  const markers = new WeakMap<RawElementNode, RawElementNode>();
  const scrollX = window.scrollX;
  const scrollY = window.scrollY;
  // Every rect is converted to page coordinates with this one scroll offset.
  // A page script (smooth scrolling, scroll restoration, focus) can move the
  // window while the walk yields; put it back before measuring anything else.
  let scrollDrift = 0;
  const holdScroll = () => {
    if (Math.abs(window.scrollX - scrollX) < 0.5 && Math.abs(window.scrollY - scrollY) < 0.5) return;
    scrollDrift += 1;
    window.scrollTo({ left: scrollX, top: scrollY, behavior: 'instant' });
  };
  const viewportW = window.innerWidth;
  const viewportH = window.innerHeight;
  const clipToViewport = options.mode === 'visible-viewport';

  let nodeCounter = 0;
  let textNodes = 0;
  let imageNodes = 0;
  let svgNodes = 0;
  let unsupportedElements = 0;
  let truncated = false;
  let maxDepthWarned = false;

  const walk = async (el: Element, depth: number, isRoot: boolean, parentScale = 1): Promise<RawElementNode | null> => {
    machine.throwIfCancelled();
    holdScroll();

    if (!isRoot && nodeCounter >= options.maxNodes) {
      if (!truncated) {
        truncated = true;
        warnings.push({
          code: 'MAX_NODES_REACHED',
          message: `Stopped DOM capture at ${options.maxNodes} elements to protect browser performance. Adjust the limit in Settings if needed.`,
        });
      }
      return null;
    }

    if (depth > options.maxDepth) {
      if (!maxDepthWarned) {
        maxDepthWarned = true;
        warnings.push({
          code: 'MAX_DEPTH_REACHED',
          message: `Skipped nodes deeper than ${options.maxDepth} nesting levels.`,
        });
      }
      return null;
    }

    if (!isRoot && (isIgnoredTag(el.tagName) || isExtensionUiElement(el))) {
      return null;
    }

    // Transparent `<picture>` unwrapping: `<picture>` defaults to `display: inline`, so Chrome's
    // `getBoundingClientRect()` returns a bogus 17px baseline strut at the bottom of the image!
    // Unwrap `<picture>` directly to its child `<img>` (while `resolveBestImageSource` still reads `<picture><source>`).
    if (!isRoot && el.tagName.toLowerCase() === 'picture') {
      const picStyle = styleCache.get(el);
      const hasPicBg =
        (picStyle.backgroundColor !== 'rgba(0, 0, 0, 0)' && picStyle.backgroundColor !== 'transparent') ||
        (picStyle.backgroundImage && picStyle.backgroundImage !== 'none');
      if (!hasPicBg && picStyle.display !== 'none') {
        const innerImg = el.querySelector('img');
        if (innerImg) {
          return walk(innerImg, depth, false, parentScale);
        }
      }
    }

    const style = styleCache.get(el);
    let rect = el.getBoundingClientRect();

    // CRITICAL FIX (Inline media wrappers like `<a href="/"><svg>Logo</svg></a>` or `<a href="/"><img/></a>`):
    // Chrome gives `display: inline` anchors a bogus 17px-tall baseline strut at the bottom of the logo,
    // shifting child SVGs/IMGs upward and clipping the top of navbar logos! Replace with union of media children.
    if (
      !isRoot &&
      style.display === 'inline' &&
      el.children.length > 0 &&
      getDirectTextNodes(el).length === 0
    ) {
      const mediaKids = Array.from(el.children).filter((c) => {
        const ct = c.tagName.toLowerCase();
        return ct === 'svg' || ct === 'img' || ct === 'canvas' || ct === 'video' || ct === 'picture';
      });
      if (mediaKids.length === el.children.length) {
        let minL = Infinity;
        let minT = Infinity;
        let maxR = -Infinity;
        let maxB = -Infinity;
        for (const mk of mediaKids) {
          const target = mk.tagName.toLowerCase() === 'picture' ? mk.querySelector('img') ?? mk : mk;
          const mr = target.getBoundingClientRect();
          if (mr.width >= 0.5 && mr.height >= 0.5) {
            minL = Math.min(minL, mr.left);
            minT = Math.min(minT, mr.top);
            maxR = Math.max(maxR, mr.right);
            maxB = Math.max(maxB, mr.bottom);
          }
        }
        if (Number.isFinite(minL) && maxR > minL && maxB > minT) {
          rect = new DOMRect(minL, minT, maxR - minL, maxB - minT);
        }
      }
    }

    if (!isRoot && isElementHidden(el, style, rect)) {
      return null;
    }

    // Zero-height headers, display:contents and overflow-visible wrappers can have
    // children in the viewport even when their own box is outside it.
    if (!isRoot && clipToViewport && !intersectsViewport(rect, viewportW, viewportH) &&
        !el.children.length && !el.shadowRoot) {
      return null;
    }

    nodeCounter += 1;

    // Yield periodically to keep Chrome's main thread smooth
    if (nodeCounter % 80 === 0) {
      const pct = 30 + Math.min(35, Math.round((nodeCounter / Math.max(1, options.maxNodes)) * 35));
      machine.transition('TRAVERSING', pct, `Analyzing DOM elements (${nodeCounter})...`);
      await yieldToMainThread();
      holdScroll();
    }

    const id = `n-${nodeCounter}`;
    const tag = el.tagName.toLowerCase();
    const classNames =
      typeof el.className === 'string'
        ? el.className.trim().split(/\s+/).filter(Boolean)
        : Array.from(el.classList || []);

    const geometry = extractGeometry(rect, style, scrollX, scrollY, el);
    const angle = upright?.angles.get(el);
    if (angle !== undefined) geometry.rotation = angle;
    if (upright?.mirrored.has(el)) geometry.mirrored = true;
    const typography = extractTypography(style, detectedFonts);
    if (!/underline|line-through/.test(typography.textDecoration) && getDirectTextNodes(el).length) {
      Object.assign(typography, inheritedDecoration(el, parent => styleCache.get(parent)));
    }
    // DOMRect includes ancestor transforms, computed font metrics do not.
    const scale = parentScale * textScale(style);
    if (scale > 0 && Number.isFinite(scale) && Math.abs(scale - 1) > 0.001) {
      typography.fontSize *= scale;
      if (typography.textStroke) typography.textStroke.width *= scale;
      for (const key of ['letterSpacing', 'wordSpacing', 'lineHeight', 'textIndent'] as const) {
        const value = typography[key];
        if (value?.endsWith('px')) typography[key] = parseFloat(value) * scale + 'px';
      }
    }
    const visual = extractVisualStyles(style, rect);
    const clipShapes = clipShapesOf(el, style);
    if (clipShapes) visual.clipShapes = clipShapes;
    // The box shows content its own clip does not reach. A Figma frame would
    // clip that too, so it stops clipping when nothing else is cut off, and a
    // collapsed box keeps only the content that shows.
    const collapsed = rect.width <= 2 || rect.height <= 2;
    const pastClip = !isRoot && (collapsed || (el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight)) &&
      paintsPastClip(el, style);
    if (pastClip) visual.overflowX = visual.overflowY = 'visible';
    const layout = extractLayoutStyles(style, el.tagName);

    // Media extraction (including <video> poster/frame support)
    let media: RawElementNode['media'];
    if (tag === 'svg' && options.includeSvgs) {
      media = extractInlineSvg(el as unknown as SVGSVGElement, rect, style, registry);
      svgNodes += 1;
    } else if (tag === 'img' && options.includeImages) {
      media = extractImageElement(
        el as HTMLImageElement,
        style,
        registry,
        warnings,
        id,
        unfilteredCache,
      );
      imageNodes += 1;
    } else if (tag === 'canvas' && options.includeImages) {
      const canvas = el as HTMLCanvasElement;
      const source = canvasFrames?.get(canvas) ?? canvas;
      // An empty readback of a canvas the visitor sees painted is a failed
      // capture, not a transparent picture. Keep the layer empty and say so.
      const blankWhileShown = rect.width >= 40 && rect.height >= 40 && isBlankCanvas(source) &&
        style.visibility === 'visible';
      if (blankWhileShown && !canvasFrames?.has(canvas)) {
        unsupportedElements += 1;
        warnings.push({
          code: 'BLANK_CANVAS', nodeId: id,
          message: `A ${Math.round(rect.width)}x${Math.round(rect.height)} canvas read back empty. It may draw with WebGL and clear after painting; its artwork is missing.`,
        });
      } else {
        media = extractCanvasElement(source, registry);
        if (media) imageNodes += 1;
      }
    } else if (tag === 'video' && options.includeImages && options.captureVideoPosters !== false) {
      media = extractVideoPosterElement(el as HTMLVideoElement, style, registry);
      if (media) {
        imageNodes += 1;
      } else {
        unsupportedElements += 1;
      }
    } else if (tag === 'iframe' || tag === 'video' || tag === 'object' || tag === 'embed') {
      unsupportedElements += 1;
    }

    let backgroundAssetId: string | undefined;
    let backgroundAssetIds: string[] | undefined;
    if (options.includeBackgroundImages && visual.backgroundImage !== 'none') {
      const allBgIds = extractAllBackgroundImageAssets(visual.backgroundImage, registry, imageFilter(el, style));
      if (allBgIds.length > 0) {
        backgroundAssetId = allBgIds[0];
        if (allBgIds.length > 1) backgroundAssetIds = allBgIds;
      }
    }

    // Form control values & placeholders
    let inputType: string | undefined;
    let placeholder: string | undefined;
    let placeholderStyle: RawElementNode['placeholderStyle'];
    let directFormText: string | undefined;
    if (tag === 'input') {
      const inp = el as HTMLInputElement;
      inputType = inp.type || 'text';
      placeholder = inp.placeholder || undefined;
      // The value of a tick box, slider or colour picker is not shown as text.
      if (!/^(password|checkbox|radio|hidden|range|color|file|image)$/.test(inputType)) {
        if (inp.value) {
          directFormText = sanitizeText(inp.value);
        } else if (inputType === 'submit') {
          directFormText = 'Submit';
        } else if (inputType === 'reset') {
          directFormText = 'Reset';
        }
      }
    } else if (tag === 'textarea') {
      const ta = el as HTMLTextAreaElement;
      placeholder = ta.placeholder || undefined;
      if (ta.value) directFormText = sanitizeText(ta.value);
    }
    if (placeholder) {
      // Chrome draws a placeholder only while the field is empty, in its own
      // ::placeholder style. Sites often hide it (opacity 0, transparent) and
      // show a floating <label> instead; drawing it anyway doubles the text.
      const shown = el.matches(':placeholder-shown');
      const own = shown ? getComputedStyle(el, '::placeholder') : undefined;
      const opacity = own ? parseFloat(own.opacity) : 0;
      if (!own || !(opacity > 0.01) || /^(transparent|rgba\([^)]*,\s*0\)|.*\/\s*0%?\))$/i.test(own.color.trim())) {
        placeholder = undefined;
      } else {
        placeholderStyle = { color: own.color, opacity: Math.min(1, opacity) };
      }
    }
    if (tag === 'select') {
      const sel = el as HTMLSelectElement;
      const selectedOpt = sel.options[sel.selectedIndex];
      if (selectedOpt?.text) directFormText = sanitizeText(selectedOpt.text);
    }

    const anchorHref =
      tag === 'a' ? sanitizeUrl((el as HTMLAnchorElement).href || el.getAttribute('href') || undefined) : undefined;

    // Stop traversing children inside inline SVGs (serialized as single VECTOR node)
    const children: RawElementNode[] = [];
    let directText: string | undefined = directFormText;

    if (tag !== 'svg') {
      // ::before pseudo-element
      const beforeNode = createPseudoNode(
        el,
        'before',
        id,
        rect,
        style,
        styleCache,
        scrollX,
        scrollY,
        detectedFonts,
        registry,
        options,
        pseudoBoxes.get(el)?.before,
      );
      if (beforeNode) {
        children.push(beforeNode);
        if (beforeNode.isTextLeaf) textNodes += 1;
      }

      const openShadowRoot =
        options.includeShadowDom !== false && el.shadowRoot ? el.shadowRoot : null;
      // Traverse the composed tree once. Unstyled slots have no box of their own.
      // Closed details can return full-sized DOMRects for unpainted children.
      // Only the first direct summary is rendered in that state.
      const childNodesList = el.matches('details:not([open])')
        ? Array.from(el.children).filter(child => child.localName === 'summary').slice(0, 1)
        : el instanceof HTMLSlotElement
        ? el.assignedNodes({ flatten: true })
        : Array.from((openShadowRoot ?? el).childNodes).flatMap((child): Node[] =>
            child instanceof HTMLSlotElement && styleCache.get(child).display === 'contents'
              ? child.assignedNodes({ flatten: true }) : [child])
            .filter(child => !pastClip || !collapsed || (child instanceof Element && isPlacedOutside(child)));
      const directTextNodes = childNodesList.filter((child): child is Text =>
        child.nodeType === Node.TEXT_NODE && Boolean(child.textContent?.trim()));

      const turn = directTextNodes.length ? sidewaysTurn(style, directTextNodes.map(t => t.data).join('')) : undefined;
      if (!turn && !childNodesList.some(child => child.nodeType === Node.ELEMENT_NODE)) {
        // Pure leaf element: attach direct text directly (no synthetic wrapper needed)
        if (!directText && directTextNodes.length > 0) {
          // Adjacent text nodes render as one string, with no gap of their own.
          const combined = directTextNodes
            .map((t) => t.textContent ?? '')
            .join('')
            .replace(/\s+/g, ' ')
            .trim();
          if (combined) {
            directText = sanitizeText(combined);
            textNodes += 1;
            // Measure actual browser line count, inline text width, and exact glyph box offset inside element.
            // Only comments may sit between the text nodes for them to measure as one run.
            const contiguous = childNodesList.every(child =>
              child.nodeType === Node.TEXT_NODE || child.nodeType === Node.COMMENT_NODE);
            const source = directTextNodes.length === 1 ? directTextNodes[0]!
              : contiguous ? textSpan(childNodesList.filter((c): c is Text => c.nodeType === Node.TEXT_NODE)) : undefined;
            const firstMeasured = measureTextNodeMetrics(source ?? directTextNodes[0]!, rect, style, scale);
            if (firstMeasured?.cut && !firstMeasured.cut.text.trim()) directText = undefined;
            else if (firstMeasured?.cut) directText = sanitizeText(`${firstMeasured.cut.text.replace(/\s+/g, ' ').trim()}…`);
            // An opening quote mark can take the first line's indent: use the text's own.
            if (source && px(style.textIndent) && firstMeasured?.firstLeft !== undefined && style.direction !== 'rtl' &&
                /^(start|left|justify|)$/.test(style.textAlign)) {
              typography.textIndent = `${(firstMeasured.firstLeft - rect.left -
                (px(style.paddingLeft) + px(style.borderLeftWidth)) * scale).toFixed(2)}px`;
            }
            // Offsets below are measured from the box the node ends up with.
            let box = rect;
            if (source && /^(inline|contents)$/.test(style.display) && firstMeasured?.isMeasuredFromRange &&
                !Object.values(geometry.padding).some(Boolean)) {
              Object.assign(geometry, extractGeometry(firstMeasured.rect, style, scrollX, scrollY));
              box = firstMeasured.rect;
            }
            if (source && firstMeasured?.lineCount !== undefined) {
              typography.measuredLineCount = firstMeasured.lineCount;
              typography.measuredLines = firstMeasured.lines;
            }
            if (firstMeasured?.isMeasuredFromRange && firstMeasured.rect.width >= 1) {
              typography.measuredTextWidth = Number(firstMeasured.rect.width.toFixed(2));
              const offX = firstMeasured.rect.left - box.left;
              const offY = firstMeasured.rect.top - box.top;
              if (Number.isFinite(offX) && offX >= -2 && offX < box.width) {
                typography.measuredTextOffsetX = Number(Math.max(0, offX).toFixed(2));
              }
              if (Number.isFinite(offY) && offY >= -2 && offY < box.height) {
                typography.measuredTextOffsetY = Number(Math.max(0, offY).toFixed(2));
              }
            }
          }
        }
      } else {
        // Mixed content: walk childNodes in exact DOM order so text nodes & element children stay ordered
        let textIdx = 0;
        let trailingSpace = false;
        for (const childNode of childNodesList) {
          if (childNode.nodeType !== Node.TEXT_NODE && childNode.nodeType !== Node.ELEMENT_NODE) continue;
          const inline = childNode.nodeType === Node.TEXT_NODE ||
            (childNode instanceof Element && childNode.matches('span, strong, b, em, i, u, s, del, ins, a, code, small, mark, sub, sup, time, q'));
          const value = inline ? childNode.textContent ?? '' : '';
          const spaceBefore = trailingSpace || /^\s/.test(value);
          trailingSpace = /\s$/.test(value);
          if (childNode.nodeType === Node.ELEMENT_NODE) {
            const childRaw = await walk(childNode as Element, depth + 1, false, scale);
            if (childRaw) {
              if (inline) childRaw.spaceBefore = spaceBefore;
              // A list bullet paints outside its item. It sits beside the
              // item, so the item's own text can still merge into one layer.
              const marker = markers.get(childRaw);
              if (marker) children.push(marker);
              children.push(childRaw);
            }
          } else if (childNode.nodeType === Node.TEXT_NODE) {
            const rawStr = (childNode.textContent ?? '').replace(/\s+/g, ' ').trim();
            if (!rawStr) continue;
            const sideways = turn && sidewaysBox(childNode as Text, style, scale);
            const measured: ReturnType<typeof measureTextNodeMetrics> = sideways ? { ...sideways, isMeasuredFromRange: true }
              : measureTextNodeMetrics(childNode as Text, rect, style, scale);
            if (!measured || (measured.cut && !measured.cut.text.trim())) continue;
            textIdx += 1;
            textNodes += 1;
            // When a wrapped #text node starts mid-line (after an inline <span>), use the parent's full
            // content width together with `textIndent` so Figma wraps Line 1 right after the span cleanly!
            const padL = px(style.paddingLeft) + px(style.borderLeftWidth);
            const padR = px(style.paddingRight) + px(style.borderRightWidth);
            const parentContentW = Math.max(1, rect.width - padL - padR);
            const effectiveRect =
              measured.firstLineIndentPx && measured.firstLineIndentPx > 0
                ? new DOMRect(
                    measured.rect.left,
                    measured.rect.top,
                    Math.max(measured.rect.width, parentContentW),
                    measured.rect.height,
                  )
                : measured.rect;
            children.push({
              id: `${id}-t${textIdx}`,
              tag: '#text',
              classNames: [],
              isTextLeaf: true,
              spaceBefore,
              text: sanitizeText(measured.cut ? `${measured.cut.text.replace(/\s+/g, ' ').trim()}…` : rawStr),
              // CRITICAL FIX: Synthetic #text nodes have ZERO CSS padding/margin of their own — their
              // Range rect is ALREADY positioned inside the parent's padding! Never inherit parent padding!
              geometry: {
                ...extractGeometry(effectiveRect, style, scrollX, scrollY),
                padding: { top: 0, right: 0, bottom: 0, left: 0 },
                margin: { top: 0, right: 0, bottom: 0, left: 0 },
                ...(sideways && { rotation: turn }),
              },
              typography: {
                ...typography,
                measuredLines: measured.lines,
                ...(measured.lineCount !== undefined ? { measuredLineCount: measured.lineCount } : {}),
                ...(measured.firstLineIndentPx
                  ? { textIndent: `${measured.firstLineIndentPx}px` }
                  : {}),
                ...(measured.rect.width >= 1
                  ? { measuredTextWidth: Number(measured.rect.width.toFixed(2)) }
                  : {}),
              },
              visual: {
                ...visual,
                backgroundColor: 'rgba(0, 0, 0, 0)',
                backgroundImage: 'none',
                boxShadow: 'none',
                borderTop: { width: 0, style: 'none', color: 'transparent' },
                borderRight: { width: 0, style: 'none', color: 'transparent' },
                borderBottom: { width: 0, style: 'none', color: 'transparent' },
                borderLeft: { width: 0, style: 'none', color: 'transparent' },
              },
              layout: {
                ...layout,
                display: 'inline',
              },
              children: [],
            });
          }
        }
      }

      // ::after pseudo-element
      const afterNode = createPseudoNode(
        el,
        'after',
        id,
        rect,
        style,
        styleCache,
        scrollX,
        scrollY,
        detectedFonts,
        registry,
        options,
        pseudoBoxes.get(el)?.after,
      );
      if (afterNode) {
        children.push(afterNode);
        if (afterNode.isTextLeaf) textNodes += 1;
      }
    }

    if (!isRoot && clipToViewport && !intersectsViewport(rect, viewportW, viewportH) &&
        !children.some((child) => !child.isPseudo && !child.isTextLeaf)) return null;

    // A display:contents element generates no box. Chrome reports a 0x0 rect
    // at the viewport origin, and its own overflow, background and borders are
    // never painted. Give it the union of its children so they keep their
    // positions, and drop the styles that would clip or paint in Figma.
    if (!isRoot && style.display === 'contents') {
      // Its own text was measured above, and is the box already.
      const box = directText ? geometry : unionGeometry(children);
      if (!box) return null;
      Object.assign(geometry, box, {
        padding: { top: 0, right: 0, bottom: 0, left: 0 },
        margin: { top: 0, right: 0, bottom: 0, left: 0 },
        transform: 'none',
      });
      Object.assign(visual, {
        backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none', boxShadow: 'none', outline: 'none',
        overflowX: 'visible', overflowY: 'visible', filter: 'none', backdropFilter: 'none', clipPath: 'none',
        borderTop: noBorder, borderRight: noBorder, borderBottom: noBorder, borderLeft: noBorder,
        borderRadius: { topLeft: 0, topRight: 0, bottomRight: 0, bottomLeft: 0 },
      });
      backgroundAssetId = undefined;
      backgroundAssetIds = undefined;
    }

    const isInteractiveLabelTarget =
      tag === 'button' ||
      el.getAttribute('role') === 'button' ||
      (tag === 'input' && (inputType === 'submit' || inputType === 'button' || inputType === 'reset'));

    const visibleTextSnapshot = isInteractiveLabelTarget
      ? directFormText || extractVisibleInteractiveText(el, styleCache) || undefined
      : undefined;

    const node: RawElementNode = {
      id,
      tag,
      elementId: el.getAttribute('id') || undefined,
      classNames,
      role: el.getAttribute('role') || undefined,
      href: anchorHref,
      inputType,
      placeholder,
      ...(placeholderStyle ? { placeholderStyle } : {}),
      ariaLabel: el.getAttribute('aria-label') || undefined,
      text: directText,
      ...(visibleTextSnapshot ? { visibleTextSnapshot } : {}),
      geometry,
      typography,
      visual,
      layout,
      media,
      backgroundAssetId,
      ...(backgroundAssetIds ? { backgroundAssetIds } : {}),
      ...(options.includeBackgroundImages ? maskIconOf(style, rect.width, rect.height) : {}),
      ...(el.shadowRoot ? { isShadowHost: true } : {}),
      children,
    };
    passRingOn(node);
    if (tag === 'iframe' && options.includeImages && rect.width >= 160 && rect.height >= 24 &&
        rect.right > 0 && rect.left < viewportW && rect.bottom > 0) {
      embeds.set(el as HTMLIFrameElement, node);
    }
    const marker = isRoot ? null : createMarkerNode(el, id, rect, style, styleCache, scrollX, scrollY, detectedFonts);
    if (marker) {
      markers.set(node, marker);
      textNodes += 1;
    }
    if (tag === 'svg' && media?.kind === 'svg' && rect.width >= 16 && rect.height >= 16 &&
        svgNeedsPixels(el as SVGSVGElement, media.svgMarkup)) {
      pixelSvgs.set(el as SVGSVGElement, node);
    }
    return node;
  };

  const pseudoBoxes = measurePseudoBoxes(rootElement, pseudoText);
  const rootNode = await walk(rootElement, 0, true);
  if (scrollDrift) console.info(`[Figmafy] Held the scroll position ${scrollDrift} times during capture.`);
  if (!rootNode) {
    throw new Error('Unable to capture the target root element.');
  }

  // Ensure root dimensions cover full document when capturing document.body in full-page mode
  if (options.mode === 'full-page' && rootElement === document.body) {
    const docStyle = window.getComputedStyle(document.documentElement);
    const bodyBg = rootNode.visual.backgroundColor;
    if (
      (bodyBg === 'rgba(0, 0, 0, 0)' || bodyBg === 'transparent') &&
      docStyle.backgroundColor &&
      docStyle.backgroundColor !== 'rgba(0, 0, 0, 0)'
    ) {
      rootNode.visual.backgroundColor = docStyle.backgroundColor;
    }
  }

  const durationMs = Math.round(performance.now() - startMs);

  return {
    root: rootNode,
    embeds,
    pixelSvgs,
    fontsDetected: Array.from(detectedFonts),
    stats: {
      totalElements: nodeCounter,
      textNodes,
      imageNodes,
      svgNodes,
      unsupportedElements,
      missingAssets: 0,
      embeddedAssets: 0,
      durationMs,
      truncated,
    },
  };
}
