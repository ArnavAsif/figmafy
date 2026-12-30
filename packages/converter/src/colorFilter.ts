import type { DesignNode, RGBA } from '@web2figma/shared-schema';
import { parseCssColor } from './colorParser.js';

/** One row per channel: the shares of red, green and blue, then a constant. */
type Step = [number, number, number, number][];

const share = (value: string, fallback = 1) => {
  const number = parseFloat(value);
  if (!Number.isFinite(number)) return fallback;
  return value.trim().endsWith('%') ? number / 100 : number;
};
const same = (scale: number, add = 0): Step => [[scale, 0, 0, add], [0, scale, 0, add], [0, 0, scale, add]];

function degrees(value: string): number {
  const number = parseFloat(value) || 0;
  if (/turn$/i.test(value)) return number * 360;
  if (/grad$/i.test(value)) return number * 0.9;
  return /rad$/i.test(value) ? number * 180 / Math.PI : number;
}

function stepOf(name: string, args: string): Step | undefined {
  const amount = Math.max(0, share(args));
  const left = 1 - Math.min(1, amount);
  switch (name) {
    case 'invert': return same(1 - 2 * Math.min(1, amount), Math.min(1, amount));
    case 'brightness': return same(amount);
    case 'contrast': return same(amount, 0.5 - amount / 2);
    case 'grayscale': return [
      [0.2126 + 0.7874 * left, 0.7152 - 0.7152 * left, 0.0722 - 0.0722 * left, 0],
      [0.2126 - 0.2126 * left, 0.7152 + 0.2848 * left, 0.0722 - 0.0722 * left, 0],
      [0.2126 - 0.2126 * left, 0.7152 - 0.7152 * left, 0.0722 + 0.9278 * left, 0]];
    case 'sepia': return [
      [0.393 + 0.607 * left, 0.769 - 0.769 * left, 0.189 - 0.189 * left, 0],
      [0.349 - 0.349 * left, 0.686 + 0.314 * left, 0.168 - 0.168 * left, 0],
      [0.272 - 0.272 * left, 0.534 - 0.534 * left, 0.131 + 0.869 * left, 0]];
    case 'saturate': return [
      [0.213 + 0.787 * amount, 0.715 - 0.715 * amount, 0.072 - 0.072 * amount, 0],
      [0.213 - 0.213 * amount, 0.715 + 0.285 * amount, 0.072 - 0.072 * amount, 0],
      [0.213 - 0.213 * amount, 0.715 - 0.715 * amount, 0.072 + 0.928 * amount, 0]];
    case 'hue-rotate': {
      const turn = degrees(args) * Math.PI / 180, c = Math.cos(turn), s = Math.sin(turn);
      return [
        [0.213 + c * 0.787 - s * 0.213, 0.715 - c * 0.715 - s * 0.715, 0.072 - c * 0.072 + s * 0.928, 0],
        [0.213 - c * 0.213 + s * 0.143, 0.715 + c * 0.285 + s * 0.14, 0.072 - c * 0.072 - s * 0.283, 0],
        [0.213 - c * 0.213 - s * 0.787, 0.715 - c * 0.715 + s * 0.715, 0.072 + c * 0.928 + s * 0.072, 0]];
    }
    default: return undefined;
  }
}

export type ColorFilter = (color: RGBA) => RGBA;

/** What the colour functions of a CSS `filter` do to one flat colour; undefined without any. */
export function parseColorFilter(filter: string | undefined): ColorFilter | undefined {
  if (!filter || filter === 'none') return undefined;
  // Shadows may hold brackets of their own; none of the colour functions do.
  const steps = [...filter.replace(/drop-shadow\((?:[^()]|\([^()]*\))*\)/gi, '').matchAll(/([a-z-]+)\(([^()]*)\)/gi)]
    .flatMap(([, name, args]) => stepOf(name!.toLowerCase(), args!.trim()) ?? []);
  if (!steps.length) return undefined;
  return color => {
    let now = [color.r, color.g, color.b];
    for (let i = 0; i < steps.length; i += 3) {
      now = steps.slice(i, i + 3).map(([r, g, b, add]) =>
        Math.max(0, Math.min(1, r * now[0]! + g * now[1]! + b * now[2]! + add)));
    }
    return { r: now[0]!, g: now[1]!, b: now[2]!, a: color.a };
  };
}

function css({ r, g, b, a }: RGBA): string {
  const [x, y, z] = [r, g, b].map(value => Math.round(value * 255));
  return a >= 0.999 ? `rgb(${x},${y},${z})` : `rgba(${x},${y},${z},${Number(a.toFixed(4))})`;
}

/** Repaints the colours of an SVG. One with pictures inside keeps those as they are. */
export function filterSvgColors(markup: string, filter: ColorFilter): string {
  const repaint = (value: string) => {
    const text = value.trim();
    if (/^(none|inherit|initial|unset|transparent|context-\w+)$|^(url|var)\(/i.test(text)) return value;
    const color = /^currentcolor$/i.test(text) ? { r: 0, g: 0, b: 0, a: 1 } : parseCssColor(text);
    return color ? css(filter(color)) : value;
  };
  const painted = markup
    .replace(/(\s(?:fill|stroke|stop-color|flood-color|lighting-color)\s*=\s*)(["'])([^"']*)\2/gi,
      (_, name: string, quote: string, value: string) => `${name}${quote}${repaint(value)}${quote}`)
    .replace(/((?:^|[\s;{"'])(?:fill|stroke|stop-color|flood-color|lighting-color)\s*:\s*)([^;}"'!]+)/gi,
      (_, name: string, value: string) => `${name}${repaint(value)}`);
  // Shapes without a paint are black, also inside the filter.
  return painted.replace(/<svg\b[^>]*>/i, tag =>
    /\sfill\s*=/i.test(tag) ? tag : tag.replace(/^<svg/i, `<svg fill="${css(filter({ r: 0, g: 0, b: 0, a: 1 }))}"`));
}

function repaintValue(value: unknown, filter: ColorFilter): unknown {
  if (Array.isArray(value)) return value.map(item => repaintValue(item, filter));
  if (!value || typeof value !== 'object') return value;
  const color = value as Partial<RGBA>;
  if (typeof color.r === 'number' && typeof color.g === 'number' && typeof color.b === 'number') return filter(value as RGBA);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, repaintValue(item, filter)]));
}

/** Applies a CSS colour filter to a layer and all it holds. Pictures are filtered while they are read. */
export function filterLayerColors(node: DesignNode, filter: ColorFilter): DesignNode {
  const { children, svgMarkup, svgAssetId, metadata, ...own } = node;
  if (node.isMask) return node;
  return {
    ...repaintValue(own, filter) as typeof own,
    ...(metadata && { metadata }),
    // The asset still has the colours of its file.
    ...(svgMarkup ? { svgMarkup: filterSvgColors(svgMarkup, filter) } : svgAssetId ? { svgAssetId } : {}),
    children: children.map(child => filterLayerColors(child, filter)),
  } as DesignNode;
}
