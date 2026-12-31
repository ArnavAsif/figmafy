import type { RawTypography, RGBA, Stroke, TypographyStyle } from '@web2figma/shared-schema';
import { parseCssColor } from './colorParser.js';

const GENERIC_FAMILIES = new Set([
  'sans-serif',
  'serif',
  'monospace',
  'cursive',
  'fantasy',
  'system-ui',
  'ui-sans-serif',
  'ui-serif',
  'ui-monospace',
  'ui-rounded',
  '-apple-system',
  'blinkmacsystemfont',
  'emoji',
  'math',
  'fangsong',
]);

export function splitFontFamilies(rawFontFamily: string): string[] {
  return (rawFontFamily.match(/"[^"]*"|'[^']*'|[^,'"]+/g) ?? [])
    .map((f) => f.trim().replace(/^['"]+|['"]+$/g, '').trim())
    .filter(Boolean);
}

export function isGenericFamily(family: string): boolean {
  return GENERIC_FAMILIES.has(family.toLowerCase());
}

function parseFontStack(rawFontFamily: string): { primary: string; fallbacks: string[] } {
  const parts = splitFontFamilies(rawFontFamily);

  if (parts.length === 0) {
    return { primary: 'Inter', fallbacks: ['Roboto'] };
  }

  // Prefer the first concrete (non-generic) font family if available
  const firstConcrete = parts.find((f) => !isGenericFamily(f));
  if (firstConcrete) {
    return {
      primary: firstConcrete,
      fallbacks: parts.filter((f) => f !== firstConcrete),
    };
  }

  // Map generic families to reliable Figma defaults
  const first = parts[0]!.toLowerCase();
  if (first.includes('mono')) return { primary: 'Courier New', fallbacks: ['Roboto Mono'] };
  if (first === 'serif' || first === 'ui-serif') return { primary: 'Georgia', fallbacks: ['Inter'] };
  if (first === 'system-ui' || first === 'ui-sans-serif' || first === '-apple-system' || first === 'blinkmacsystemfont') {
    return { primary: 'Segoe UI', fallbacks: ['Arial', 'Roboto'] };
  }
  return { primary: 'Arial', fallbacks: ['Roboto'] };
}

function parseFontWeight(rawWeight: string): number {
  const lower = rawWeight.trim().toLowerCase();
  if (lower === 'normal') return 400;
  if (lower === 'bold') return 700;
  if (lower === 'bolder') return 700;
  if (lower === 'lighter') return 300;
  const num = parseInt(lower, 10);
  if (Number.isFinite(num) && num >= 100 && num <= 1000) {
    return Math.round(num / 100) * 100;
  }
  return 400;
}

function parseLineHeight(
  rawLineHeight: string,
  fontSize: number,
): { lineHeightPx?: number; lineHeightPercent?: number } {
  const trimmed = rawLineHeight.trim().toLowerCase();
  if (!trimmed || trimmed === 'normal') return {};

  if (trimmed.endsWith('px')) {
    const px = parseFloat(trimmed);
    if (Number.isFinite(px) && px > 0) return { lineHeightPx: Number(px.toFixed(2)) };
  }

  if (trimmed.endsWith('%')) {
    const pct = parseFloat(trimmed);
    if (Number.isFinite(pct) && pct > 0) return { lineHeightPercent: Number(pct.toFixed(2)) };
  }

  const multiplier = parseFloat(trimmed);
  if (Number.isFinite(multiplier) && multiplier > 0) {
    return { lineHeightPx: Number((multiplier * fontSize).toFixed(2)) };
  }

  return {};
}

function parseLetterSpacing(rawSpacing: string, fontSize: number): number {
  const trimmed = rawSpacing.trim().toLowerCase();
  if (!trimmed || trimmed === 'normal') return 0;
  if (trimmed.endsWith('px')) {
    const px = parseFloat(trimmed);
    return Number.isFinite(px) ? Number(px.toFixed(3)) : 0;
  }
  if (trimmed.endsWith('em')) {
    const em = parseFloat(trimmed);
    return Number.isFinite(em) ? Number((em * fontSize).toFixed(3)) : 0;
  }
  const num = parseFloat(trimmed);
  return Number.isFinite(num) ? num : 0;
}

function mapTextAlign(rawAlign: string): 'LEFT' | 'CENTER' | 'RIGHT' | 'JUSTIFIED' {
  switch (rawAlign.trim().toLowerCase()) {
    case 'center':
    case '-webkit-center':
      return 'CENTER';
    case 'right':
    case 'end':
    case '-webkit-right':
      return 'RIGHT';
    case 'justify':
      return 'JUSTIFIED';
    default:
      return 'LEFT';
  }
}

/** The line under or through the text, with its own colour and weight when it has them. */
function decoration(raw: RawTypography, text: RGBA, fontSize: number) {
  const textDecoration = mapTextDecoration(raw.textDecoration);
  const line = textDecoration === 'NONE' ? null : parseCssColor(raw.textDecorationColor);
  // Links often keep a see-through underline to fade in on hover.
  if (line && line.a < 0.02) return { textDecoration: 'NONE' as const };
  const thickness = raw.textDecorationThickness ?? '';
  const px = thickness.endsWith('px') ? parseFloat(thickness) : thickness.endsWith('%') ? parseFloat(thickness) / 100 * fontSize : 0;
  const differs = line && Math.max(...(['r', 'g', 'b', 'a'] as const).map(c => Math.abs(line[c] - text[c]))) > 0.04;
  return {
    textDecoration,
    ...(differs && { decorationColor: line }),
    ...(textDecoration !== 'NONE' && px > 0 && { decorationThicknessPx: Math.round(px * 100) / 100 }),
  };
}

function mapTextTransform(rawTransform: string): 'ORIGINAL' | 'UPPER' | 'LOWER' | 'TITLE' {
  switch (rawTransform.trim().toLowerCase()) {
    case 'uppercase':
      return 'UPPER';
    case 'lowercase':
      return 'LOWER';
    case 'capitalize':
      return 'TITLE';
    default:
      return 'ORIGINAL';
  }
}

function mapTextDecoration(rawDecoration: string): 'NONE' | 'UNDERLINE' | 'STRIKETHROUGH' {
  const lower = rawDecoration.trim().toLowerCase();
  if (lower.includes('line-through')) return 'STRIKETHROUGH';
  if (lower.includes('underline')) return 'UNDERLINE';
  return 'NONE';
}

function parsePxOrEm(raw: string | undefined, fontSize: number): number {
  if (!raw) return 0;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed === 'normal' || trimmed === '0' || trimmed === '0px') return 0;
  if (trimmed.endsWith('px')) {
    const px = parseFloat(trimmed);
    return Number.isFinite(px) ? Number(px.toFixed(3)) : 0;
  }
  if (trimmed.endsWith('em')) {
    const em = parseFloat(trimmed);
    return Number.isFinite(em) ? Number((em * fontSize).toFixed(3)) : 0;
  }
  const num = parseFloat(trimmed);
  return Number.isFinite(num) ? num : 0;
}

function mapVerticalAlign(rawAlign: string | undefined): 'TOP' | 'CENTER' | 'BOTTOM' | undefined {
  switch ((rawAlign ?? '').trim().toLowerCase()) {
    case 'middle':
      return 'CENTER';
    case 'bottom':
    case 'text-bottom':
      return 'BOTTOM';
    case 'top':
    case 'text-top':
      return 'TOP';
    default:
      return undefined;
  }
}

export interface TypographyContext {
  text?: string;
  boxHeight?: number;
  isButtonLabel?: boolean;
}

/** The outline of `-webkit-text-stroke`. Browsers draw it centred on the letters' edge, over their fill. */
export function textStrokes({ textStroke }: RawTypography): Stroke[] {
  const color = textStroke && parseCssColor(textStroke.color);
  return color && color.a > 0 ? [{ color, weight: textStroke.width, align: 'CENTER' }] : [];
}

export function mapTypography(
  raw: RawTypography,
  context: TypographyContext = {},
): TypographyStyle {
  const { primary, fallbacks } = parseFontStack(raw.fontFamily);
  const fontSize = Number.isFinite(raw.fontSize) && raw.fontSize > 0 ? raw.fontSize : 16;
  const lineHeight = parseLineHeight(raw.lineHeight, fontSize);
  // Clear letters are only a trick for gradient text, unless an outline shows them.
  const fill = parseCssColor(raw.webkitTextFillColor);
  const color = (fill && (fill.a > 0 || raw.textStroke) ? fill : parseCssColor(raw.color)) ?? { r: 0.07, g: 0.09, b: 0.13, a: 1 };
  const fontStyle =
    raw.fontStyle.toLowerCase().includes('italic') || raw.fontStyle.toLowerCase().includes('oblique')
      ? 'ITALIC'
      : 'NORMAL';

  const wordSpacingPx = parsePxOrEm(raw.wordSpacing, fontSize);
  let paragraphIndentPx = parsePxOrEm(raw.textIndent, fontSize);
  // Inline text that continues a line started by a sibling (Stripe: an inline
  // <h2> followed by an inline <p>) starts mid-line while its later lines
  // start at the box edge. Keep that first-line offset as an indent.
  const lines = raw.measuredLines;
  const firstX = lines?.[0]?.x ?? 0;
  if (paragraphIndentPx === 0 && lines && lines.length > 1 && firstX >= 4 &&
      lines.slice(1).every((line) => Math.abs(line.x ?? 0) < 2) && mapTextAlign(raw.textAlign) === 'LEFT') {
    paragraphIndentPx = Number(firstX.toFixed(2));
  }
  const textAlignVertical = mapVerticalAlign(raw.verticalAlign);
  const whiteSpace = (raw.whiteSpace || 'normal').trim().toLowerCase();

  const textStr = context.text ?? '';
  const hasExplicitNewline = textStr.includes('\n');
  const effectiveLineHeight =
    lineHeight.lineHeightPx ??
    (lineHeight.lineHeightPercent ? (lineHeight.lineHeightPercent / 100) * fontSize : fontSize * 1.25);

  let expectedLineCount: number;
  if (raw.measuredLineCount && raw.measuredLineCount >= 1) {
    expectedLineCount = raw.measuredLineCount;
  } else if (hasExplicitNewline) {
    expectedLineCount = Math.max(2, textStr.split('\n').length);
  } else if (whiteSpace === 'nowrap' || whiteSpace === 'pre') {
    expectedLineCount = 1;
  } else if (context.boxHeight && context.boxHeight > 0 && effectiveLineHeight > 0) {
    if (context.boxHeight <= effectiveLineHeight * 1.48) {
      expectedLineCount = 1;
    } else {
      expectedLineCount = Math.max(1, Math.round(context.boxHeight / effectiveLineHeight));
    }
  } else {
    expectedLineCount = 1;
  }

  const isSingleLine =
    !hasExplicitNewline &&
    (expectedLineCount === 1 || whiteSpace === 'nowrap' || Boolean(context.isButtonLabel && expectedLineCount <= 1));

  return {
    fontFamily: primary,
    fontFallbacks: fallbacks,
    fontSize: Number(fontSize.toFixed(2)),
    fontWeight: parseFontWeight(raw.fontWeight),
    fontStyle,
    ...lineHeight,
    letterSpacingPx: parseLetterSpacing(raw.letterSpacing, fontSize),
    ...(wordSpacingPx !== 0 ? { wordSpacingPx } : {}),
    ...(paragraphIndentPx !== 0 ? { paragraphIndentPx } : {}),
    ...(textAlignVertical ? { textAlignVertical } : {}),
    textAlignHorizontal: mapTextAlign(raw.textAlign),
    textTransform: mapTextTransform(raw.textTransform),
    ...decoration(raw, color, fontSize),
    ...(raw.baselineRatio !== undefined && { baselineRatio: raw.baselineRatio }),
    whiteSpace,
    expectedLineCount,
    ...(raw.measuredLines && {
      measuredLines: raw.measuredLines.map(({ start, width, x }) => ({ start, width, ...(x !== undefined && { x }) })),
    }),
    ...(raw.direction === 'rtl' && { direction: 'RTL' as const }),
    isSingleLine,
    ...(raw.fontVariationSettings && raw.fontVariationSettings !== 'normal'
      ? { fontVariationSettings: raw.fontVariationSettings }
      : {}),
    color,
  };
}
