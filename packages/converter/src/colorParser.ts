import { cssLength } from './backgroundLayers.js';
import type { GradientPaint, GradientStop, RGBA } from '@web2figma/shared-schema';

const NAMED_COLORS: Record<string, string> = {
  transparent: '#00000000',
  black: '#000000',
  white: '#ffffff',
  red: '#ff0000',
  green: '#008000',
  blue: '#0000ff',
  yellow: '#ffff00',
  cyan: '#00ffff',
  magenta: '#ff00ff',
  gray: '#808080',
  grey: '#808080',
  silver: '#c0c0c0',
  maroon: '#800000',
  olive: '#808000',
  lime: '#00ff00',
  aqua: '#00ffff',
  teal: '#008080',
  navy: '#000080',
  fuchsia: '#ff00ff',
  purple: '#800080',
  orange: '#ffa500',
  pink: '#ffc0cb',
  indigo: '#4b0082',
  violet: '#ee82ee',
  gold: '#ffd700',
  coral: '#ff7f50',
  salmon: '#fa8072',
  tomato: '#ff6347',
  crimson: '#dc143c',
  turquoise: '#40e0d0',
  skyblue: '#87ceeb',
  steelblue: '#4682b4',
  slategray: '#708090',
  darkgray: '#a9a9a9',
  lightgray: '#d3d3d3',
  whitesmoke: '#f5f5f5',
  ivory: '#fffff0',
  beige: '#f5f5dc',
};

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

function parseAlpha(val: string | undefined): number {
  if (!val) return 1;
  const trimmed = val.trim();
  if (trimmed.endsWith('%')) {
    return clamp01(parseFloat(trimmed) / 100);
  }
  return clamp01(parseFloat(trimmed));
}

function hslToRgb(hDeg: number, sPct: number, lPct: number): { r: number; g: number; b: number } {
  const h = (((hDeg % 360) + 360) % 360) / 360;
  const s = clamp01(sPct / 100);
  const l = clamp01(lPct / 100);

  if (s === 0) {
    return { r: l, g: l, b: l };
  }

  const hue2rgb = (p: number, q: number, t: number): number => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };

  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return {
    r: hue2rgb(p, q, h + 1 / 3),
    g: hue2rgb(p, q, h),
    b: hue2rgb(p, q, h - 1 / 3),
  };
}

function linearToSrgb(c: number): number {
  const clamped = Math.max(0, Math.min(1, c));
  return clamped <= 0.0031308
    ? 12.92 * clamped
    : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
}

/**
 * Exact Björn Ottosson OKLab -> sRGB conversion (used by Tailwind CSS v4 & modern Chrome CSSOM).
 */
function oklabToSrgb(L: number, a: number, b: number): { r: number; g: number; b: number } {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;

  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;

  const rLin = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const gLin = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const bLin = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;

  return {
    r: clamp01(linearToSrgb(rLin)),
    g: clamp01(linearToSrgb(gLin)),
    b: clamp01(linearToSrgb(bLin)),
  };
}

type Vec3 = [number, number, number];

function mul(m: number[], v: Vec3): Vec3 {
  return [
    m[0]! * v[0] + m[1]! * v[1] + m[2]! * v[2],
    m[3]! * v[0] + m[4]! * v[1] + m[5]! * v[2],
    m[6]! * v[0] + m[7]! * v[1] + m[8]! * v[2],
  ];
}

// CSS Color 4 matrices (https://www.w3.org/TR/css-color-4/#color-conversion-code).
const XYZ_D65_TO_LINEAR_SRGB = [
  3.2409699419045226, -1.537383177570094, -0.4986107602930034,
  -0.9692436362808796, 1.8759675015077202, 0.04155505740717559,
  0.05563007969699366, -0.20397695888897652, 1.0569715142428786,
];
const D50_TO_D65 = [
  0.955473421488075, -0.02309845494876471, 0.06325924320057072,
  -0.0283697093338637, 1.0099953980813041, 0.021041441191917323,
  0.012314014864481998, -0.020507649298898964, 1.330365926242124,
];
const LINEAR_P3_TO_XYZ = [
  0.4865709486482162, 0.26566769316909306, 0.1982172852343625,
  0.2289745640697488, 0.6917385218365064, 0.079286914093745,
  0, 0.04511338185890264, 1.043944368900976,
];
const LINEAR_REC2020_TO_XYZ = [
  0.6369580483012914, 0.14461690358620832, 0.1688809751641721,
  0.2627002120112671, 0.6779980715188708, 0.05930171646986196,
  0, 0.028072693049087428, 1.060985057710791,
];
const LINEAR_A98_TO_XYZ = [
  0.5766690429101305, 0.1855582379065463, 0.1882286462349947,
  0.29734497525053605, 0.6273635662554661, 0.07529145849399788,
  0.02703136138641234, 0.07068885253582723, 0.9913375368376388,
];
const LINEAR_PROPHOTO_TO_XYZ_D50 = [
  0.7977604896723027, 0.13518583717574031, 0.0313493495815248,
  0.2880711282292934, 0.7118432178101014, 0.00008565396060525902,
  0, 0, 0.8251046025104601,
];

function xyzD65ToSrgb(xyz: Vec3): { r: number; g: number; b: number } {
  const [r, g, b] = mul(XYZ_D65_TO_LINEAR_SRGB, xyz);
  return { r: clamp01(linearToSrgb(r)), g: clamp01(linearToSrgb(g)), b: clamp01(linearToSrgb(b)) };
}

/** CIE Lab (D50, as CSS lab() uses) to sRGB. */
function labToSrgb(L: number, a: number, b: number): { r: number; g: number; b: number } {
  const k = 24389 / 27;
  const e = 216 / 24389;
  const fy = (L + 16) / 116;
  const fx = a / 500 + fy;
  const fz = fy - b / 200;
  const xr = fx ** 3 > e ? fx ** 3 : (116 * fx - 16) / k;
  const yr = L > k * e ? fy ** 3 : L / k;
  const zr = fz ** 3 > e ? fz ** 3 : (116 * fz - 16) / k;
  const d50: Vec3 = [xr * 0.3457 / 0.3585, yr, zr * (1 - 0.3457 - 0.3585) / 0.3585];
  return xyzD65ToSrgb(mul(D50_TO_D65, d50));
}

function gammaToLinear(c: number, gamma: 'srgb' | 'a98' | 'prophoto' | 'rec2020'): number {
  const sign = c < 0 ? -1 : 1;
  const v = Math.abs(c);
  if (gamma === 'a98') return sign * v ** (563 / 256);
  if (gamma === 'prophoto') return v <= 16 / 512 ? c / 16 : sign * v ** 1.8;
  if (gamma === 'rec2020') {
    const alpha = 1.09929682680944;
    const beta = 0.018053968510807;
    return v < beta * 4.5 ? c / 4.5 : sign * ((v + alpha - 1) / alpha) ** (1 / 0.45);
  }
  return v <= 0.04045 ? c / 12.92 : sign * ((v + 0.055) / 1.055) ** 2.4;
}

/** A channel token: a number, a percentage of `percentOf`, or `none` (0). */
function channel(token: string, percentOf: number): number {
  if (token === 'none') return 0;
  return token.endsWith('%') ? (parseFloat(token) / 100) * percentOf : parseFloat(token);
}

/** Splits `a b c / alpha` (CSS Color 4) into channel tokens and alpha. */
function colorArgs(body: string): { parts: string[]; alpha: string | undefined } {
  const [main = '', alpha] = body.split('/');
  return { parts: main.replace(/,/g, ' ').trim().split(/\s+/).filter(Boolean), alpha: alpha?.trim() };
}

function parseAngleDegToken(token: string): number {
  const val = parseFloat(token);
  if (!Number.isFinite(val)) return 0;
  if (token.endsWith('turn')) return val * 360;
  if (token.endsWith('rad')) return (val * 180) / Math.PI;
  if (token.endsWith('grad')) return val * 0.9;
  return val;
}

/**
 * Parses a CSS color string into Figma-normalized RGBA (0..1 per channel).
 * Supports hex, rgb/rgba, CSS Color 4 space/slash syntax, hsl/hsla, oklab, oklch, color(srgb), and named colors.
 */
export function parseCssColor(raw: string | undefined): RGBA | null {
  if (!raw) return null;
  let str = raw.trim().toLowerCase();
  if (!str || str === 'none' || str === 'inherit' || str === 'initial' || str === 'unset') {
    return null;
  }

  if (str in NAMED_COLORS) {
    str = NAMED_COLORS[str]!;
  }

  // Hex formats: #rgb, #rgba, #rrggbb, #rrggbbaa
  if (str.startsWith('#')) {
    const hex = str.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0]! + hex[0]!, 16) / 255;
      const g = parseInt(hex[1]! + hex[1]!, 16) / 255;
      const b = parseInt(hex[2]! + hex[2]!, 16) / 255;
      const a = hex.length === 4 ? parseInt(hex[3]! + hex[3]!, 16) / 255 : 1;
      if ([r, g, b, a].some(Number.isNaN)) return null;
      return { r: clamp01(r), g: clamp01(g), b: clamp01(b), a: clamp01(a) };
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16) / 255;
      const g = parseInt(hex.slice(2, 4), 16) / 255;
      const b = parseInt(hex.slice(4, 6), 16) / 255;
      const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
      if ([r, g, b, a].some(Number.isNaN)) return null;
      return { r: clamp01(r), g: clamp01(g), b: clamp01(b), a: clamp01(a) };
    }
    return null;
  }

  // rgb() / rgba() (comma or space/slash CSS Color 4)
  const rgbMatch = /^rgba?\(([^)]+)\)$/.exec(str);
  if (rgbMatch && rgbMatch[1]) {
    const body = rgbMatch[1].trim();
    const slashParts = body.split('/');
    const channelParts = slashParts[0]!
      .replace(/,/g, ' ')
      .trim()
      .split(/\s+/)
      .filter(Boolean);

    if (channelParts.length >= 3) {
      const parseChannel = (token: string): number => {
        if (token.endsWith('%')) {
          return clamp01(parseFloat(token) / 100);
        }
        return clamp01(parseFloat(token) / 255);
      };
      const r = parseChannel(channelParts[0]!);
      const g = parseChannel(channelParts[1]!);
      const b = parseChannel(channelParts[2]!);
      const alphaToken = slashParts[1] ?? channelParts[3];
      const a = parseAlpha(alphaToken);
      return { r, g, b, a };
    }
  }

  // hsl() / hsla()
  const hslMatch = /^hsla?\(([^)]+)\)$/.exec(str);
  if (hslMatch && hslMatch[1]) {
    const body = hslMatch[1].trim();
    const slashParts = body.split('/');
    const parts = slashParts[0]!
      .replace(/,/g, ' ')
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (parts.length >= 3) {
      const hue = parseAngleDegToken(parts[0]!);
      const s = parseFloat(parts[1]!);
      const l = parseFloat(parts[2]!);
      const rgb = hslToRgb(hue, s, l);
      const alphaToken = slashParts[1] ?? parts[3];
      return { ...rgb, a: parseAlpha(alphaToken) };
    }
  }

  // oklab(L a b [/ alpha]) — Tailwind v4 computed color format
  const oklabMatch = /^oklab\(([^)]+)\)$/.exec(str);
  if (oklabMatch && oklabMatch[1]) {
    const body = oklabMatch[1].trim();
    const slashParts = body.split('/');
    const parts = slashParts[0]!.trim().split(/\s+/).filter(Boolean);
    if (parts.length >= 3) {
      const parseL = (t: string) => (t.endsWith('%') ? parseFloat(t) / 100 : parseFloat(t));
      const parseAB = (t: string) => (t.endsWith('%') ? (parseFloat(t) / 100) * 0.4 : parseFloat(t));
      const L = parseL(parts[0]!);
      const a = parseAB(parts[1]!);
      const b = parseAB(parts[2]!);
      if ([L, a, b].every(Number.isFinite)) {
        const rgb = oklabToSrgb(L, a, b);
        return { ...rgb, a: parseAlpha(slashParts[1]) };
      }
    }
  }

  // oklch(L C H [/ alpha]) — Tailwind v4 computed color format
  const oklchMatch = /^oklch\(([^)]+)\)$/.exec(str);
  if (oklchMatch && oklchMatch[1]) {
    const body = oklchMatch[1].trim();
    const slashParts = body.split('/');
    const parts = slashParts[0]!.trim().split(/\s+/).filter(Boolean);
    if (parts.length >= 3) {
      const L = parts[0]!.endsWith('%') ? parseFloat(parts[0]!) / 100 : parseFloat(parts[0]!);
      const C = parts[1]!.endsWith('%') ? (parseFloat(parts[1]!) / 100) * 0.4 : parseFloat(parts[1]!);
      const Hdeg = parts[2] === 'none' ? 0 : parseAngleDegToken(parts[2]!);
      if ([L, C, Hdeg].every(Number.isFinite)) {
        const rad = (Hdeg * Math.PI) / 180;
        const rgb = oklabToSrgb(L, C * Math.cos(rad), C * Math.sin(rad));
        return { ...rgb, a: parseAlpha(slashParts[1]) };
      }
    }
  }

  // lab(L a b [/ alpha]) and lch(L C H [/ alpha]): CIE Lab with a D50 white.
  // Chrome serializes many colours this way (shadcn/ui: lab(0 0 0)).
  const labMatch = /^(lab|lch)\(([^)]+)\)$/.exec(str);
  if (labMatch && labMatch[2]) {
    const { parts, alpha } = colorArgs(labMatch[2]);
    if (parts.length >= 3) {
      const L = channel(parts[0]!, 100);
      let a: number;
      let b: number;
      if (labMatch[1] === 'lab') {
        a = channel(parts[1]!, 125);
        b = channel(parts[2]!, 125);
      } else {
        const C = channel(parts[1]!, 150);
        const h = parts[2] === 'none' ? 0 : (parseAngleDegToken(parts[2]!) * Math.PI) / 180;
        a = C * Math.cos(h);
        b = C * Math.sin(h);
      }
      if ([L, a, b].every(Number.isFinite)) return { ...labToSrgb(L, a, b), a: parseAlpha(alpha) };
    }
  }

  // hwb(H W B [/ alpha])
  const hwbMatch = /^hwb\(([^)]+)\)$/.exec(str);
  if (hwbMatch && hwbMatch[1]) {
    const { parts, alpha } = colorArgs(hwbMatch[1]);
    if (parts.length >= 3) {
      const hue = parts[0] === 'none' ? 0 : parseAngleDegToken(parts[0]!);
      const w = Math.max(0, channel(parts[1]!, 100) / 100);
      const bl = Math.max(0, channel(parts[2]!, 100) / 100);
      if ([hue, w, bl].every(Number.isFinite)) {
        if (w + bl >= 1) {
          const gray = w / (w + bl);
          return { r: gray, g: gray, b: gray, a: parseAlpha(alpha) };
        }
        const base = hslToRgb(hue, 100, 50);
        const mix = (c: number) => clamp01(c * (1 - w - bl) + w);
        return { r: mix(base.r), g: mix(base.g), b: mix(base.b), a: parseAlpha(alpha) };
      }
    }
  }

  // color(<space> r g b [/ alpha])
  const colorFnMatch = /^color\(\s*([a-z0-9-]+)\s+([^)]+)\)$/.exec(str);
  if (colorFnMatch && colorFnMatch[2]) {
    const space = colorFnMatch[1]!;
    const { parts, alpha } = colorArgs(colorFnMatch[2]);
    if (parts.length >= 3) {
      const v: Vec3 = [channel(parts[0]!, 1), channel(parts[1]!, 1), channel(parts[2]!, 1)];
      if (v.every(Number.isFinite)) {
        const a = parseAlpha(alpha);
        const lin = (gamma: Parameters<typeof gammaToLinear>[1]): Vec3 =>
          [gammaToLinear(v[0], gamma), gammaToLinear(v[1], gamma), gammaToLinear(v[2], gamma)];
        let rgb: { r: number; g: number; b: number } | undefined;
        switch (space) {
          case 'srgb': rgb = { r: clamp01(v[0]), g: clamp01(v[1]), b: clamp01(v[2]) }; break;
          case 'srgb-linear': rgb = { r: clamp01(linearToSrgb(v[0])), g: clamp01(linearToSrgb(v[1])), b: clamp01(linearToSrgb(v[2])) }; break;
          case 'display-p3': rgb = xyzD65ToSrgb(mul(LINEAR_P3_TO_XYZ, lin('srgb'))); break;
          case 'rec2020': rgb = xyzD65ToSrgb(mul(LINEAR_REC2020_TO_XYZ, lin('rec2020'))); break;
          case 'a98-rgb': rgb = xyzD65ToSrgb(mul(LINEAR_A98_TO_XYZ, lin('a98'))); break;
          case 'prophoto-rgb': rgb = xyzD65ToSrgb(mul(D50_TO_D65, mul(LINEAR_PROPHOTO_TO_XYZ_D50, lin('prophoto')))); break;
          case 'xyz': case 'xyz-d65': rgb = xyzD65ToSrgb(v); break;
          case 'xyz-d50': rgb = xyzD65ToSrgb(mul(D50_TO_D65, v)); break;
        }
        if (rgb) return { ...rgb, a };
      }
    }
  }

  return null;
}

export function isVisibleColor(color: RGBA | null): color is RGBA {
  return color !== null && color.a > 0.001;
}

/**
 * Splits a CSS argument list by top-level commas (respecting parentheses).
 */
export function splitTopLevelCommas(input: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function parseDirectionAngleDeg(token: string): number | null {
  const t = token.trim().toLowerCase();
  const degMatch = /^(-?[\d.]+)(deg|rad|turn|grad)$/.exec(t);
  if (degMatch) {
    const val = parseFloat(degMatch[1]!);
    const unit = degMatch[2];
    if (unit === 'deg') return val;
    if (unit === 'turn') return val * 360;
    if (unit === 'rad') return (val * 180) / Math.PI;
    if (unit === 'grad') return val * 0.9;
  }

  if (t.startsWith('to ')) {
    const dir = t.slice(3).trim();
    switch (dir) {
      case 'top':
        return 0;
      case 'top right':
      case 'right top':
        return 45;
      case 'right':
        return 90;
      case 'bottom right':
      case 'right bottom':
        return 135;
      case 'bottom':
        return 180;
      case 'bottom left':
      case 'left bottom':
        return 225;
      case 'left':
        return 270;
      case 'top left':
      case 'left top':
        return 315;
    }
  }
  return null;
}

/**
 * Converts a CSS linear-gradient angle (0deg = bottom->top, 90deg = left->right,
 * 135deg = top-left->bottom-right, 180deg = top->bottom) into Figma's exact 2x3
 * normalized `gradientTransform` matrix (mapping Node UV (u,v) -> gradient axis g in [0,1]).
 */
function cssAngleToFigmaMatrix(angleDeg: number): [[number, number, number], [number, number, number]] {
  const rad = (angleDeg * Math.PI) / 180;
  // Direction vector along which gradient progresses from 0% -> 100% in screen coords (+X right, +Y down)
  const dx = Math.sin(rad);
  const dy = -Math.cos(rad);
  const tx = 0.5 - 0.5 * dx - 0.5 * dy;
  const ty = 0.5 + 0.5 * dy - 0.5 * dx;
  return [
    [Number(dx.toFixed(6)), Number(dy.toFixed(6)), Number(tx.toFixed(6))],
    [Number((-dy).toFixed(6)), Number(dx.toFixed(6)), Number(ty.toFixed(6))],
  ];
}

/**
 * Clips the stops to the 0..1 range Figma accepts, keeping the colour CSS
 * shows at each edge, and gives fully transparent stops their neighbour's
 * colour: CSS fades premultiplied, Figma would fade through black.
 */
function fitStops(stops: GradientStop[]): GradientStop[] {
  const at = (p: number): RGBA => {
    const next = stops.findIndex(s => s.position > p);
    if (next === 0) return stops[0]!.color;
    if (next < 0) return stops[stops.length - 1]!.color;
    const a = stops[next - 1]!, b = stops[next]!;
    const t = (p - a.position) / (b.position - a.position);
    const mix = (x: number, y: number) => x + (y - x) * t;
    return { r: mix(a.color.r, b.color.r), g: mix(a.color.g, b.color.g), b: mix(a.color.b, b.color.b), a: mix(a.color.a, b.color.a) };
  };
  const opaque = stops.flatMap((stop, i) => {
    if (stop.color.a > 0) return [stop];
    const sides = [stops[i - 1], stops[i + 1]].filter(s => s && s.color.a > 0);
    return sides.length ? sides.map(s => ({ position: stop.position, color: { ...s!.color, a: 0 } })) : [stop];
  });
  stops = opaque;
  if (stops.every(s => s.position >= 0 && s.position <= 1)) return stops;
  return [
    ...(stops[0]!.position < 0 ? [{ position: 0, color: at(0) }] : []),
    ...stops.filter(s => s.position >= 0 && s.position <= 1),
    ...(stops[stops.length - 1]!.position > 1 ? [{ position: 1, color: at(1) }] : []),
  ];
}

/** `length` is the gradient line in px; without it px stops are spread evenly. */
function parseColorStops(tokens: string[], length?: number): GradientStop[] {
  const rawStops: Array<{ color: RGBA; position?: number }> = [];

  for (const token of tokens) {
    const trimmed = token.trim();
    if (!trimmed) continue;

    // Try extracting trailing percentage e.g. "rgba(0,0,0,0.5) 45%"
    const pctMatch = /^(.*?)\s+(-?[\d.]+%)\s*$/.exec(trimmed);
    if (pctMatch) {
      const color = parseCssColor(pctMatch[1]);
      if (color) {
        rawStops.push({ color, position: parseFloat(pctMatch[2]!) / 100 });
        continue;
      }
    }

    // Try extracting trailing angle stop for conic-gradient e.g. "#ff0000 90deg" or "#00ff00 0.5turn"
    const angleMatch = /^(.*?)\s+(-?[\d.]+(?:deg|turn|rad|grad))\s*$/i.exec(trimmed);
    if (angleMatch) {
      const color = parseCssColor(angleMatch[1]);
      if (color) {
        const deg = parseAngleDegToken(angleMatch[2]!.toLowerCase());
        rawStops.push({ color, position: clamp01(deg / 360) });
        continue;
      }
    }

    const pxMatch = /^(.*?)\s+(-?[\d.]+px|calc\(.+\))\s*$/.exec(trimmed);
    if (pxMatch) {
      const color = parseCssColor(pxMatch[1]);
      if (color) {
        const px = cssLength(pxMatch[2]!, length ?? 0);
        rawStops.push({ color, position: length && px !== undefined ? px / length : px === 0 ? 0 : undefined });
        continue;
      }
    }

    const color = parseCssColor(trimmed);
    if (color) {
      rawStops.push({ color });
    }
  }

  if (rawStops.length < 2) return [];

  // Fill implicit start/end positions and interpolate missing positions
  if (rawStops[0]!.position === undefined) rawStops[0]!.position = 0;
  if (rawStops[rawStops.length - 1]!.position === undefined) {
    rawStops[rawStops.length - 1]!.position = 1;
  }

  let lastDefinedIdx = 0;
  for (let i = 1; i < rawStops.length; i++) {
    if (rawStops[i]!.position !== undefined) {
      // CSS never lets a stop sit before an earlier one: `white 30%, green 0px` is a hard edge at 30%.
      rawStops[i]!.position = Math.max(rawStops[i]!.position!, rawStops[lastDefinedIdx]!.position!);
      const gapCount = i - lastDefinedIdx;
      if (gapCount > 1) {
        const startPos = rawStops[lastDefinedIdx]!.position!;
        const endPos = rawStops[i]!.position!;
        for (let k = 1; k < gapCount; k++) {
          rawStops[lastDefinedIdx + k]!.position =
            startPos + ((endPos - startPos) * k) / gapCount;
        }
      }
      lastDefinedIdx = i;
    }
  }

  return fitStops(rawStops.map((s) => ({ position: s.position ?? 0, color: s.color })));
}

/**
 * Detects a repeating pixel-pattern `repeating-linear-gradient(...)` (e.g. `0px, 3px, 3px, 6px`)
 * used to draw custom CSS dashed/dotted divider lines via `background-size: 100% 1px; background-position: bottom;`.
 * Returns an exact Figma DASHED Stroke when matched, and prevents tiny repeating px patterns from
 * stretching into giant full-box gradient washes!
 */
export function parseRepeatingGradientDashedBorder(
  backgroundImage: string | undefined,
  backgroundSize: string | undefined,
  backgroundPosition: string | undefined,
): import('@web2figma/shared-schema').Stroke | null {
  if (!backgroundImage || !/repeating-linear-gradient\(/i.test(backgroundImage)) return null;

  // Use balanced-parenthesis extraction so nested rgba(...)/rgb(...) inside stops never truncate early!
  const layers = splitTopLevelCommas(backgroundImage);
  let inner: string | null = null;
  for (const layer of layers) {
    const trimmed = layer.trim();
    const m = /^repeating-linear-gradient\(([\s\S]+)\)$/i.exec(trimmed);
    if (m && m[1]) {
      inner = m[1];
      break;
    }
  }
  if (!inner) return null;

  const args = splitTopLevelCommas(inner);
  if (args.length < 3) return null;

  let angleDeg = 180;
  let stopStartIdx = 0;
  const maybeAngle = parseDirectionAngleDeg(args[0]!);
  if (maybeAngle !== null) {
    angleDeg = maybeAngle;
    stopStartIdx = 1;
  }

  // Extract visible stop color and px dash/gap lengths
  let dashColor: RGBA | null = null;
  const pxStops: Array<{ color: RGBA; px: number }> = [];
  for (const tok of args.slice(stopStartIdx)) {
    const pxMatch = /^(.*?)\s+(-?[\d.]+)px\s*$/i.exec(tok.trim());
    if (!pxMatch) continue;
    const c = parseCssColor(pxMatch[1]);
    const pxVal = parseFloat(pxMatch[2]!);
    if (c && Number.isFinite(pxVal)) {
      pxStops.push({ color: c, px: pxVal });
      if (!dashColor && isVisibleColor(c)) dashColor = c;
    }
  }

  if (!dashColor || pxStops.length < 2) return null;
  const maxStopPx = Math.max(...pxStops.map((s) => s.px));
  if (maxStopPx <= 0 || maxStopPx > 40) return null;

  // Determine dash & gap lengths
  const firstTransparent = pxStops.find((s) => !isVisibleColor(s.color));
  const dashLen = Math.max(1, Math.round(firstTransparent?.px ?? maxStopPx / 2));
  const gapLen = Math.max(1, Math.round(Math.max(1, maxStopPx - dashLen)));

  // Check background-size & background-position for a thin border line (<= 4px tall or wide)
  const sizeParts = (backgroundSize || '').trim().toLowerCase().split(/\s+/);
  const posLower = (backgroundPosition || '').trim().toLowerCase();
  const normAngle = ((angleDeg % 360) + 360) % 360;
  const isHorizontalLine =
    normAngle === 90 || normAngle === 270 || (sizeParts[1] && /^[\d.]+px$/.test(sizeParts[1]) && parseFloat(sizeParts[1]) <= 4);

  if (isHorizontalLine) {
    const lineH =
      sizeParts[1] && /^[\d.]+px$/.test(sizeParts[1]) ? Math.max(1, parseFloat(sizeParts[1])) : 1;
    const isTop = posLower.includes('top') || posLower.endsWith(' 0%') || posLower.endsWith(' 0px');
    return {
      color: dashColor,
      weight: lineH,
      topWeight: isTop ? lineH : 0,
      rightWeight: 0,
      bottomWeight: isTop ? 0 : lineH,
      leftWeight: 0,
      align: 'INSIDE',
      style: 'DASHED',
      dashPattern: [dashLen, gapLen],
    };
  }

  const lineW =
    sizeParts[0] && /^[\d.]+px$/.test(sizeParts[0]) ? Math.max(1, parseFloat(sizeParts[0])) : 1;
  const isRight = posLower.includes('right') || posLower.startsWith('100%');
  return {
    color: dashColor,
    weight: lineW,
    topWeight: 0,
    rightWeight: isRight ? lineW : 0,
    bottomWeight: 0,
    leftWeight: isRight ? 0 : lineW,
    align: 'INSIDE',
    style: 'DASHED',
    dashPattern: [dashLen, gapLen],
  };
}

/** The parts of a gradient, without the colour space Tailwind 4 adds: `to top in oklab`. */
function gradientArgs(inner: string): string[] {
  const args = splitTopLevelCommas(inner);
  const first = args[0]?.replace(/(^|\s)in\s+[a-z][\w-]*(\s+(shorter|longer|increasing|decreasing)\s+hue)?(?=\s|$)/i, ' ').trim();
  if (first === undefined) return args;
  return first ? [first, ...args.slice(1)] : args.slice(1);
}

/**
 * Parses a single CSS gradient token (`linear-gradient(...)` or `radial-gradient(...)`).
 */
export function parseSingleCssGradient(layer: string, box?: { width: number; height: number }): GradientPaint | null {
  const trimmed = layer.trim();
  const linearMatch = /^(repeating-)?linear-gradient\(([\s\S]+)\)$/i.exec(trimmed);
  if (linearMatch && linearMatch[2]) {
    const isRepeating = Boolean(linearMatch[1]);
    const args = gradientArgs(linearMatch[2]);
    if (args.length < 2) return null;

    // Never stretch tiny repeating px patterns (e.g. `repeating-linear-gradient(90deg, ... 3px, ... 6px)`
    // used for custom 1px dotted borders!) into giant full-box gradient fills!
    if (isRepeating) {
      const pxVals = args
        .map((a) => /(-?[\d.]+)px\s*$/i.exec(a.trim()))
        .filter(Boolean)
        .map((m) => parseFloat(m![1]!))
        .filter(Number.isFinite);
      if (pxVals.length >= 2 && Math.max(...pxVals) <= 40) {
        return null;
      }
    }

    let angleDeg = 180; // CSS default is top -> bottom
    let stopStartIdx = 0;
    const maybeAngle = parseDirectionAngleDeg(args[0]!);
    if (maybeAngle !== null) {
      angleDeg = maybeAngle;
      stopStartIdx = 1;
    }

    // `to top right` aims so that the middle colour runs through the other two corners.
    const corner = /^to\s+(?:(top|bottom)\s+(left|right)|(left|right)\s+(top|bottom))$/i.exec(args[0]!.trim());
    if (corner && box && box.width > 0 && box.height > 0) {
      const down = /bottom/i.test(corner[0]) ? 1 : -1;
      const right = /right/i.test(corner[0]) ? 1 : -1;
      angleDeg = (Math.atan2(right * box.height, -down * box.width) * 180) / Math.PI;
    }
    const rad = (angleDeg * Math.PI) / 180;
    const length = box && Math.abs(box.width * Math.sin(rad)) + Math.abs(box.height * Math.cos(rad));
    const stops = parseColorStops(args.slice(stopStartIdx), length);
    if (stops.length >= 2) {
      return {
        type: 'GRADIENT_LINEAR',
        gradientStops: stops,
        gradientTransform: linearTransform(rad, length, box) ?? cssAngleToFigmaMatrix(angleDeg),
        visible: true,
      };
    }
  }

  const radialMatch = /^(?:repeating-)?radial-gradient\(([\s\S]+)\)$/i.exec(trimmed);
  if (radialMatch && radialMatch[1]) {
    const args = gradientArgs(radialMatch[1]);
    if (args.length < 2) return null;

    // The first argument can describe the shape, its size and its centre.
    const firstIsColor = parseCssColor(args[0]) !== null || isColorStop(args[0]!);
    const shape = radialShape(firstIsColor ? '' : args[0]!, box);
    const stops = parseColorStops(firstIsColor ? args : args.slice(1), shape.length);
    if (stops.length >= 2) {
      return {
        type: 'GRADIENT_RADIAL',
        gradientStops: stops,
        gradientTransform: shape.transform,
        visible: true,
      };
    }
  }

  // conic-gradient([from angle] [at cx cy], stop1, stop2, ...) -> Native Figma GRADIENT_ANGULAR!
  const conicMatch = /^(?:repeating-)?conic-gradient\(([\s\S]+)\)$/i.exec(trimmed);
  if (conicMatch && conicMatch[1]) {
    const args = gradientArgs(conicMatch[1]);
    if (args.length < 2) return null;

    let fromAngleDeg = 0;
    let stopStartIdx = 0;
    const firstArg = args[0]!.trim().toLowerCase();
    if (firstArg.startsWith('from ') || firstArg.startsWith('at ')) {
      const fromMatch = /from\s+(-?[\d.]+(?:deg|rad|turn|grad))/i.exec(firstArg);
      if (fromMatch && fromMatch[1]) {
        fromAngleDeg = parseAngleDegToken(fromMatch[1]);
      }
      stopStartIdx = 1;
    }

    const stops = parseColorStops(args.slice(stopStartIdx));
    if (stops.length >= 2) {
      return {
        type: 'GRADIENT_ANGULAR',
        gradientStops: stops,
        gradientTransform: conicTransform(fromAngleDeg, firstArg, box),
        visible: true,
      };
    }
  }

  return null;
}

function isColorStop(arg: string): boolean {
  return parseCssColor(arg.trim().replace(/(\s+-?[\d.]+(px|%)?)+$/, '')) !== null;
}

type Matrix = GradientPaint['gradientTransform'];

/** The centre an `at x y` part gives, in px of the box. */
function gradientCentre(descriptor: string, width: number, height: number): [number, number] {
  const at = /(?:^|\s)at\s+(.+)$/i.exec(descriptor)?.[1]?.trim().toLowerCase().split(/\s+(?![^(]*\))/) ?? [];
  const named = (token: string) => ({ left: '0%', top: '0%', center: '50%', right: '100%', bottom: '100%' } as Record<string, string>)[token] ?? token;
  // Keywords can come in either order: `at top left`.
  if (/^(top|bottom)$/.test(at[0] ?? '') || /^(left|right)$/.test(at[1] ?? '')) at.splice(0, 2, at[1] ?? 'center', at[0]!);
  const read = (token: string | undefined, whole: number) => {
    const value = parseFloat(named(token ?? 'center'));
    if (!Number.isFinite(value)) return whole / 2;
    return named(token ?? 'center').endsWith('%') ? (value / 100) * whole : value;
  };
  return [read(at[0], width), read(at[1], height)];
}

const r4 = (value: number) => Number(value.toFixed(6));

/** Figma's radial gradient, moved and stretched to the ellipse CSS describes. */
function radialShape(descriptor: string, box?: { width: number; height: number }): { transform: Matrix; length?: number } {
  const { width, height } = box && box.width > 0 && box.height > 0 ? box : { width: 1, height: 1 };
  const [cx, cy] = gradientCentre(descriptor, width, height);
  const form = descriptor.replace(/(?:^|\s)at\s.+$/i, '').trim().toLowerCase();
  const lengths = form.split(/\s+/).filter(token => /^-?[\d.]+(px|%)?$/.test(token));
  const near = (centre: number, whole: number) => Math.min(Math.abs(centre), Math.abs(whole - centre));
  const far = (centre: number, whole: number) => Math.max(Math.abs(centre), Math.abs(whole - centre));
  const pick = /closest/.test(form) ? near : far;
  let rx = pick(cx, width);
  let ry = pick(cy, height);
  const size = (token: string, whole: number) => token.endsWith('%') ? (parseFloat(token) / 100) * whole : parseFloat(token);
  if (lengths.length && (box || lengths.every(token => token.endsWith('%')))) {
    rx = size(lengths[0]!, width);
    ry = lengths[1] ? size(lengths[1], height) : rx;
  } else if (/circle/.test(form)) {
    rx = ry = /side/.test(form) ? (/closest/.test(form) ? Math.min(rx, ry) : Math.max(rx, ry)) : Math.hypot(rx, ry);
  } else if (!/side/.test(form)) {
    // Through the corner, with the proportions of the ellipse that touches the sides.
    rx *= Math.SQRT2;
    ry *= Math.SQRT2;
  }
  rx = Math.max(rx, width * 1e-4);
  ry = Math.max(ry, height * 1e-4);
  const sx = (0.5 * width) / rx;
  const sy = (0.5 * height) / ry;
  return {
    transform: [[r4(sx), 0, r4(0.5 - (sx * cx) / width)], [0, r4(sy), r4(0.5 - (sy * cy) / height)]],
    ...(box && { length: rx }),
  };
}

/** A slanted gradient runs from corner to corner of its box, in the box's own proportions. */
function linearTransform(rad: number, length?: number, box?: { width: number; height: number }): Matrix | undefined {
  if (!box || !length) return undefined;
  const x = Math.sin(rad) / length;
  const y = -Math.cos(rad) / length;
  const { width, height } = box;
  // Across the gradient nothing changes, so any step works that keeps the matrix solid.
  return [
    [r4(x * width), r4(y * height), r4(0.5 - (x * width + y * height) / 2)],
    [r4(-y * width), r4(x * height), r4(0.5 - (x * height - y * width) / 2)],
  ];
}

/** Figma's angular gradient, which starts at 3 o'clock, turned to where CSS starts. */
function conicTransform(fromDeg: number, descriptor: string, box?: { width: number; height: number }): Matrix {
  if (!box || !(box.width > 0 && box.height > 0)) return cssAngleToFigmaMatrix(fromDeg);
  const { width, height } = box;
  const [cx, cy] = gradientCentre(descriptor, width, height);
  const turn = ((90 - fromDeg) * Math.PI) / 180;
  const unit = 1 / Math.min(width, height);
  const cos = Math.cos(turn) * unit;
  const sin = Math.sin(turn) * unit;
  return [
    [r4(cos * width), r4(-sin * height), r4(0.5 - cos * cx + sin * cy)],
    [r4(sin * width), r4(cos * height), r4(0.5 - sin * cx - cos * cy)],
  ];
}

/**
 * Parses the first supported CSS linear-gradient() or radial-gradient() from a background-image string.
 */
export function parseCssGradient(backgroundImage: string | undefined): GradientPaint | null {
  if (!backgroundImage || backgroundImage === 'none') return null;

  const layers = splitTopLevelCommas(backgroundImage);
  for (const layer of layers) {
    const parsed = parseSingleCssGradient(layer);
    if (parsed) return parsed;
  }

  return null;
}

/**
 * Parses ALL CSS background-image layers (gradients + url() images) in Figma bottom-to-top fill order.
 * CSS specifies the topmost layer first, whereas Figma paints index 0 at the bottom and last index on top.
 */
export function parseCssBackgroundLayers(
  backgroundImage: string | undefined,
  /** Size of the area a layer's gradient spans, for stops given in px. */
  boxOf?: (layerIndex: number) => { width: number; height: number } | undefined,
): Array<{ kind: 'gradient'; paint: GradientPaint; layerIndex: number } | { kind: 'url'; url: string; urlIndex: number; layerIndex: number }> {
  if (!backgroundImage || backgroundImage === 'none') return [];

  const layers = splitTopLevelCommas(backgroundImage);
  const parsedTopToBottom: Array<
    | { kind: 'gradient'; paint: GradientPaint; layerIndex: number }
    | { kind: 'url'; url: string; urlIndex: number; layerIndex: number }
  > = [];
  let urlIndex = 0;

  for (const [layerIndex, layer] of layers.entries()) {
    const trimmed = layer.trim();
    if (!trimmed || trimmed === 'none') continue;

    const grad = parseSingleCssGradient(trimmed, boxOf?.(layerIndex));
    if (grad) {
      parsedTopToBottom.push({ kind: 'gradient', paint: grad, layerIndex });
      continue;
    }

    const urlMatch = /url\(\s*(?:"([^"]+)"|'([^']+)'|([^)"'\s]+))\s*\)/i.exec(trimmed);
    const url = urlMatch?.[1] ?? urlMatch?.[2] ?? urlMatch?.[3];
    if (url) {
      parsedTopToBottom.push({ kind: 'url', url: url.trim(), urlIndex, layerIndex });
      urlIndex += 1;
    }
  }

  // Reverse so CSS bottom layer becomes Figma fills[0] and CSS top layer paints last on top
  return parsedTopToBottom.reverse();
}

/**
 * Extracts all url(...) references from a CSS background-image property.
 */
export function extractCssBackgroundUrls(backgroundImage: string | undefined): string[] {
  if (!backgroundImage || backgroundImage === 'none') return [];
  const urls: string[] = [];
  const regex = /url\(\s*(?:"([^"]+)"|'([^']+)'|([^)"'\s]+))\s*\)/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(backgroundImage)) !== null) {
    const url = match[1] ?? match[2] ?? match[3];
    if (url) urls.push(url.trim());
  }
  return urls;
}
