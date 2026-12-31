import { outlineSvgText } from '../capture/svgText.js';
import {
  AssetRegistry,
  createDataUri,
  base64ToUint8Array,
  detectMimeFromBytes,
  fetchAssetSafe,
  isFigmaNativeRasterMime,
  parseDataUri,
} from '@web2figma/asset-manager';
import { freezeStops, inlinePaintServers, inlineUses } from './svgReferences.js';
import { extractCssBackgroundUrls } from '@web2figma/converter';
import { drawVideoFrame, showsFrames, videoFrame } from '../capture/videoFrames.js';
import {
  sanitizeSvgMarkup,
  type CaptureWarning,
  type RawElementNode,
  type RawMediaInfo,
} from '@web2figma/shared-schema';

const MAX_FIGMA_IMAGE_DIMENSION = 4096;

// Large galleries can exceed Chrome's message size once PNGs become base64.
// Preserve transparency and at least 2x the largest rendered use of each image.
export async function compactGalleryImages(root: RawElementNode, registry: AssetRegistry, signal: AbortSignal) {
  const assets = registry.list();
  if (assets.reduce((sum, a) => sum + (a.byteLength ?? 0), 0) < 20 * 1024 * 1024) return;
  const bounds = new Map<string, { width: number; height: number }>();
  function visit(node: RawElementNode) {
    const id = node.media?.assetId;
    if (id && node.media?.kind === 'img') {
      const old = bounds.get(id);
      bounds.set(id, {
        width: Math.max(old?.width ?? 0, node.geometry.width),
        height: Math.max(old?.height ?? 0, node.geometry.height),
      });
    }
    for (const bg of node.backgroundAssetIds ?? (node.backgroundAssetId ? [node.backgroundAssetId] : [])) {
      bounds.set(bg, { width: Infinity, height: Infinity });
    }
    node.children.forEach(visit);
  }
  visit(root);
  for (const asset of assets) {
    signal.throwIfAborted();
    const box = bounds.get(asset.id);
    if (!box || asset.mimeType !== 'image/png' || !asset.dataUri || !asset.width || !asset.height ||
        (asset.byteLength ?? 0) < 128 * 1024) continue;
    const scale = Math.max(2 * box.width / asset.width, 2 * box.height / asset.height);
    if (scale <= 0 || scale >= 0.9) continue;
    try {
      const source = new Image();
      source.src = asset.dataUri;
      await source.decode();
      const raster = rasterizeElementToPng(source, Math.ceil(source.naturalWidth * scale), Math.ceil(source.naturalHeight * scale));
      if (raster && raster.bytes.length < asset.byteLength!) {
        registry.attachEmbeddedData(asset.id, raster.bytes, 'image/png', {
          width: raster.width, height: raster.height,
        });
      }
    } catch {
      // Keep the original image when decoding fails.
    }
  }
}

export type BackgroundAssetFetcher = (
  url: string,
) => Promise<{ ok: boolean; base64?: string; mimeType?: string; error?: string }>;

const CANVAS_COLOR_FILTER_FNS = new Set([
  'grayscale',
  'brightness',
  'contrast',
  'saturate',
  'sepia',
  'invert',
  'hue-rotate',
]);

/**
 * Extracts canvas-compatible CSS color filters (grayscale, brightness, contrast, saturate, sepia, invert, hue-rotate)
 * using parenthesis-balanced function parsing so nested parentheses inside `drop-shadow(rgba(...))`
 * NEVER corrupt the resulting Canvas 2D `ctx.filter` string.
 */
export function extractCanvasImageFilter(rawFilter: string | undefined): string | undefined {
  if (!rawFilter || rawFilter === 'none') return undefined;

  const kept: string[] = [];
  let i = 0;
  const len = rawFilter.length;

  while (i < len) {
    while (i < len && /\s/.test(rawFilter[i]!)) i += 1;
    if (i >= len) break;

    const nameStart = i;
    while (i < len && /[a-zA-Z-]/.test(rawFilter[i]!)) i += 1;
    const fnName = rawFilter.slice(nameStart, i).toLowerCase();

    if (i >= len || rawFilter[i] !== '(') {
      while (i < len && !/\s/.test(rawFilter[i]!)) i += 1;
      continue;
    }

    const argsStart = i;
    let depth = 0;
    while (i < len) {
      const ch = rawFilter[i];
      if (ch === '(') depth += 1;
      else if (ch === ')') {
        depth -= 1;
        if (depth === 0) {
          i += 1;
          break;
        }
      }
      i += 1;
    }

    if (depth === 0 && CANVAS_COLOR_FILTER_FNS.has(fnName)) {
      kept.push(`${fnName}${rawFilter.slice(argsStart, i)}`);
    }
  }

  return kept.length > 0 ? kept.join(' ') : undefined;
}

/** The colour filters on a picture: its own, then those of the boxes around it. */
export function imageFilter(el: Element, style: CSSStyleDeclaration): string | undefined {
  const filters = [extractCanvasImageFilter(style.filter)];
  for (let parent = el.parentElement; parent; parent = parent.parentElement) {
    const { filter } = getComputedStyle(parent);
    if (filter && filter !== 'none') filters.push(extractCanvasImageFilter(filter));
  }
  return filters.filter(Boolean).join(' ') || undefined;
}

/**
 * Detects whether an inline SVG contains embedded raster `<image>` tags.
 * Figma's `createNodeFromSvg()` silently drops `<image>` tags inside SVGs (such as `<dotlottie-player>`
 * or Bodymovin animations), so those SVGs must be rasterized at 2x Retina PNG for faithful rendering.
 */
export function svgContainsRasterImage(svgMarkup: string | undefined): boolean {
  if (!svgMarkup) return false;
  return /<image\b/i.test(svgMarkup);
}

/**
 * Detects common lazy-loading placeholder image URLs (WP-Rocket empty SVGs, 1x1 transparent GIFs, about:blank)
 * so we never mistake a placeholder for the real loaded image or rasterize an empty canvas over `data-lazy-src`.
 */
export function isPlaceholderImageUrl(url: string | undefined): boolean {
  if (!url) return true;
  const trimmed = url.trim();
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase();
  if (lower === 'about:blank') return true;
  if (/^data:image\/gif;base64,r0lgod(?:lh|dh)aqaba/i.test(trimmed)) return true;

  if (lower.startsWith('data:image/svg+xml')) {
    const parsed = parseDataUri(trimmed);
    const svgText =
      parsed?.text ??
      (parsed ? new TextDecoder('utf-8', { fatal: false }).decode(parsed.bytes) : trimmed);
    // Empty placeholder SVG (e.g. `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 1000 760'></svg>`)
    // contains NO drawable SVG primitives.
    const hasDrawablePrimitives =
      /<(?:path|rect|circle|ellipse|polygon|polyline|line|image|text|use|g)\b/i.test(svgText);
    if (!hasDrawablePrimitives) return true;
  }

  return false;
}

/**
 * Unwraps same-origin image proxy URLs (such as Next.js `/_next/image?url=...`) to discover
 * the canonical upstream URL so identical cross-origin images on the same page can reuse
 * already-loaded same-origin pixels cleanly.
 */
export function unwrapProxiedImageUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.pathname.includes('/_next/image')) {
      const inner = parsed.searchParams.get('url');
      if (inner && /^https?:\/\//i.test(inner)) {
        return inner;
      }
    }
  } catch {
    // ignore malformed URLs
  }
  return null;
}

/**
 * Rasterizes an already-loaded HTMLImageElement or HTMLCanvasElement to PNG bytes,
 * baking any CSS image filter (e.g. `grayscale(1) brightness(0.84)`) and scaling down cleanly
 * if either dimension exceeds Figma's 4096px limit.
 */
function rasterizeElementToPng(
  source: HTMLImageElement | HTMLCanvasElement,
  naturalW: number,
  naturalH: number,
  cssFilter?: string,
): { bytes: Uint8Array; width: number; height: number; downscaled: boolean } | null {
  if (naturalW <= 0 || naturalH <= 0) return null;

  let targetW = naturalW;
  let targetH = naturalH;
  let downscaled = false;

  if (targetW > MAX_FIGMA_IMAGE_DIMENSION || targetH > MAX_FIGMA_IMAGE_DIMENSION) {
    const scale = MAX_FIGMA_IMAGE_DIMENSION / Math.max(targetW, targetH);
    targetW = Math.max(1, Math.round(targetW * scale));
    targetH = Math.max(1, Math.round(targetH * scale));
    downscaled = true;
  }

  try {
    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    if (cssFilter && 'filter' in ctx) {
      ctx.filter = cssFilter;
    }
    ctx.drawImage(source, 0, 0, targetW, targetH);
    const dataUrl = canvas.toDataURL('image/png');
    const parsed = parseDataUri(dataUrl);
    if (!parsed) return null;
    return { bytes: parsed.bytes, width: targetW, height: targetH, downscaled };
  } catch {
    // Tainted cross-origin canvas throws SecurityError — handled gracefully by caller
    return null;
  }
}

/**
 * Reads raster image width/height directly from PNG IHDR or JPEG SOF headers without DOM decode.
 */
export function readImageDimensionsFromBytes(
  bytes: Uint8Array,
  mimeType: string,
): { width: number; height: number } | null {
  // PNG: bytes 16..23 store big-endian width & height in IHDR chunk
  if (
    mimeType === 'image/png' &&
    bytes.length >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    if (width > 0 && height > 0) return { width, height };
  }

  // JPEG: scan markers for SOF0 (0xC0) / SOF1 (0xC1) / SOF2 (0xC2)
  if ((mimeType === 'image/jpeg' || mimeType === 'image/jpg') && bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) break;
      const marker = bytes[offset + 1]!;
      offset += 2;
      if (marker === 0xd9 || marker === 0xda) break;
      const segLen = ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
      if (segLen < 2) break;
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        const height = ((bytes[offset + 3] ?? 0) << 8) | (bytes[offset + 4] ?? 0);
        const width = ((bytes[offset + 5] ?? 0) << 8) | (bytes[offset + 6] ?? 0);
        if (width > 0 && height > 0) return { width, height };
        break;
      }
      offset += segLen;
    }
  }

  return null;
}

/**
 * Converts WebP/AVIF raster bytes into Figma-compatible PNG bytes, bakes CSS image filters
 * (grayscale/brightness/contrast/saturate), AND downscales ANY PNG/JPEG/GIF image exceeding
 * Figma's strict 4096×4096px limit so `figma.createImage()` succeeds!
 */
async function transcodeToPngIfNeeded(
  bytes: Uint8Array,
  mimeType: string,
  cssFilter?: string,
): Promise<{ bytes: Uint8Array; mimeType: string; width?: number; height?: number; downscaled?: boolean }> {
  if (mimeType === 'image/svg+xml' || mimeType === 'image/gif') {
    return { bytes, mimeType };
  }

  const headerDims = readImageDimensionsFromBytes(bytes, mimeType);
  const exceedsFigmaMax =
    headerDims !== null &&
    (headerDims.width > MAX_FIGMA_IMAGE_DIMENSION || headerDims.height > MAX_FIGMA_IMAGE_DIMENSION);

  if (isFigmaNativeRasterMime(mimeType) && !exceedsFigmaMax && !cssFilter) {
    return {
      bytes,
      mimeType,
      width: headerDims?.width,
      height: headerDims?.height,
    };
  }

  if (
    typeof Blob === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function' ||
    typeof Image === 'undefined'
  ) {
    return { bytes, mimeType, width: headerDims?.width, height: headerDims?.height };
  }

  const blob = new Blob([bytes as unknown as BlobPart], { type: mimeType });
  const blobUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Image decode failed'));
      el.src = blobUrl;
    });
    const raster = rasterizeElementToPng(img, img.naturalWidth, img.naturalHeight, cssFilter);
    if (raster) {
      return {
        bytes: raster.bytes,
        mimeType: 'image/png',
        width: raster.width,
        height: raster.height,
        downscaled: raster.downscaled,
      };
    }
  } catch {
    // Fall back to original bytes
  } finally {
    URL.revokeObjectURL(blobUrl);
  }
  return { bytes, mimeType, width: headerDims?.width, height: headerDims?.height };
}

/**
 * Rasterizes an inline SVG (such as a `<dotlottie-player>` SVG with embedded `<image>` tags)
 * into a crisp 2x Retina transparent PNG clamped to Figma's 4096px limit.
 */
async function rasterizeSvgWithImagesToPng(
  svgMarkup: string,
  logicalW: number,
  logicalH: number,
): Promise<{ bytes: Uint8Array; width: number; height: number } | null> {
  if (
    typeof Blob === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function' ||
    typeof Image === 'undefined'
  ) {
    return null;
  }

  const baseW = Math.max(1, Math.round(logicalW || 400));
  const baseH = Math.max(1, Math.round(logicalH || 400));
  const scale = Math.min(2, MAX_FIGMA_IMAGE_DIMENSION / Math.max(baseW, baseH));
  const targetW = Math.max(1, Math.round(baseW * scale));
  const targetH = Math.max(1, Math.round(baseH * scale));

  const blob = new Blob([svgMarkup], { type: 'image/svg+xml;charset=utf-8' });
  const blobUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('SVG rasterize decode failed'));
      el.src = blobUrl;
    });
    const raster = rasterizeElementToPng(img, targetW, targetH);
    if (raster) {
      return { bytes: raster.bytes, width: raster.width, height: raster.height };
    }
  } catch {
    // Fall back gracefully to inline SVG
  } finally {
    URL.revokeObjectURL(blobUrl);
  }
  return null;
}

/** The CSS transform of an SVG shape as an attribute, which includes its origin. */
function transformAttribute(computed: CSSStyleDeclaration): string | undefined {
  if (!computed.transform?.startsWith('matrix') || typeof DOMMatrix === 'undefined') return undefined;
  const [ox = 0, oy = 0] = computed.transformOrigin.split(' ').map(parseFloat);
  if (!Number.isFinite(ox) || !Number.isFinite(oy)) return undefined;
  // SVG draws a 3D half turn (Elementor's flipped dividers) flat.
  const { a, b, c, d, e, f } = new DOMMatrix().translate(ox, oy).multiply(new DOMMatrix(computed.transform)).translate(-ox, -oy);
  return `matrix(${[a, b, c, d, e, f].join(', ')})`;
}

/**
 * Serializes an inline <svg> element while preserving resolved dimensions and currentColor.
 */
export function extractInlineSvg(
  svgEl: SVGSVGElement,
  rect: DOMRect,
  style: CSSStyleDeclaration,
  registry: AssetRegistry,
): RawMediaInfo {
  const clone = svgEl.cloneNode(true) as SVGSVGElement;
  const width = Math.max(1, Math.round(rect.width || 24));
  const height = Math.max(1, Math.round(rect.height || 24));

  // External CSS disappears when an inline icon leaves its page. Freeze the
  // rendered paints, including CSS transitions, on the individual shapes.
  const selector = 'g,path,rect,circle,ellipse,line,polygon,polyline,use';
  const shapes = svgEl.querySelectorAll(selector);
  if (shapes.length <= 128 && !svgEl.querySelector('style')) {
    const copies = clone.querySelectorAll<SVGElement>(selector);
    shapes.forEach((shape, index) => {
      // A symbol or a shared shape takes its paint from the `<use>` that shows it.
      if (shape.closest('symbol') || (shape.closest('defs') && !shape.closest('mask,pattern,clipPath,marker'))) return;
      const computed = window.getComputedStyle(shape);
      const copy = copies[index]!;
      for (const key of ['fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin',
        'fill-opacity', 'stroke-opacity', 'fill-rule', 'opacity']) {
        const value = computed.getPropertyValue(key);
        if (value) {
          copy.style.removeProperty(key);
          copy.setAttribute(key, value.replace(/url\(\s*"?[^"#)]*#([^")]+)"?\s*\)/, 'url(#$1)'));
        }
      }
      const matrix = transformAttribute(computed);
      if (matrix) {
        copy.style.removeProperty('transform');
        copy.style.removeProperty('transform-origin');
        copy.removeAttribute('transform-origin');
        copy.setAttribute('transform', matrix);
      }
      if (!copy.style.length) copy.removeAttribute('style');
      if (computed.display === 'none' || computed.visibility === 'hidden') copy.remove();
    });
  }

  // Text sized and set by page CSS classes (also inside masks) loses its font
  // outside the page. Write the rendered font onto each text element.
  const texts = svgEl.querySelectorAll('text,tspan,textPath');
  if (texts.length <= 64) {
    const copies = clone.querySelectorAll<SVGElement>('text,tspan,textPath');
    texts.forEach((text, index) => {
      const computed = window.getComputedStyle(text);
      const copy = copies[index];
      if (!copy) return;
      for (const key of ['font-family', 'font-size', 'font-weight', 'font-style', 'letter-spacing',
        'fill', 'fill-opacity', 'text-anchor', 'dominant-baseline']) {
        const value = computed.getPropertyValue(key);
        if (!value || value === 'normal' || value.includes('url(')) continue;
        copy.style.removeProperty(key);
        copy.setAttribute(key, value);
      }
    });
    texts.forEach((text, index) => {
      if (text.localName !== 'text' || text.closest('defs,symbol,mask,clipPath,pattern,marker')) return;
      const paths = outlineSvgText(text as SVGTextElement);
      if (!paths) return;
      const computed = window.getComputedStyle(text);
      const group = document.createElementNS('http://www.w3.org/2000/svg', 'g');
      const matrix = transformAttribute(computed);
      if (matrix) group.setAttribute('transform', matrix);
      if (Number(computed.opacity) < 1) paths.forEach(path =>
        path.setAttribute('opacity', String(Number(computed.opacity) * Number(path.getAttribute('opacity') ?? 1))));
      group.append(...paths);
      copies[index]?.replaceWith(group);
    });
  }

  // The element's own movement is already part of its box on the page.
  for (const key of ['transform', 'rotate', 'scale', 'translate', 'transition']) clone.style?.removeProperty(key);
  if (clone.hasAttribute('style') && !clone.style?.length) clone.removeAttribute('style');
  freezeStops(clone, svgEl);
  inlineUses(clone, svgEl, width, height);
  inlinePaintServers(clone, svgEl);

  if (!clone.getAttribute('xmlns')) {
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  }
  if (!clone.getAttribute('width')) {
    clone.setAttribute('width', String(width));
  }
  if (!clone.getAttribute('height')) {
    clone.setAttribute('height', String(height));
  }
  if (!clone.getAttribute('viewBox')) {
    const vb = svgEl.getAttribute('viewBox');
    if (vb) {
      clone.setAttribute('viewBox', vb);
    } else {
      clone.setAttribute('viewBox', `0 0 ${width} ${height}`);
    }
  }

  // Resolve `currentColor` using computed text color so monochrome icon libraries render accurately in Figma
  const resolvedColor = style.color || '#000000';
  const rawSerialized = new XMLSerializer().serializeToString(clone);
  const withResolvedColor = rawSerialized.replace(/currentColor/gi, resolvedColor);
  const cleanSvg = sanitizeSvgMarkup(withResolvedColor);

  const asset = registry.registerInlineSvg(cleanSvg, { width, height });

  return {
    kind: 'svg',
    svgMarkup: cleanSvg,
    naturalWidth: width,
    naturalHeight: height,
    assetId: asset.id,
  };
}

/**
 * Picks the highest-resolution URL candidate from an HTML srcset / data-srcset string.
 */
function pickFirstSrcsetUrl(srcset: string | null | undefined): string {
  if (!srcset) return '';
  const candidates = srcset
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const tokens = part.split(/\s+/);
      const url = tokens[0] ?? '';
      const descriptor = tokens[1] ?? '';
      const weight = descriptor.endsWith('w')
        ? parseFloat(descriptor)
        : descriptor.endsWith('x')
          ? parseFloat(descriptor) * 1000
          : 1;
      return { url, weight: Number.isFinite(weight) ? weight : 1 };
    })
    .filter((c) => Boolean(c.url));

  if (candidates.length === 0) return '';
  candidates.sort((a, b) => b.weight - a.weight);
  return candidates[0]?.url ?? '';
}

/**
 * Resolves the actual rendered or lazy-loaded image source for an <img> element:
 *   1. img.currentSrc (browser's chosen <picture>/<srcset> variant)
 *   2. img.getAttribute('src')
 *   3. Parent <picture> <source srcset / data-srcset>
 *   4. Lazy-load attributes: data-src, data-lazy-src, data-original, data-url, data-srcset, srcset
 */
export function resolveBestImageSource(imgEl: HTMLImageElement): string {
  const current = (imgEl.currentSrc || '').trim();
  if (current && !isPlaceholderImageUrl(current)) {
    return current;
  }

  const attrSrc = (imgEl.getAttribute('src') || '').trim();
  if (attrSrc && !isPlaceholderImageUrl(attrSrc)) {
    return attrSrc;
  }

  // Check lazy-load attributes before falling back to a 1x1 gif or empty SVG placeholder
  const lazyAttrs = ['data-src', 'data-lazy-src', 'data-original', 'data-url', 'data-image'];
  for (const attr of lazyAttrs) {
    const val = (imgEl.getAttribute(attr) || '').trim();
    if (val && !isPlaceholderImageUrl(val)) return val;
  }

  const dataSrcset = pickFirstSrcsetUrl(
    imgEl.getAttribute('data-srcset') || imgEl.getAttribute('data-lazy-srcset'),
  );
  if (dataSrcset && !isPlaceholderImageUrl(dataSrcset)) return dataSrcset;

  // Inspect parent <picture><source> elements
  const parent = imgEl.parentElement;
  if (parent && parent.tagName.toLowerCase() === 'picture') {
    for (const source of Array.from(parent.querySelectorAll('source'))) {
      const candidate = pickFirstSrcsetUrl(
        source.getAttribute('srcset') || source.getAttribute('data-srcset') || source.getAttribute('data-lazy-srcset'),
      );
      if (candidate && !isPlaceholderImageUrl(candidate)) return candidate;
    }
  }

  const srcset = pickFirstSrcsetUrl(imgEl.getAttribute('srcset'));
  if (srcset && !isPlaceholderImageUrl(srcset)) return srcset;

  return current || attrSrc;
}

/**
 * Extracts an <img> element and registers it in the AssetRegistry (baking CSS filters like grayscale).
 */
export function extractImageElement(
  imgEl: HTMLImageElement,
  style: CSSStyleDeclaration,
  registry: AssetRegistry,
  warnings: CaptureWarning[],
  nodeId: string,
  unfilteredCache?: Map<string, Uint8Array>,
): RawMediaInfo {
  const src = resolveBestImageSource(imgEl);
  let absoluteUrl = '';
  if (src) {
    if (src.startsWith('data:') || src.startsWith('blob:')) {
      absoluteUrl = src;
    } else {
      try {
        absoluteUrl = new URL(src, document.baseURI).href;
      } catch {
        absoluteUrl = src;
      }
    }
  }

  const naturalW = imgEl.naturalWidth || Math.round(imgEl.clientWidth) || undefined;
  const naturalH = imgEl.naturalHeight || Math.round(imgEl.clientHeight) || undefined;
  const canvasFilter = imageFilter(imgEl, style);

  const asset = registry.registerImageUrl(
    absoluteUrl,
    'image',
    {
      width: naturalW,
      height: naturalH,
    },
    canvasFilter,
  );

  // Size SVG raster fallbacks for display. Intrinsic logo dimensions can be many
  // thousands of pixels and viewBox-only SVGs can report a tiny default size.
  if (asset.mimeType === 'image/svg+xml' && imgEl.clientWidth && imgEl.clientHeight && naturalW && naturalH) {
    const ratio = Math.min(imgEl.clientWidth / naturalW, imgEl.clientHeight / naturalH);
    asset.width = Math.max(1, Math.round(naturalW * ratio));
    asset.height = Math.max(1, Math.round(naturalH * ratio));
  }

  // If the <img> is an inline SVG data URI, return SVG media directly so Figma builds crisp vectors
  if (asset.status === 'inline-svg' && asset.svgMarkup) {
    return {
      kind: 'svg',
      src: absoluteUrl || undefined,
      alt: imgEl.alt || undefined,
      naturalWidth: naturalW,
      naturalHeight: naturalH,
      objectFit: style.objectFit || undefined,
      svgMarkup: asset.svgMarkup,
      assetId: asset.id,
    };
  }

  // Verify whether Chrome has ACTUALLY loaded `absoluteUrl` into `imgEl` (and NOT an empty
  // lazy-load placeholder like WP-Rocket's `data:image/svg+xml,<svg viewBox=...></svg>`!).
  // Never rasterize an empty placeholder canvas over a real `data-lazy-src` / `data-src` URL!
  const loadedCurrentSrc = (imgEl.currentSrc || '').trim();
  let resolvedCurrentSrc = loadedCurrentSrc;
  if (loadedCurrentSrc && !loadedCurrentSrc.startsWith('data:') && !loadedCurrentSrc.startsWith('blob:')) {
    try {
      resolvedCurrentSrc = new URL(loadedCurrentSrc, document.baseURI).href;
    } catch {
      resolvedCurrentSrc = loadedCurrentSrc;
    }
  }
  const browserLoadedTarget =
    Boolean(resolvedCurrentSrc) &&
    !isPlaceholderImageUrl(resolvedCurrentSrc) &&
    resolvedCurrentSrc === absoluteUrl;

  // If image is loaded with the REAL target URL and same-origin/CORS-clean, try immediate canvas PNG capture
  // (bakes grayscale/brightness & handles WebP/AVIF/blob cleanly!)
  if (
    browserLoadedTarget &&
    asset.status === 'remote-fallback' &&
    asset.mimeType !== 'image/svg+xml' &&
    asset.mimeType !== 'image/gif' && // Canvas would discard every frame after the first.
    imgEl.complete &&
    imgEl.naturalWidth > 0 &&
    imgEl.naturalHeight > 0
  ) {
    // Also cache unfiltered pixels under both proxy URL and unwrapped Next.js target URL
    // so identical cross-origin images on the same page can reuse these pixels with their own CSS filter!
    if (unfilteredCache && absoluteUrl) {
      const unwrapped = unwrapProxiedImageUrl(absoluteUrl);
      if (!unfilteredCache.has(absoluteUrl) || (unwrapped && !unfilteredCache.has(unwrapped))) {
        const rawRaster = canvasFilter
          ? rasterizeElementToPng(imgEl, imgEl.naturalWidth, imgEl.naturalHeight)
          : null;
        if (rawRaster) {
          unfilteredCache.set(absoluteUrl, rawRaster.bytes);
          if (unwrapped) unfilteredCache.set(unwrapped, rawRaster.bytes);
        }
      }
    }

    const raster = rasterizeElementToPng(imgEl, imgEl.naturalWidth, imgEl.naturalHeight, canvasFilter);
    if (raster) {
      if (unfilteredCache && !canvasFilter && absoluteUrl) {
        unfilteredCache.set(absoluteUrl, raster.bytes);
        const unwrapped = unwrapProxiedImageUrl(absoluteUrl);
        if (unwrapped) unfilteredCache.set(unwrapped, raster.bytes);
      }
      registry.attachEmbeddedData(asset.id, raster.bytes, 'image/png', {
        width: raster.width,
        height: raster.height,
      });
      if (raster.downscaled) {
        warnings.push({
          code: 'LARGE_IMAGE',
          nodeId,
          message: `Image "${asset.id}" exceeded 4096px and was downscaled for Figma compatibility.`,
        });
      }
    }
  }

  return {
    kind: 'img',
    src: absoluteUrl || undefined,
    alt: imgEl.alt || undefined,
    naturalWidth: naturalW,
    naturalHeight: naturalH,
    objectFit: style.objectFit || 'fill',
    objectPosition: style.objectPosition || '50% 50%',
    assetId: asset.id,
  };
}

/**
 * Extracts a <canvas> element snapshot as an embedded PNG asset when untainted.
 */
/**
 * True when a canvas reads back with no painted pixel. A WebGL canvas
 * without preserveDrawingBuffer clears after compositing, so the page shows
 * artwork while its readback is empty.
 */
export function isBlankCanvas(source: HTMLCanvasElement): boolean {
  if (!source.width || !source.height) return true;
  try {
    const probe = document.createElement('canvas');
    probe.width = 48;
    probe.height = 48;
    const ctx = probe.getContext('2d', { willReadFrequently: true });
    if (!ctx) return false;
    ctx.drawImage(source, 0, 0, 48, 48);
    const data = ctx.getImageData(0, 0, 48, 48).data;
    for (let i = 3; i < data.length; i += 4) if (data[i]! > 0) return false;
    return true;
  } catch {
    return false;
  }
}

export function extractCanvasElement(
  canvasEl: HTMLCanvasElement,
  registry: AssetRegistry,
): RawMediaInfo | undefined {
  const raster = rasterizeElementToPng(canvasEl, canvasEl.width, canvasEl.height);
  if (!raster) return undefined;
  const asset = registry.registerImageUrl(
    createDataUri('image/png', raster.bytes),
    'image',
    { width: raster.width, height: raster.height },
  );
  return {
    kind: 'canvas',
    naturalWidth: raster.width,
    naturalHeight: raster.height,
    assetId: asset.id,
  };
}

/**
 * Extracts a <video> poster image (or live decoded video frame via canvas when same-origin).
 */
export function extractVideoPosterElement(
  videoEl: HTMLVideoElement,
  style: CSSStyleDeclaration,
  registry: AssetRegistry,
): RawMediaInfo | undefined {
  // A playing video shows its own frame, often sharper than a thumbnail poster.
  const prepared = showsFrames(videoEl) ? videoFrame(videoEl) : undefined;
  const posterAttr = prepared ? '' : videoEl.poster || videoEl.getAttribute('poster') || '';
  if (posterAttr) {
    let absoluteUrl = posterAttr;
    try {
      absoluteUrl = new URL(posterAttr, document.baseURI).href;
    } catch {
      // keep raw
    }
    const asset = registry.registerImageUrl(absoluteUrl, 'image', {
      width: videoEl.videoWidth || Math.round(videoEl.clientWidth) || undefined,
      height: videoEl.videoHeight || Math.round(videoEl.clientHeight) || undefined,
    });
    return {
      kind: 'video-poster',
      src: absoluteUrl,
      alt: videoEl.getAttribute('aria-label') || 'Video Poster',
      naturalWidth: videoEl.videoWidth || undefined,
      naturalHeight: videoEl.videoHeight || undefined,
      objectFit: style.objectFit || 'cover',
      objectPosition: style.objectPosition || '50% 50%',
      assetId: asset.id,
    };
  }

  // The frame on screen: read directly, or from a CORS copy read before traversal.
  const frame = prepared ?? videoFrame(videoEl) ?? drawVideoFrame(videoEl);
  if (frame) {
    const width = videoEl.videoWidth || Math.round(videoEl.clientWidth);
    const height = videoEl.videoHeight || Math.round(videoEl.clientHeight);
    const asset = registry.registerImageUrl(frame, 'image', { width, height });
    return {
      kind: 'video-poster',
      alt: videoEl.getAttribute('aria-label') || 'Video Frame',
      naturalWidth: width || undefined,
      naturalHeight: height || undefined,
      objectFit: style.objectFit || 'cover',
      objectPosition: style.objectPosition || '50% 50%',
      assetId: asset.id,
    };
  }

  return undefined;
}

/**
 * Extracts ALL CSS background-image url(...) layers in order and registers each asset.
 */
export function extractAllBackgroundImageAssets(
  backgroundImage: string,
  registry: AssetRegistry,
  filter?: string,
): string[] {
  const urls = extractCssBackgroundUrls(backgroundImage);
  if (urls.length === 0) return [];

  const ids: string[] = [];
  for (const rawUrl of urls) {
    let resolved = rawUrl;
    if (!rawUrl.startsWith('data:')) {
      try {
        resolved = new URL(rawUrl, document.baseURI).href;
      } catch {
        continue;
      }
    }
    const asset = registry.registerImageUrl(resolved, 'background', undefined, filter);
    ids.push(asset.id);
  }
  return ids;
}

/**
 * Extracts first CSS background-image url(...) if present and registers it.
 */
export function extractBackgroundImageAsset(
  backgroundImage: string,
  registry: AssetRegistry,
): string | undefined {
  return extractAllBackgroundImageAssets(backgroundImage, registry)[0];
}

/**
 * Resolves all pending remote-fallback assets in bounded parallel batches,
 * attempting CORS fetch first and optional background SW fetch second.
 */
export async function resolvePendingAssets(
  registry: AssetRegistry,
  warnings: CaptureWarning[],
  signal: AbortSignal,
  backgroundFetcher?: BackgroundAssetFetcher,
  onProgress?: (resolved: number, total: number) => void,
  unfilteredCache?: Map<string, Uint8Array>,
): Promise<void> {
  const pending = registry
    .list()
    .filter((rec) => rec.status === 'remote-fallback' && Boolean(rec.originalUrl));


  const CONCURRENCY = 10;
  let completed = 0;

  for (let i = 0; i < pending.length; i += CONCURRENCY) {
    if (signal.aborted) break;
    const batch = pending.slice(i, i + CONCURRENCY);

    await Promise.all(
      batch.map(async (record) => {
        if (signal.aborted || !record.originalUrl) return;

        const attachTranscoded = async (rawBytes: Uint8Array, mimeCandidate: string) => {
          const detected = detectMimeFromBytes(rawBytes) ?? mimeCandidate;
          const transcoded = await transcodeToPngIfNeeded(rawBytes, detected, record.cssFilter);
          const finalMime = detectMimeFromBytes(transcoded.bytes) ?? transcoded.mimeType;

          if (finalMime !== 'image/svg+xml' && !isFigmaNativeRasterMime(finalMime)) {
            registry.markAssetStatus(
              record.id,
              'remote-fallback',
              `Format "${finalMime}" could not be transcoded to PNG/JPEG/GIF for Figma.`,
              'UNSUPPORTED',
            );
            warnings.push({
              code: 'ASSET_FETCH_FAILED',
              message: `Asset ${record.id} uses unsupported format "${finalMime}" for Figma.`,
              detail: record.originalUrl,
            });
            return;
          }

          registry.attachEmbeddedData(record.id, transcoded.bytes, finalMime, {
            width: transcoded.width,
            height: transcoded.height,
          });
        };

        // 0. Fast same-page reuse: if this URL was already loaded via a same-origin proxy (e.g. Next.js /_next/image?url=...),
        // reuse its pixels directly and bake this element's own CSS filter!
        const cachedSamePageBytes = unfilteredCache?.get(record.originalUrl);
        if (cachedSamePageBytes) {
          await attachTranscoded(cachedSamePageBytes, 'image/png');
          completed += 1;
          onProgress?.(completed, pending.length);
          return;
        }

        // 1. Try direct fetch (use same-origin credentials for same-origin URLs so authenticated page assets succeed)
        let isSameOrigin = false;
        try {
          isSameOrigin =
            record.originalUrl.startsWith('blob:') ||
            new URL(record.originalUrl, document.baseURI).origin === window.location.origin;
        } catch {
          isSameOrigin = false;
        }

        const result = await fetchAssetSafe(record.originalUrl, {
          timeoutMs: 8000,
          credentials: isSameOrigin ? 'same-origin' : 'omit',
        });

        if (result.ok && result.bytes) {
          if (unfilteredCache) {
            unfilteredCache.set(record.originalUrl, result.bytes);
            const unwrapped = unwrapProxiedImageUrl(record.originalUrl);
            if (unwrapped) unfilteredCache.set(unwrapped, result.bytes);
          }
          await attachTranscoded(result.bytes, result.mimeType ?? record.mimeType);
          completed += 1;
          onProgress?.(completed, pending.length);
          return;
        }

        // 2. If direct fetch was blocked by CORS or rejected cross-origin, try permitted background SW fetch
        if (!record.originalUrl.startsWith('blob:') && backgroundFetcher) {
          try {
            const bgResp = await backgroundFetcher(record.originalUrl);
            if (bgResp.ok && bgResp.base64) {
              const bytes = base64ToUint8Array(bgResp.base64);
              if (unfilteredCache) {
                unfilteredCache.set(record.originalUrl, bytes);
              }
              await attachTranscoded(bytes, bgResp.mimeType ?? record.mimeType);
              completed += 1;
              onProgress?.(completed, pending.length);
              return;
            }
          } catch {
            // Fall through to honest status reporting
          }
        }

        // 3. Preserve original URL & explicit failure status (never swap fake images)
        registry.markAssetStatus(record.id, result.status, result.error);
        warnings.push({
          code: result.status === 'failed-cors' ? 'CORS_ASSET_BLOCKED' : 'ASSET_FETCH_FAILED',
          message: `Asset ${record.id} could not be embedded (${result.error ?? result.status}).`,
          detail: record.originalUrl,
        });

        completed += 1;
        onProgress?.(completed, pending.length);
      }),
    );
  }

  // Figma drops embedded images and animated SVG filters. For filtered CSS
  // loops take a still halfway through the cycle, after entrance fades.
  for (const svgRec of registry.list()) {
    if (signal.aborted) break;
    if (svgRec.status !== 'inline-svg' || !svgRec.svgMarkup) continue;
    const svg = svgRec.svgMarkup;
    const animatedFilter = /<filter\b/i.test(svg) && /@keyframes\b/i.test(svg) && /\binfinite\b/i.test(svg);
    if (!animatedFilter && !svgContainsRasterImage(svg)) continue;
    const still = animatedFilter ? svg.replace(/<\/svg>\s*$/i,
      '<style>*{animation-duration:2s!important;animation-delay:-1s!important;animation-play-state:paused!important}</style></svg>') : svg;
    const raster = await rasterizeSvgWithImagesToPng(
      still,
      svgRec.width ?? 400,
      svgRec.height ?? 400,
    );
    if (raster) {
      registry.attachEmbeddedData(svgRec.id, raster.bytes, 'image/png', {
        width: raster.width,
        height: raster.height,
      });
    } else {
      warnings.push({ code: 'SVG_FALLBACK', message: 'Could not render SVG preview for ' + svgRec.id + '.' });
    }
  }
}
