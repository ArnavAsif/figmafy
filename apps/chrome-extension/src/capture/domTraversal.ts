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
} from '../assets/mediaExtractor.js';
import type { CaptureStateMachine } from './stateMachine.js';
import { readMaskIcon } from './maskIcons.js';
import {
  ComputedStyleCache,
  extractGeometry,
  extractLayoutStyles,
  extractTypography,
  extractVisualStyles,
  parsePseudoContent,
  px,
} from './styleExtractor.js';
import {
  intersectsViewport,
  isElementHidden,
  isExtensionUiElement,
  isIgnoredTag,
} from './visibility.js';

export interface TraversalResult {
  root: RawElementNode;
  embeds: Map<HTMLIFrameElement, RawElementNode>;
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

function measureLines(text: TextSpan, rects: DOMRect[], origin?: number) {
  if (!rects.length || rects.length > 64 || text.length > 8192 ||
      rects.some((r, i) => i && r.top <= rects[i - 1]!.top + 2)) return undefined;
  const range = document.createRange();
  const line = (start: number, rect: DOMRect) => ({
    start, width: Number(rect.width.toFixed(2)),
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

function measureTextNodeMetrics(
  textNode: Text | TextSpan,
  parentRect: DOMRect,
  style: CSSStyleDeclaration,
  scale = 1,
): { rect: DOMRect; lines?: ReturnType<typeof measureLines>; lineCount?: number; firstLineIndentPx?: number; isMeasuredFromRange: boolean } | null {
  try {
    const range = document.createRange();
    const span = textNode instanceof Text ? textSpan([textNode]) : textNode;
    // The exported string is trimmed. Exclude separator spaces from the
    // range too, so a preceding bold span retains its gap.
    const value = span.data;
    span.select(range, value.length - value.trimStart().length, value.trimEnd().length);
    const rect = range.getBoundingClientRect();
    let lineCount: number | undefined;
    let lines: ReturnType<typeof measureLines>;
    let firstLineIndentPx: number | undefined;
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
        if (lineCount === clientRects.length || !(textNode instanceof Text)) {
          lines = measureLines(span, lineRects, style.display === 'inline' ? rect.left : undefined);
        }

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
          rect.width, height);
        return { rect: lineBox, lines, lineCount, firstLineIndentPx, isMeasuredFromRange: true };
      }
      return { rect, lines, lineCount, firstLineIndentPx, isMeasuredFromRange: true };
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
): RawElementNode | null {
  const pStyle = styleCache.getPseudo(el, pseudo === 'before' ? '::before' : '::after');
  if (!pStyle || pStyle.display === 'none') return null;
  const contentText = parsePseudoContent(pStyle.content);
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
  if (!contentText.trim() && boxW < 1 && boxH < 1) return null;

  const resolvedW = boxW || Math.max(8, contentText.length * (px(pStyle.fontSize) * 0.6));
  const resolvedH = boxH || Math.max(8, px(pStyle.fontSize) * 1.2);
  const pPos = (pStyle.position || 'static').toLowerCase();

  let leftCoord = parentRect.left;
  let topCoord = parentRect.top;

  if (pPos === 'absolute' || pPos === 'fixed') {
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

    if (isSoleChild && parentJustify === 'center') {
      leftCoord = parentRect.left + (parentRect.width - resolvedW) / 2;
    } else if (pseudo === 'after') {
      leftCoord = Math.max(parentRect.left + padL, parentRect.right - padR - resolvedW);
    } else {
      leftCoord = parentRect.left + padL;
    }
    if (isVertCentered) {
      topCoord = parentRect.top + (parentRect.height - resolvedH) / 2;
    } else {
      topCoord = parentRect.top + padT + Math.max(0, (parentRect.height - padT - padB - resolvedH) / 2);
    }
  }

  const pseudoRect = new DOMRect(leftCoord, topCoord, resolvedW, resolvedH);

  let backgroundAssetId: string | undefined;
  if (options.includeBackgroundImages && hasBgImg) {
    backgroundAssetId = extractBackgroundImageAsset(pStyle.backgroundImage, registry);
  }

  return {
    id: `${parentId}-${pseudo}`,
    tag: el.tagName.toLowerCase(),
    classNames: [],
    isPseudo: pseudo,
    isTextLeaf: Boolean(contentText.trim() && !hasVisibleBg && !hasBgImg && !hasVisibleBorder),
    text: contentText.trim() ? sanitizeText(contentText) : undefined,
    geometry: extractGeometry(pseudoRect, pStyle, scrollX, scrollY),
    typography: extractTypography(pStyle, detectedFonts),
    visual: extractVisualStyles(pStyle),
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
): Promise<TraversalResult> {
  const startMs = performance.now();
  const styleCache = new ComputedStyleCache();
  const detectedFonts = new Set<string>();
  const embeds = new Map<HTMLIFrameElement, RawElementNode>();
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
    const typography = extractTypography(style, detectedFonts);
    // DOMRect includes ancestor transforms, computed font metrics do not.
    const scale = parentScale * textScale(style);
    if (scale > 0 && Number.isFinite(scale) && Math.abs(scale - 1) > 0.001) {
      typography.fontSize *= scale;
      for (const key of ['letterSpacing', 'wordSpacing', 'lineHeight', 'textIndent'] as const) {
        const value = typography[key];
        if (value?.endsWith('px')) typography[key] = parseFloat(value) * scale + 'px';
      }
    }
    const visual = extractVisualStyles(style, rect);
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
      media = extractCanvasElement(canvasFrames?.get(canvas) ?? canvas, registry);
      if (media) imageNodes += 1;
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
      const allBgIds = extractAllBackgroundImageAssets(visual.backgroundImage, registry);
      if (allBgIds.length > 0) {
        backgroundAssetId = allBgIds[0];
        if (allBgIds.length > 1) backgroundAssetIds = allBgIds;
      }
    }

    // Form control values & placeholders
    let inputType: string | undefined;
    let placeholder: string | undefined;
    let directFormText: string | undefined;
    if (tag === 'input') {
      const inp = el as HTMLInputElement;
      inputType = inp.type || 'text';
      placeholder = inp.placeholder || undefined;
      if (inputType !== 'password') {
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
    } else if (tag === 'select') {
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
              ? child.assignedNodes({ flatten: true }) : [child]);
      const directTextNodes = childNodesList.filter((child): child is Text =>
        child.nodeType === Node.TEXT_NODE && Boolean(child.textContent?.trim()));

      if (!childNodesList.some(child => child.nodeType === Node.ELEMENT_NODE)) {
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
            // Offsets below are measured from the box the node ends up with.
            let box = rect;
            if (source && style.display === 'inline' && firstMeasured?.isMeasuredFromRange &&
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
              children.push(childRaw);
            }
          } else if (childNode.nodeType === Node.TEXT_NODE) {
            const rawStr = (childNode.textContent ?? '').replace(/\s+/g, ' ').trim();
            if (!rawStr) continue;
            const measured = measureTextNodeMetrics(childNode as Text, rect, style, scale);
            if (!measured) continue;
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
              text: sanitizeText(rawStr),
              // CRITICAL FIX: Synthetic #text nodes have ZERO CSS padding/margin of their own — their
              // Range rect is ALREADY positioned inside the parent's padding! Never inherit parent padding!
              geometry: {
                ...extractGeometry(effectiveRect, style, scrollX, scrollY),
                padding: { top: 0, right: 0, bottom: 0, left: 0 },
                margin: { top: 0, right: 0, bottom: 0, left: 0 },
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
      if (!children.length) return null;
      const box = unionGeometry(children);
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
    if (tag === 'iframe' && options.includeImages && rect.width >= 160 && rect.height >= 24 &&
        rect.right > 0 && rect.left < viewportW && rect.bottom > 0) {
      embeds.set(el as HTMLIFrameElement, node);
    }
    return node;
  };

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
