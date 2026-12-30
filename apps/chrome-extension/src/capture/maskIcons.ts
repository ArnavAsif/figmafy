import { base64ToUint8Array, fetchAssetSafe, type AssetRegistry } from '@web2figma/asset-manager';
import type { RawElementNode } from '@web2figma/shared-schema';
import type { BackgroundAssetFetcher } from '../assets/mediaExtractor.js';

/**
 * Icons drawn as `background-color` cut out by `mask-image: url(icon.svg)`
 * (Docker's search button, many icon fonts' CSS replacements). Figma has no
 * CSS masks, so without this the icon arrives as a solid square.
 */
export interface MaskIcon {
  url: string;
  color: string;
  size: string;
  position: string;
}

const MAX_ICON_PX = 512;

function maskValue(style: CSSStyleDeclaration, name: string): string {
  return style.getPropertyValue(name) || style.getPropertyValue('-webkit-' + name);
}

/** The URL of a computed `url("...")` value that is the only mask layer. */
export function singleMaskUrl(image: string): string | undefined {
  const value = image.trim();
  const open = /^url\(\s*(["']?)/.exec(value);
  if (!open) return undefined;
  const quote = open[1];
  let i = open[0].length;
  let url = '';
  for (; i < value.length; i++) {
    const ch = value[i]!;
    if (ch === '\\' && i + 1 < value.length) { url += value[++i]; continue; }
    if (quote ? ch === quote : ch === ')' || /\s/.test(ch)) break;
    url += ch;
  }
  if (i >= value.length) return undefined;
  // Only `)` may follow: another layer means a composed mask, which stays a plain clip.
  return /^["']?\s*\)$/.test(value.slice(i)) && url ? url : undefined;
}

/** Reads a single-layer url() mask over a plain colour, or undefined. */
export function readMaskIcon(style: CSSStyleDeclaration, width: number, height: number): MaskIcon | undefined {
  const image = maskValue(style, 'mask-image');
  if (!image || image === 'none') return undefined;
  // Framer writes an empty second layer: `url(icon.svg), none`.
  const url = singleMaskUrl(image.replace(/(?:\s*,\s*none)+\s*$/, ''));
  if (!url || width <= 0 || height <= 0 || width > MAX_ICON_PX || height > MAX_ICON_PX) return undefined;
  if (style.backgroundImage && style.backgroundImage !== 'none') return undefined;
  const color = style.backgroundColor;
  if (!color || /rgba\([^)]*,\s*0\)$|transparent/.test(color)) return undefined;
  let resolved: string;
  try {
    resolved = new URL(url, document.baseURI).href;
  } catch {
    return undefined;
  }
  return {
    url: resolved,
    color,
    size: maskValue(style, 'mask-size').split(',')[0]!.trim() || 'auto',
    position: maskValue(style, 'mask-position').split(',')[0]!.trim() || '0% 0%',
  };
}

function lengthOf(token: string, box: number, image: number): number | null {
  if (token === 'auto') return null;
  if (token.endsWith('%')) return (parseFloat(token) / 100) * box;
  const px = parseFloat(token);
  return Number.isFinite(px) ? px : image;
}

/** Where the mask image lands inside the element box, per mask-size and mask-position. */
export function placeMask(icon: Pick<MaskIcon, 'size' | 'position'>, boxW: number, boxH: number, imgW: number, imgH: number) {
  const ratio = imgW / imgH;
  let w = imgW;
  let h = imgH;
  const size = icon.size.trim();
  if (size === 'contain' || size === 'cover') {
    const scale = size === 'contain' ? Math.min(boxW / imgW, boxH / imgH) : Math.max(boxW / imgW, boxH / imgH);
    w = imgW * scale;
    h = imgH * scale;
  } else {
    const [a = 'auto', b = 'auto'] = size.split(/\s+/);
    const sw = lengthOf(a, boxW, imgW);
    const sh = lengthOf(b, boxH, imgH);
    if (sw !== null && sh !== null) { w = sw; h = sh; } else if (sw !== null) { w = sw; h = sw / ratio; } else if (sh !== null) { h = sh; w = sh * ratio; }
  }
  const keywords: Record<string, string> = { left: '0%', top: '0%', center: '50%', right: '100%', bottom: '100%' };
  const parts = icon.position.trim().split(/\s+/).map(p => keywords[p] ?? p);
  if (parts.length === 1) parts.push('50%');
  const offset = (token: string, free: number) => token.endsWith('%') ? (parseFloat(token) / 100) * free : parseFloat(token) || 0;
  return { x: offset(parts[0]!, boxW - w), y: offset(parts[1]!, boxH - h), w, h };
}

async function loadBytes(url: string, fetcher?: BackgroundAssetFetcher): Promise<Uint8Array | undefined> {
  if (url.startsWith('data:')) {
    const comma = url.indexOf(',');
    const meta = url.slice(5, comma);
    const body = url.slice(comma + 1);
    if (meta.endsWith(';base64')) return base64ToUint8Array(body);
    let text = body;
    try { text = decodeURIComponent(body); } catch { /* raw markup in a `;utf8,` URI */ }
    return new TextEncoder().encode(text);
  }
  const direct = await fetchAssetSafe(url, { timeoutMs: 6000, credentials: 'omit' });
  if (direct.ok && direct.bytes) return direct.bytes;
  if (!fetcher) return undefined;
  const viaWorker = await fetcher(url).catch(() => undefined);
  return viaWorker?.ok && viaWorker.base64 ? base64ToUint8Array(viaWorker.base64) : undefined;
}

/** An SVG's own size: width/height in px, else its viewBox. */
export function svgSize(markup: string): { width: number; height: number } | undefined {
  const tag = /<svg\b[^>]*>/i.exec(markup)?.[0];
  if (!tag) return undefined;
  const attr = (name: string) => new RegExp(`\\s${name}\\s*=\\s*["']([^"']*)["']`, 'i').exec(tag)?.[1];
  const length = (v?: string) => v && /^\s*[\d.]+(px)?\s*$/.test(v) ? parseFloat(v) : undefined;
  const box = attr('viewBox')?.trim().split(/[\s,]+/).map(Number);
  const vw = box?.length === 4 && box[2]! > 0 ? box[2]! : undefined;
  const vh = box?.length === 4 && box[3]! > 0 ? box[3]! : undefined;
  let width = length(attr('width'));
  let height = length(attr('height'));
  if (width === undefined && height !== undefined && vw && vh) width = height * vw / vh;
  if (height === undefined && width !== undefined && vw && vh) height = width * vh / vw;
  width ??= vw;
  height ??= vh;
  return width && height ? { width, height } : undefined;
}

async function tint(bytes: Uint8Array, icon: MaskIcon, boxW: number, boxH: number): Promise<string | undefined> {
  const head = new TextDecoder().decode(bytes.slice(0, 2048));
  const svg = head.includes('<svg');
  const blobUrl = URL.createObjectURL(new Blob([bytes as BlobPart], svg ? { type: 'image/svg+xml' } : {}));
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('decode'));
      el.src = blobUrl;
    });
    const scale = Math.min(4, Math.max(2, 128 / Math.max(boxW, boxH)));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(boxW * scale));
    canvas.height = Math.max(1, Math.round(boxH * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;
    const intrinsic = svg ? svgSize(head) : undefined;
    const place = placeMask(icon, boxW, boxH, intrinsic?.width ?? (img.naturalWidth || boxW),
      intrinsic?.height ?? (img.naturalHeight || boxH));
    ctx.scale(scale, scale);
    ctx.drawImage(img, place.x, place.y, place.w, place.h);
    ctx.globalCompositeOperation = 'source-in';
    ctx.fillStyle = icon.color;
    ctx.fillRect(0, 0, boxW, boxH);
    return canvas.toDataURL('image/png');
  } catch {
    return undefined;
  } finally {
    URL.revokeObjectURL(blobUrl);
  }
}

/** Replaces each mask icon's solid fill with the tinted icon image. */
export async function bakeMaskIcons(
  root: RawElementNode,
  registry: AssetRegistry,
  signal: AbortSignal,
  fetcher?: BackgroundAssetFetcher,
): Promise<number> {
  const nodes: RawElementNode[] = [];
  const visit = (node: RawElementNode) => {
    if (node.maskIcon) nodes.push(node);
    node.children.forEach(visit);
  };
  visit(root);
  const cache = new Map<string, Promise<string | undefined>>();
  let baked = 0;
  for (const node of nodes.slice(0, 300)) {
    if (signal.aborted) break;
    const icon = node.maskIcon!;
    delete node.maskIcon;
    const { width, height } = node.geometry;
    const key = [icon.url, icon.color, icon.size, icon.position, Math.round(width), Math.round(height)].join('|');
    let png = cache.get(key);
    if (!png) {
      png = loadBytes(icon.url, fetcher).then(bytes => bytes && tint(bytes, icon, width, height));
      cache.set(key, png);
    }
    const dataUri = await png;
    if (!dataUri) continue;
    node.backgroundAssetId = registry.registerImageUrl(dataUri, 'background', { width, height }).id;
    node.backgroundAssetIds = undefined;
    Object.assign(node.visual, {
      backgroundColor: 'rgba(0, 0, 0, 0)',
      backgroundImage: 'none',
      backgroundSize: '100% 100%',
      backgroundPosition: '0% 0%',
      backgroundRepeat: 'no-repeat',
    });
    baked += 1;
  }
  return baked;
}
