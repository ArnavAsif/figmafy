import { parseSingleCssGradient } from './colorParser.js';
import type { CornerRadius, DesignNode, Paint, RawElementNode } from '@web2figma/shared-schema';

/**
 * Where one CSS gradient background layer paints inside its element.
 *
 * Figma fills always cover the whole layer, but CSS sizes and positions each
 * background layer. Link underline effects (`background-size: 0 1px`, grown
 * on hover) and thin rules would otherwise paint the whole box: white bars
 * over white text in the pasted design.
 */
export type GradientPlacement =
  | { kind: 'full' }
  | { kind: 'skip' }
  | { kind: 'strip'; x: number; y: number; width: number; height: number };

/** Splits on top-level whitespace, keeping `min(100%, 18px)` together. */
/** Splits a CSS list on spaces, keeping `calc(...)` whole. */
export const lengthTokens = (value: string): string[] => tokens(value.trim());

function tokens(value: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of value.trim()) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (/\s/.test(ch) && depth === 0) {
      if (current) out.push(current);
      current = '';
    } else current += ch;
  }
  if (current) out.push(current);
  return out;
}

/**
 * Evaluates a computed CSS length such as `12px`, `50%`, `calc(100% - 4px)`
 * or `min(100%, 18.9px)`; percentages are of `reference`.
 */
export function cssLength(value: string, reference: number): number | undefined {
  const source = value.trim().toLowerCase().replace(/(-?[\d.]+)%/g, (_m, n: string) => `${(Number(n) / 100) * reference}`)
    .replace(/(-?[\d.]+)px/g, '$1');
  let i = 0;
  const peek = () => source[i];
  const skip = () => { while (/\s/.test(source[i] ?? '')) i++; };
  const number = (): number | undefined => {
    skip();
    const match = /^-?(\d+\.?\d*|\.\d+)(e-?\d+)?/.exec(source.slice(i));
    if (!match) return undefined;
    i += match[0].length;
    return Number(match[0]);
  };
  const call = (): number | undefined => {
    skip();
    const name = /^(calc|min|max|clamp)\(/.exec(source.slice(i));
    if (name) {
      i += name[0].length;
      const args: number[] = [];
      for (;;) {
        const v = sum();
        if (v === undefined) return undefined;
        args.push(v);
        skip();
        if (peek() === ',') { i++; continue; }
        if (peek() === ')') { i++; break; }
        return undefined;
      }
      if (name[1] === 'calc') return args.length === 1 ? args[0] : undefined;
      if (name[1] === 'min') return Math.min(...args);
      if (name[1] === 'max') return Math.max(...args);
      return args.length === 3 ? Math.min(Math.max(args[0]!, args[1]!), args[2]!) : undefined;
    }
    if (peek() === '(') {
      i++;
      const v = sum();
      skip();
      if (peek() !== ')') return undefined;
      i++;
      return v;
    }
    return number();
  };
  const product = (): number | undefined => {
    let left = call();
    for (;;) {
      skip();
      const op = peek();
      if (left === undefined || (op !== '*' && op !== '/')) return left;
      i++;
      const right = call();
      if (right === undefined) return undefined;
      left = op === '*' ? left * right : left / right;
    }
  };
  function sum(): number | undefined {
    let left = product();
    for (;;) {
      skip();
      const op = peek();
      if (left === undefined || (op !== '+' && op !== '-')) return left;
      i++;
      const right = product();
      if (right === undefined) return undefined;
      left = op === '+' ? left + right : left - right;
    }
  }
  const result = sum();
  skip();
  return i === source.length && result !== undefined && Number.isFinite(result) ? result : undefined;
}

const POSITION_KEYWORDS: Record<string, string> = { left: '0%', top: '0%', center: '50%', right: '100%', bottom: '100%' };

/** True when every stop of the gradient has the same colour, so tiling it equals stretching it. */
export function isUniformPaint(paint: Paint): boolean {
  if (paint.type === 'SOLID') return true;
  if (!('gradientStops' in paint)) return false;
  const [first, ...rest] = paint.gradientStops;
  if (!first) return true;
  const same = (a: number, b: number) => Math.abs(a - b) < 0.004;
  return rest.every(({ color }) => same(color.r, first.color.r) && same(color.g, first.color.g) &&
    same(color.b, first.color.b) && same(color.a, first.color.a));
}

/** Tile size of a gradient layer; undefined when the size uses unknown units. */
export function gradientSize(size: string | undefined, boxW: number, boxH: number) {
  const value = (size ?? 'auto').trim().toLowerCase();
  if (value === 'cover' || value === 'contain') return { width: boxW, height: boxH };
  const [sx = 'auto', sy = 'auto'] = tokens(value);
  const width = sx === 'auto' ? boxW : cssLength(sx, boxW);
  const height = sy === 'auto' ? boxH : cssLength(sy, boxH);
  return width === undefined || height === undefined ? undefined : { width, height };
}

function repeatAxes(repeat: string | undefined): [boolean, boolean] {
  const [x, y = x] = tokens((repeat ?? 'repeat').toLowerCase());
  if (x === 'repeat-x') return [true, false];
  if (x === 'repeat-y') return [false, true];
  return [x !== 'no-repeat', y !== 'no-repeat'];
}

/**
 * True for a gradient layer that repeats as a pattern: dots, grid lines,
 * hatching. Repeats in a hairline are dashed rules, which become strokes.
 */
export function isTiledGradient(layer: string, size: string, repeat: string, boxW: number, boxH: number): boolean {
  if (!/gradient\(/.test(layer) || /url\(/.test(layer) || boxW < 1 || boxH < 1) return false;
  const tile = gradientSize(size, boxW, boxH);
  if (!tile || tile.width < 0.5 || tile.height < 0.5) return false;
  if (/^\s*repeating-/.test(layer)) return Math.min(tile.width, tile.height, boxW, boxH) > 3;
  const [repeatX, repeatY] = repeatAxes(repeat);
  if (!(repeatX && tile.width < boxW - 0.5) && !(repeatY && tile.height < boxH - 0.5)) return false;
  const paint = parseSingleCssGradient(layer.trim(), tile);
  return !paint || !isUniformPaint(paint);
}

/** Top-left corner of a layer, given the free space (box minus tile) on each axis. */
function layerOffset(position: string | undefined, freeX: number, freeY: number) {
  const parts = tokens((position ?? '0% 0%').toLowerCase()).map((p) => POSITION_KEYWORDS[p] ?? p);
  if (parts.length === 1) parts.push('50%');
  if (parts.length !== 2) return undefined;
  const x = cssLength(parts[0]!, freeX);
  const y = cssLength(parts[1]!, freeY);
  return x === undefined || y === undefined ? undefined : { x, y };
}

/**
 * Where an image layer paints. `scale` is set when it tiles. Undefined means
 * the size is unknown (or `cover`), so Figma's own FILL/FIT/TILE is used.
 */
export function placeImageLayer(
  size: string | undefined,
  position: string | undefined,
  repeat: string | undefined,
  boxW: number,
  boxH: number,
  natural: { width?: number; height?: number } | undefined,
): { x: number; y: number; width: number; height: number; scale?: number } | undefined {
  const value = (size ?? 'auto').trim().toLowerCase();
  const natW = natural?.width, natH = natural?.height;
  if (value === 'cover' || !natW || !natH || boxW <= 0 || boxH <= 0) return undefined;
  let width: number | undefined, height: number | undefined;
  if (value === 'contain') {
    width = natW * Math.min(boxW / natW, boxH / natH);
  } else {
    const [sx = 'auto', sy = 'auto'] = tokens(value);
    width = sx === 'auto' ? undefined : cssLength(sx, boxW);
    height = sy === 'auto' ? undefined : cssLength(sy, boxH);
    if ((sx !== 'auto' && width === undefined) || (sy !== 'auto' && height === undefined)) return undefined;
    if (sx === 'auto' && sy === 'auto') width = natW;
  }
  width ??= height! * natW / natH;
  height ??= width * natH / natW;
  const at = layerOffset(position, boxW - width, boxH - height);
  if (!at) return undefined;
  const [repeatX, repeatY] = repeatAxes(repeat);
  // An image that already covers the axis shows once, whatever `repeat` says.
  const tileX = repeatX && width > 0 && !(at.x < 0.5 && at.x + width > boxW - 0.5);
  const tileY = repeatY && height > 0 && !(at.y < 0.5 && at.y + height > boxH - 0.5);
  if (!tileX && !tileY) return { ...at, width, height };
  // shortcut: tiles start at the area's corner, so a shifted pattern loses its phase;
  // upgrade to an image transform if a site needs it.
  return {
    x: tileX ? 0 : at.x, y: tileY ? 0 : at.y,
    width: tileX ? boxW : width, height: tileY ? boxH : height, scale: width / natW,
  };
}

/** Places one gradient layer in a `boxW` × `boxH` background positioning area. */
export function placeGradientLayer(
  size: string | undefined,
  position: string | undefined,
  repeat: string | undefined,
  boxW: number,
  boxH: number,
  uniform: boolean,
): GradientPlacement {
  const tile = gradientSize(size, boxW, boxH);
  // Unknown units keep the old full-box behaviour.
  if (!tile) return { kind: 'full' };
  const { width, height } = tile;
  if (width < 0.5 || height < 0.5) return { kind: 'skip' };

  const [repeatX, repeatY] = repeatAxes(repeat);

  const coversX = width >= boxW - 0.5;
  const coversY = height >= boxH - 0.5;
  if ((coversX || repeatX) && (coversY || repeatY)) {
    // A tiled pattern (grid lines, dots) cannot be one Figma gradient.
    if (!uniform && ((repeatX && !coversX) || (repeatY && !coversY))) return { kind: 'skip' };
    return { kind: 'full' };
  }

  const at = layerOffset(position, boxW - width, boxH - height);
  if (!at) return { kind: 'full' };
  const { x: px, y: py } = at;

  let x = repeatX ? 0 : px;
  let y = repeatY ? 0 : py;
  let right = repeatX ? boxW : px + width;
  let bottom = repeatY ? boxH : py + height;
  if (!uniform && (repeatX || repeatY)) return { kind: 'skip' };
  // The browser clips background painting to the box.
  x = Math.max(0, x);
  y = Math.max(0, y);
  right = Math.min(boxW, right);
  bottom = Math.min(boxH, bottom);
  if (right - x < 0.5 || bottom - y < 0.5) return { kind: 'skip' };
  return { kind: 'strip', x, y, width: right - x, height: bottom - y };
}

export interface BackgroundStrip {
  paint: Paint;
  x: number;
  y: number;
  width: number;
  height: number;
  /** The padding box, for an image that runs past it and must be cropped. */
  clip?: { x: number; y: number; width: number; height: number };
  /** The strip fills the whole element, so it takes the element's corners. */
  full?: boolean;
}

/** A painted part of the element's background, drawn under its content. */
export function backgroundStripNode(raw: RawElementNode, strip: BackgroundStrip, index: number,
  corners: CornerRadius): DesignNode {
  const square = { topLeft: 0, topRight: 0, bottomRight: 0, bottomLeft: 0 };
  const node: DesignNode = {
    id: `${raw.id}-bg${index}`,
    type: 'RECTANGLE',
    name: 'Background',
    x: strip.x,
    y: strip.y,
    width: Math.max(0.5, strip.width),
    height: Math.max(0.5, strip.height),
    reconstructionStrategy: 'EDITABLE',
    fills: [strip.paint],
    strokes: [],
    effects: [],
    opacity: 1,
    cornerRadius: strip.full ? corners : square,
    clipping: false,
    layoutMode: 'NONE',
    layoutPositioning: 'ABSOLUTE',
    primaryAxisSizingMode: 'FIXED',
    counterAxisSizingMode: 'FIXED',
    padding: { top: 0, right: 0, bottom: 0, left: 0 },
    itemSpacing: 0,
    constraints: { horizontal: 'MIN', vertical: 'MIN' },
    children: [],
    metadata: { sourceTag: raw.tag, sourceClasses: raw.classNames, isPseudo: raw.isPseudo },
  };
  const { clip } = strip;
  if (!clip) return node;
  return {
    ...node, ...clip, id: `${node.id}-clip`, type: 'FRAME', fills: [], clipping: true, cornerRadius: corners,
    children: [{ ...node, x: strip.x - clip.x, y: strip.y - clip.y }],
  };
}
