import type { AssetRegistry } from '@web2figma/asset-manager';
import type { RawElementNode } from '@web2figma/shared-schema';

/**
 * Inline SVGs whose look Figma's SVG import cannot rebuild.
 *
 * Figma reads `<mask>` as an alpha mask while SVG masks use luminance, so a
 * white rect with black text (a knockout, Docker's footer wordmark) imports
 * as a solid block. Filters and HTML in `<foreignObject>` are dropped. These
 * are kept as pictures of how the browser drew them.
 */
export function svgNeedsPixels(svg: SVGSVGElement, markup = ''): boolean {
  if (svg.querySelector('filter, foreignObject')) return true;
  // Figma has no text on a path. Normally its letters are shapes by now.
  if (/<textPath/i.test(markup)) return true;
  // A plain white mask is an alpha mask in Figma too. Text, pictures or any
  // darker paint inside it cut holes that Figma cannot reproduce.
  for (const mask of Array.from(svg.querySelectorAll('mask'))) {
    if (mask.querySelector('text, image, foreignObject, use')) return true;
    for (const shape of Array.from(mask.querySelectorAll<SVGElement>('path, rect, circle, ellipse, polygon, polyline, line'))) {
      const fill = getComputedStyle(shape).fill;
      const rgb = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(fill);
      if (fill !== 'none' && (!rgb || Number(rgb[1]) < 250 || Number(rgb[2]) < 250 || Number(rgb[3]) < 250)) return true;
    }
  }
  return false;
}

const MAX_SIDE = 4096;

const FONT_LIMIT = 3 * 1024 * 1024;

function familyKey(family: string) {
  return family.replace(/["']/g, '').trim().toLowerCase();
}

function toBase64(bytes: Uint8Array) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/**
 * An SVG drawn as an image cannot use the page's web fonts. Returns
 * `@font-face` rules with the font files inlined for the families and
 * weights the markup's text uses, from fonts the page already loaded.
 */
export async function inlineSvgFontFaces(markup: string, signal: AbortSignal): Promise<string> {
  const wanted = new Map<string, Set<number>>();
  for (const match of markup.matchAll(/<(?:text|tspan|textPath)\b[^>]*>/g)) {
    const tag = match[0];
    const family = /font-family="([^"]+)"/.exec(tag)?.[1]?.replace(/&quot;/g, '"');
    if (!family) continue;
    const weight = Number(/font-weight="(\d+)"/.exec(tag)?.[1] ?? 400);
    for (const name of family.split(',')) {
      const key = familyKey(name);
      if (!key) continue;
      const weights = wanted.get(key) ?? new Set<number>();
      weights.add(weight);
      wanted.set(key, weights);
    }
  }
  if (!wanted.size) return '';
  const requested = new Set(performance.getEntriesByType('resource').map(entry => entry.name));
  const faces: Array<{ family: string; weight: string; style: string; url: string }> = [];
  const scan = (rules: CSSRuleList, base: string) => {
    for (const rule of Array.from(rules)) {
      if (rule instanceof CSSFontFaceRule) {
        const family = familyKey(rule.style.fontFamily);
        const weights = wanted.get(family);
        if (!weights) continue;
        const weight = rule.style.fontWeight || '400';
        const [min = 400, max = min] = weight.split(/\s+/).map(w => w === 'bold' ? 700 : Number(w) || 400);
        if (![...weights].some(w => w >= min && w <= max)) continue;
        for (const src of rule.style.getPropertyValue('src').matchAll(/url\(\s*["']?([^"')]+)/gi)) {
          const url = new URL(src[1]!, base).href;
          if (!/^https?:/i.test(url) || !requested.has(url)) continue;
          faces.push({ family: rule.style.fontFamily, weight, style: rule.style.fontStyle || 'normal', url });
          break;
        }
      } else if ('cssRules' in rule && (rule as CSSGroupingRule).cssRules) {
        scan((rule as CSSGroupingRule).cssRules, base);
      }
    }
  };
  for (const sheet of Array.from(document.styleSheets)) {
    try { scan(sheet.cssRules, sheet.href || document.baseURI); } catch { /* Cross-origin sheet */ }
  }
  let total = 0;
  const rules: string[] = [];
  for (const face of faces.slice(0, 6)) {
    try {
      const response = await fetch(face.url, { signal, credentials: 'omit', cache: 'force-cache' });
      if (!response.ok) continue;
      const bytes = new Uint8Array(await response.arrayBuffer());
      total += bytes.length;
      if (!bytes.length || total > FONT_LIMIT) break;
      const format = /\.woff2(?:[?#]|$)/i.test(face.url) ? 'woff2' : /\.woff(?:[?#]|$)/i.test(face.url) ? 'woff'
        : /\.otf(?:[?#]|$)/i.test(face.url) ? 'opentype' : 'truetype';
      const family = face.family.replace(/[<>&]/g, '');
      rules.push(`@font-face{font-family:${family};font-weight:${face.weight};font-style:${face.style};` +
        `src:url(data:font/${format === 'opentype' ? 'otf' : format === 'truetype' ? 'ttf' : format};base64,${toBase64(bytes)}) format("${format}")}`);
    } catch {
      if (signal.aborted) break;
    }
  }
  return rules.join('');
}

/** Draws SVG markup to a PNG data URI at up to 2x, or undefined. */
export async function rasterizeSvgMarkup(markup: string, width: number, height: number): Promise<string | undefined> {
  const url = URL.createObjectURL(new Blob([markup], { type: 'image/svg+xml' }));
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('svg decode'));
      img.src = url;
    });
    const scale = Math.min(2, MAX_SIDE / Math.max(width, height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/png');
  } catch {
    return undefined;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Replaces each SVG's markup with a picture of it. */
export async function rasterizePixelSvgs(
  nodes: Iterable<[SVGSVGElement, RawElementNode]>,
  registry: AssetRegistry,
  signal: AbortSignal,
): Promise<number> {
  let done = 0;
  for (const [svg, node] of nodes) {
    if (signal.aborted) break;
    const markup = node.media?.kind === 'svg' ? node.media.svgMarkup : undefined;
    if (!markup) continue;
    const { width, height } = node.geometry;
    const fonts = await inlineSvgFontFaces(markup, signal).catch(() => '');
    const drawn = fonts ? markup.replace(/<svg\b[^>]*>/, open => `${open}<style>${fonts}</style>`) : markup;
    const png = await rasterizeSvgMarkup(drawn, width, height);
    if (!png) continue;
    const asset = registry.registerImageUrl(png, 'image', { width, height });
    if (asset.status !== 'embedded') continue;
    node.media = { kind: 'canvas', assetId: asset.id, alt: svg.getAttribute('aria-label') || 'Graphic' };
    done++;
  }
  return done;
}
