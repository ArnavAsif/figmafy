import { splitFontFamilies } from '@web2figma/converter';
import { legacyClip, readGradientMask } from './cssMask.js';
import type {
  BoxSides,
  RawBorderRadius,
  RawBorderSide,
  RawGeometry,
  RawLayoutStyles,
  RawTypography,
  RawVisualStyles,
} from '@web2figma/shared-schema';


/**
 * A CSS mask hides everything outside its painting area, the border box by
 * default. Stripe's GDP ticker keeps the next value just below a masked 18px
 * box. Figma has no CSS masks, so clip the frame to keep that content hidden.
 */
function clipsToMask(style: CSSStyleDeclaration): boolean {
  const image = style.getPropertyValue('mask-image') || style.getPropertyValue('-webkit-mask-image');
  if (!image || image === 'none') return false;
  const clip = style.getPropertyValue('mask-clip') || style.getPropertyValue('-webkit-mask-clip');
  return !/no-clip/.test(clip);
}

export class ComputedStyleCache {
  private readonly cache = new WeakMap<Element, CSSStyleDeclaration>();

  get(el: Element): CSSStyleDeclaration {
    let style = this.cache.get(el);
    if (!style) {
      style = window.getComputedStyle(el);
      this.cache.set(el, style);
    }
    return style;
  }

  getPseudo(el: Element, pseudo: '::before' | '::after' | '::marker'): CSSStyleDeclaration | null {
    try {
      return window.getComputedStyle(el, pseudo);
    } catch {
      return null;
    }
  }
}

export function px(val: string | undefined): number {
  if (!val) return 0;
  const num = parseFloat(val);
  return Number.isFinite(num) ? num : 0;
}

function extractSides(
  style: CSSStyleDeclaration,
  prefix: 'margin' | 'padding',
): BoxSides {
  return {
    top: px(style.getPropertyValue(`${prefix}-top`)),
    right: px(style.getPropertyValue(`${prefix}-right`)),
    bottom: px(style.getPropertyValue(`${prefix}-bottom`)),
    left: px(style.getPropertyValue(`${prefix}-left`)),
  };
}

function extractBorderSide(
  style: CSSStyleDeclaration,
  side: 'top' | 'right' | 'bottom' | 'left',
): RawBorderSide {
  return {
    width: px(style.getPropertyValue(`border-${side}-width`)),
    style: style.getPropertyValue(`border-${side}-style`) || 'none',
    color: style.getPropertyValue(`border-${side}-color`) || 'transparent',
  };
}

function parseRadiusToken(raw: string | undefined, refSize: number): number {
  if (!raw) return 0;
  const trimmed = raw.trim().split(/\s+/)[0] ?? '';
  if (!trimmed) return 0;
  if (trimmed.endsWith('%')) {
    const pct = parseFloat(trimmed);
    return Number.isFinite(pct) ? (pct / 100) * refSize : 0;
  }
  return px(trimmed);
}

function extractBorderRadius(style: CSSStyleDeclaration, refSize = 0): RawBorderRadius {
  const fallback = parseRadiusToken(style.borderRadius, refSize);
  return {
    topLeft: style.borderTopLeftRadius ? parseRadiusToken(style.borderTopLeftRadius, refSize) : fallback,
    topRight: style.borderTopRightRadius ? parseRadiusToken(style.borderTopRightRadius, refSize) : fallback,
    bottomRight: style.borderBottomRightRadius ? parseRadiusToken(style.borderBottomRightRadius, refSize) : fallback,
    bottomLeft: style.borderBottomLeftRadius ? parseRadiusToken(style.borderBottomLeftRadius, refSize) : fallback,
  };
}

export function extractGeometry(
  rect: DOMRect,
  style: CSSStyleDeclaration,
  scrollX: number,
  scrollY: number,
  el?: Element,
): RawGeometry {
  const pos = style.position || 'static';
  const zIndex = style.zIndex || 'auto';
  const opacityVal = parseFloat(style.opacity);
  // The individual CSS rotate property is absent from computed transform.
  // Leaf geometry already includes translation in its screen rectangle.
  let transform = style.transform || 'none';
  const rotation = /^(?:z\s+)?(-?[\d.]+)deg$/.exec(style.rotate ?? '');
  if (rotation && !el?.childElementCount) {
    const angle = Number(rotation[1]);
    if (transform === 'none') transform = `rotate(${angle}deg)`;
    else if (typeof DOMMatrix !== 'undefined' && transform.startsWith('matrix(')) {
      transform = new DOMMatrix().rotate(angle).multiply(new DOMMatrix(transform)).toString();
    }
  }
  const isStackingContext =
    (pos !== 'static' && zIndex !== 'auto') ||
    (Number.isFinite(opacityVal) && opacityVal < 0.999) ||
    transform !== 'none' || (Boolean(style.rotate) && style.rotate !== 'none') ||
    (Boolean(style.filter) && style.filter !== 'none') ||
    (Boolean(style.mixBlendMode) && style.mixBlendMode !== 'normal') ||
    pos === 'fixed' || pos === 'sticky' || style.isolation === 'isolate' ||
    ['clip-path', 'mask-image', 'backdrop-filter', 'translate', 'scale', 'perspective']
      .some(name => !/^(none)?$/.test(style.getPropertyValue?.(name) ?? '')) ||
    /\b(transform|opacity|filter|translate|scale|rotate|perspective)\b/.test(style.willChange ?? '') ||
    /\b(paint|layout|strict|content)\b/.test(style.contain ?? '');

  return {
    x: Number((rect.left + scrollX).toFixed(2)),
    y: Number((rect.top + scrollY).toFixed(2)),
    width: Number(Math.max(0, rect.width).toFixed(2)),
    height: Number(Math.max(0, rect.height).toFixed(2)),
    top: Number(rect.top.toFixed(2)),
    right: Number(rect.right.toFixed(2)),
    bottom: Number(rect.bottom.toFixed(2)),
    left: Number(rect.left.toFixed(2)),
    ...(style.minWidth && style.minWidth !== '0px' && style.minWidth !== 'auto'
      ? { minWidth: style.minWidth }
      : {}),
    ...(style.maxWidth && style.maxWidth !== 'none' ? { maxWidth: style.maxWidth } : {}),
    ...(style.minHeight && style.minHeight !== '0px' && style.minHeight !== 'auto'
      ? { minHeight: style.minHeight }
      : {}),
    ...(style.maxHeight && style.maxHeight !== 'none' ? { maxHeight: style.maxHeight } : {}),
    margin: extractSides(style, 'margin'),
    padding: extractSides(style, 'padding'),
    boxSizing: style.boxSizing || 'content-box',
    position: pos,
    zIndex,
    isStackingContext,
    transform,
    ...(style.transformOrigin ? { transformOrigin: style.transformOrigin } : {}),
    ...(el && 'offsetWidth' in el && typeof (el as HTMLElement).offsetWidth === 'number'
      ? {
          offsetWidth: (el as HTMLElement).offsetWidth,
          offsetHeight: (el as HTMLElement).offsetHeight,
        }
      : {}),
    ...(el
      ? {
          scrollWidth: el.scrollWidth,
          scrollHeight: el.scrollHeight,
          scrollLeft: el.scrollLeft,
          scrollTop: el.scrollTop,
        }
      : {}),
  };
}

/** `start` and `end` are the right and left edge in right-to-left text. */
function physicalAlign(style: CSSStyleDeclaration): string {
  const align = style.textAlign || 'start';
  if (style.direction !== 'rtl') return align === 'start' ? 'left' : align;
  return align === 'start' ? 'right' : align === 'end' ? 'left' : align;
}

const baselines = new Map<string, number | undefined>();
let ruler: CanvasRenderingContext2D | null | undefined;

/**
 * How far below the middle of its line a font puts the baseline, per px of font
 * size. About 0.36 for Latin fonts; Arabic and Bangla ones differ a lot.
 */
function baselineRatio(style: CSSStyleDeclaration): number | undefined {
  const font = `${style.fontStyle === 'italic' ? 'italic ' : ''}${style.fontWeight || 400} 100px ${style.fontFamily || 'sans-serif'}`;
  if (baselines.has(font)) return baselines.get(font);
  if (typeof OffscreenCanvas === 'undefined') return undefined;
  let ratio: number | undefined;
  try {
    ruler ??= document.createElement('canvas').getContext('2d');
    if (ruler) {
      ruler.font = font;
      const { fontBoundingBoxAscent: up, fontBoundingBoxDescent: down } = ruler.measureText('x');
      const value = (up - down) / 200;
      if (value > 0.05 && value < 0.8) ratio = Number(value.toFixed(3));
    }
  } catch {
    // No canvas text here.
  }
  baselines.set(font, ratio);
  return ratio;
}

/** An underline drawn by a parent, which its children's own style does not mention. */
export function inheritedDecoration(el: Element, styleOf: (el: Element) => CSSStyleDeclaration) {
  let own = styleOf(el);
  for (let parent = el.parentElement, i = 0; parent && i < 12; parent = parent.parentElement, i++) {
    // Decorations stop at boxes that are laid out on their own.
    if (/^inline-/.test(own.display) || /^(absolute|fixed)$/.test(own.position) || !/^(none|)$/.test(own.cssFloat ?? '')) return undefined;
    own = styleOf(parent);
    if (/underline|line-through/.test(own.textDecorationLine ?? '')) {
      return { textDecoration: own.textDecorationLine, textDecorationColor: own.textDecorationColor || undefined,
        textDecorationThickness: own.getPropertyValue('text-decoration-thickness') || undefined };
    }
  }
  return undefined;
}

export function extractTypography(
  style: CSSStyleDeclaration,
  detectedFonts: Set<string>,
): RawTypography {
  const fontFamily = style.fontFamily || 'sans-serif';
  const fontSize = px(style.fontSize) || 16;
  const fontWeight = style.fontWeight || '400';

  const primaryFont = splitFontFamilies(fontFamily)[0];

  let fontLoaded: boolean | undefined;
  if (primaryFont) {
    detectedFonts.add(primaryFont);
    try {
      if (typeof document !== 'undefined' && document.fonts && typeof document.fonts.check === 'function') {
        fontLoaded = document.fonts.check(`${fontWeight} ${fontSize}px "${primaryFont}"`);
      }
    } catch {
      fontLoaded = undefined;
    }
  }

  const strokeWidth = px(style.getPropertyValue('-webkit-text-stroke-width'));

  return {
    fontFamily,
    fontSize,
    fontWeight,
    fontStyle: style.fontStyle || 'normal',
    lineHeight: style.lineHeight || 'normal',
    letterSpacing: style.letterSpacing || 'normal',
    wordSpacing: style.wordSpacing || 'normal',
    textIndent: style.textIndent || '0px',
    verticalAlign: style.verticalAlign || 'baseline',
    textAlign: physicalAlign(style),
    ...(style.direction === 'rtl' && { direction: 'rtl' as const }),
    textTransform: style.textTransform || 'none',
    textDecoration: style.textDecorationLine || style.textDecoration || 'none',
    textDecorationColor: style.textDecorationColor || style.getPropertyValue('text-decoration-color') || undefined,
    textDecorationThickness: style.getPropertyValue('text-decoration-thickness') || undefined,
    baselineRatio: baselineRatio(style),
    textUnderlineOffset: style.getPropertyValue('text-underline-offset') || undefined,
    textShadow: style.textShadow || 'none',
    fontVariationSettings: style.fontVariationSettings || 'normal',
    webkitTextFillColor: style.getPropertyValue('-webkit-text-fill-color') || undefined,
    ...(strokeWidth > 0 && { textStroke: { width: strokeWidth, color: style.getPropertyValue('-webkit-text-stroke-color') } }),
    color: style.color || 'rgb(0, 0, 0)',
    whiteSpace: style.whiteSpace || 'normal',
    wordBreak: style.wordBreak || 'normal',
    fontLoaded,
  };
}

export function extractVisualStyles(
  style: CSSStyleDeclaration,
  rect?: DOMRect,
): RawVisualStyles {
  const opacity = parseFloat(style.opacity);
  const refSize = rect ? Math.min(rect.width, rect.height) : 0;
  const rawBgClip = (style.backgroundClip || '').trim().toLowerCase();
  const webkitBgClip = (style.getPropertyValue('-webkit-background-clip') || '').trim().toLowerCase();
  const webkitTextFill = (style.getPropertyValue('-webkit-text-fill-color') || '').trim().toLowerCase();
  const hasGradientBg = (style.backgroundImage || '').toLowerCase().includes('gradient');
  const isTransparentTextFill =
    webkitTextFill === 'transparent' || webkitTextFill === 'rgba(0, 0, 0, 0)';
  const resolvedBgClip =
    rawBgClip.includes('text') ||
    webkitBgClip.includes('text') ||
    (isTransparentTextFill && hasGradientBg)
      ? 'text'
      : rawBgClip || webkitBgClip || 'border-box';

  return {
    backgroundColor: style.backgroundColor || 'rgba(0, 0, 0, 0)',
    backgroundImage: style.backgroundImage || 'none',
    backgroundSize: style.backgroundSize || 'auto',
    backgroundPosition: style.backgroundPosition || '0% 0%',
    backgroundRepeat: style.backgroundRepeat || 'repeat',
    backgroundClip: resolvedBgClip,
    opacity: Number.isFinite(opacity) ? opacity : 1,
    borderTop: extractBorderSide(style, 'top'),
    borderRight: extractBorderSide(style, 'right'),
    borderBottom: extractBorderSide(style, 'bottom'),
    borderLeft: extractBorderSide(style, 'left'),
    borderRadius: extractBorderRadius(style, refSize),
    boxShadow: style.boxShadow || 'none',
    textShadow: style.textShadow || 'none',
    outline: style.outline || 'none',
    overflowX: clipsToMask(style) ? 'hidden' : style.overflowX || style.overflow || 'visible',
    overflowY: clipsToMask(style) ? 'hidden' : style.overflowY || style.overflow || 'visible',
    visibility: style.visibility || 'visible',
    mixBlendMode: style.mixBlendMode || 'normal',
    isolation: style.isolation || 'auto',
    filter: style.filter || 'none',
    backdropFilter:
      style.getPropertyValue('backdrop-filter') ||
      style.getPropertyValue('-webkit-backdrop-filter') ||
      'none',
    clipPath: style.clipPath && style.clipPath !== 'none' ? style.clipPath : legacyClip(style, rect) ?? 'none',
    ...readGradientMask(style),
  };
}

const DEFAULT_INLINE_TAGS = new Set([
  'span',
  'a',
  'strong',
  'b',
  'em',
  'i',
  'u',
  's',
  'del',
  'ins',
  'code',
  'small',
  'mark',
  'sub',
  'sup',
  'abbr',
  'cite',
  'time',
  'q',
  'label',
  'br',
]);

export function extractLayoutStyles(style: CSSStyleDeclaration, tagName?: string): RawLayoutStyles {
  const flexGrow = parseFloat(style.flexGrow);
  const flexShrink = parseFloat(style.flexShrink);
  const fallbackDisplay =
    tagName && DEFAULT_INLINE_TAGS.has(tagName.toLowerCase()) ? 'inline' : 'block';

  return {
    display: style.display || fallbackDisplay,
    flexDirection: style.flexDirection || 'row',
    flexWrap: style.flexWrap || 'nowrap',
    justifyContent: style.justifyContent || 'normal',
    alignItems: style.alignItems || 'normal',
    alignSelf: style.alignSelf || 'auto',
    flexGrow: Number.isFinite(flexGrow) ? flexGrow : 0,
    flexShrink: Number.isFinite(flexShrink) ? flexShrink : 1,
    rowGap: px(style.rowGap),
    columnGap: px(style.columnGap),
    gridTemplateColumns: style.gridTemplateColumns || 'none',
    gridTemplateRows: style.gridTemplateRows || 'none',
    gridAutoFlow: style.gridAutoFlow || 'row',
  };
}

/**
 * Cleans CSS pseudo-element `content` values like `"★"` or `""` -> string | null.
 */
export interface PseudoContentContext {
  /** Computed `quotes` of the pseudo-element (`auto` uses the language default). */
  quotes?: string;
  /** Quote nesting depth: open quotes already started by ancestors. */
  depth?: number;
  /** Element language, for `quotes: auto`. */
  lang?: string;
  /** Reads `attr(name)`. */
  attr?: (name: string) => string | null;
}

const LOCALE_QUOTES: Record<string, string[]> = {
  en: ['\u201c', '\u201d', '\u2018', '\u2019'],
  de: ['\u201e', '\u201c', '\u201a', '\u2018'],
  fr: ['\u00ab\u00a0', '\u00a0\u00bb', '\u2039\u00a0', '\u00a0\u203a'],
  ru: ['\u00ab', '\u00bb', '\u201e', '\u201c'],
  ja: ['\u300c', '\u300d', '\u300e', '\u300f'],
  zh: ['\u201c', '\u201d', '\u2018', '\u2019'],
};

/** The open and close marks per nesting level, from `quotes` or the language. */
export function quotePairs(quotes: string | undefined, lang = 'en'): string[][] {
  const custom: string[] = [];
  if (quotes && quotes !== 'auto' && quotes !== 'none') {
    for (const match of quotes.matchAll(/"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'/g)) {
      custom.push((match[1] ?? match[2] ?? '').replace(/\\(.)/g, '$1'));
    }
  }
  if (quotes === 'none') return [];
  const marks = custom.length >= 2 ? custom : LOCALE_QUOTES[lang.toLowerCase().split('-')[0]!] ?? LOCALE_QUOTES.en!;
  const pairs: string[][] = [];
  for (let i = 0; i + 1 < marks.length; i += 2) pairs.push([marks[i]!, marks[i + 1]!]);
  return pairs;
}

/**
 * Text drawn by a computed `content` value: quoted strings, `open-quote` and
 * `close-quote` (native `<q>` marks), and `attr()`. Returns null when it has
 * a part this cannot resolve (counters, images).
 */
export function parsePseudoContent(rawContent: string | undefined, context: PseudoContentContext = {}): string | null {
  if (!rawContent || rawContent === 'none' || rawContent === 'normal') return null;
  // A computed value is one or more quoted strings, optionally followed by
  // "/ alt text" for screen readers (Apple: `"\f301" / ""`). Only the part
  // before the slash is drawn.
  let text = '';
  let parts = 0;
  const pairs = () => quotePairs(context.quotes, context.lang);
  const depth = context.depth ?? 0;
  for (let i = 0; i < rawContent.length; i++) {
    const ch = rawContent[i]!;
    if (/\s/.test(ch)) continue;
    if (ch === '/') break;
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      let value = '';
      while (j < rawContent.length && rawContent[j] !== ch) {
        if (rawContent[j] === '\\' && j + 1 < rawContent.length) j++;
        value += rawContent[j];
        j++;
      }
      if (j >= rawContent.length) return null;
      text += value;
      parts++;
      i = j;
      continue;
    }
    const word = /^(no-open-quote|no-close-quote|open-quote|close-quote|attr\(\s*([\w-]+)\s*\))/i.exec(rawContent.slice(i));
    if (!word) return null;
    const token = word[1]!.toLowerCase();
    const list = pairs();
    if (token === 'open-quote') {
      text += list.length ? list[Math.min(depth, list.length - 1)]![0] : '';
    } else if (token === 'close-quote') {
      // The close mark of the quote this level opened.
      text += list.length ? list[Math.min(Math.max(0, depth - 1), list.length - 1)]![1] : '';
    } else if (token.startsWith('attr')) {
      text += context.attr?.(word[2]!) ?? '';
    }
    parts++;
    i += word[0].length - 1;
  }
  return parts ? text : null;
}
