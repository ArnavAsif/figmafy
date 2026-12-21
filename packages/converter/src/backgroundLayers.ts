import type { DesignNode, Paint, RawElementNode } from '@web2figma/shared-schema';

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

/** Places one gradient layer in a `boxW` × `boxH` background positioning area. */
export function placeGradientLayer(
  size: string | undefined,
  position: string | undefined,
  repeat: string | undefined,
  boxW: number,
  boxH: number,
  uniform: boolean,
): GradientPlacement {
  const sizeValue = (size ?? 'auto').trim().toLowerCase();
  let width = boxW;
  let height = boxH;
  if (sizeValue !== 'cover' && sizeValue !== 'contain') {
    const [sx = 'auto', sy = 'auto'] = tokens(sizeValue);
    const w = sx === 'auto' ? boxW : cssLength(sx, boxW);
    const h = sy === 'auto' ? boxH : cssLength(sy, boxH);
    // Unknown units keep the old full-box behaviour.
    if (w === undefined || h === undefined) return { kind: 'full' };
    width = w;
    height = h;
  }
  if (width < 0.5 || height < 0.5) return { kind: 'skip' };

  const repeatTokens = tokens((repeat ?? 'repeat').toLowerCase());
  const repeatX = repeatTokens[0] === 'repeat-x' ? true : repeatTokens[0] === 'repeat-y' ? false
    : repeatTokens[0] !== 'no-repeat';
  const repeatY = repeatTokens[0] === 'repeat-y' ? true : repeatTokens[0] === 'repeat-x' ? false
    : (repeatTokens[1] ?? repeatTokens[0]) !== 'no-repeat';

  const coversX = width >= boxW - 0.5;
  const coversY = height >= boxH - 0.5;
  if ((coversX || repeatX) && (coversY || repeatY)) {
    // A tiled pattern (grid lines, dots) cannot be one Figma gradient.
    if (!uniform && ((repeatX && !coversX) || (repeatY && !coversY))) return { kind: 'skip' };
    return { kind: 'full' };
  }

  const parts = tokens((position ?? '0% 0%').toLowerCase()).map((p) => POSITION_KEYWORDS[p] ?? p);
  if (parts.length === 1) parts.push('50%');
  if (parts.length !== 2) return { kind: 'full' };
  const px = cssLength(parts[0]!, boxW - width);
  const py = cssLength(parts[1]!, boxH - height);
  if (px === undefined || py === undefined) return { kind: 'full' };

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
}

/** A painted part of the element's background, drawn under its content. */
export function backgroundStripNode(raw: RawElementNode, strip: BackgroundStrip, index: number): DesignNode {
  return {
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
    cornerRadius: { topLeft: 0, topRight: 0, bottomRight: 0, bottomLeft: 0 },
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
}
