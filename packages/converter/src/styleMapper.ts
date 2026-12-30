import type {
  CaptureOptions,
  CaptureWarning,
  CornerRadius,
  Effect,
  FigmaBlendMode,
  Paint,
  RawAssetRecord,
  RawElementNode,
  Stroke,
} from '@web2figma/shared-schema';
import {
  isVisibleColor,
  parseCssBackgroundLayers,
  parseCssColor,
  parseRepeatingGradientDashedBorder,
  splitTopLevelCommas,
} from './colorParser.js';
import { parseColorFilter } from './colorFilter.js';
import { clipFromShapes, parseCssClipPath, type ParsedClipPath } from './clipPathMapper.js';
import { gradientSize, isUniformPaint, placeGradientLayer, placeImageLayer, type BackgroundStrip } from './backgroundLayers.js';

export interface MappedStyles {
  fills: Paint[];
  /** Fills clipped to text via `background-clip: text` (applied to Figma TextNode.fills, NEVER the container box!) */
  textClippedFills: Paint[];
  strokes: Stroke[];
  effects: Effect[];
  cornerRadius: CornerRadius;
  clipping: boolean;
  opacity: number;
  rotation: number;
  /** True pre-transform local box size when CSS rotation/skew inflated getBoundingClientRect()'s AABB */
  localWidth?: number;
  localHeight?: number;
  /** Parsed CSS `clip-path` vector / mask alternative when supported */
  parsedClipPath?: ParsedClipPath;
  blendMode: FigmaBlendMode;
  unsupportedCss: Record<string, string>;
  /** Gradient layers that paint only part of the box (underlines, rules), drawn as child rectangles. */
  backgroundStrips?: BackgroundStrip[];
}

function mapBackgroundScaleMode(
  bgSize: string,
  bgRepeat: string,
): 'FILL' | 'FIT' | 'CROP' | 'TILE' {
  const size = bgSize.toLowerCase().trim();
  const repeat = bgRepeat.toLowerCase().trim();
  if (size === 'contain') return 'FIT';
  if (size === 'cover') return 'FILL';
  if (repeat === 'repeat' || repeat === 'repeat-x' || repeat === 'repeat-y') {
    return 'TILE';
  }
  return 'FILL';
}

export function mapObjectFitToScaleMode(
  objectFit: string | undefined,
): 'FILL' | 'FIT' | 'CROP' | 'TILE' {
  switch ((objectFit ?? '').toLowerCase().trim()) {
    case 'contain':
    case 'scale-down':
      return 'FIT';
    case 'cover':
      return 'FILL';
    case 'none':
      return 'CROP';
    default:
      return 'FILL';
  }
}

export function mapBlendMode(rawBlendMode: string | undefined): FigmaBlendMode {
  switch ((rawBlendMode ?? '').toLowerCase().trim()) {
    case 'darken':
      return 'DARKEN';
    case 'multiply':
      return 'MULTIPLY';
    case 'color-burn':
      return 'COLOR_BURN';
    case 'lighten':
      return 'LIGHTEN';
    case 'screen':
      return 'SCREEN';
    case 'color-dodge':
      return 'COLOR_DODGE';
    case 'overlay':
      return 'OVERLAY';
    case 'soft-light':
      return 'SOFT_LIGHT';
    case 'hard-light':
      return 'HARD_LIGHT';
    case 'difference':
      return 'DIFFERENCE';
    case 'exclusion':
      return 'EXCLUSION';
    case 'hue':
      return 'HUE';
    case 'saturation':
      return 'SATURATION';
    case 'color':
      return 'COLOR';
    case 'luminosity':
      return 'LUMINOSITY';
    default:
      return 'PASS_THROUGH';
  }
}

/**
 * Decomposes a CSS 2D transform `matrix(a, b, c, d, tx, ty)` into a clockwise rotation angle in degrees
 * plus true pre-transform local dimensions when rotation or thin-strip skew inflates getBoundingClientRect()'s AABB.
 * Flags 3D transforms or general non-strip skews as unsupported CSS for transparent reporting.
 */
export function extractTransformRotation(
  transform: string | undefined,
  offsetWidth?: number,
  offsetHeight?: number,
): {
  rotationDeg: number;
  localWidth?: number;
  localHeight?: number;
  unsupported?: string;
} {
  if (!transform || transform === 'none') {
    return { rotationDeg: 0 };
  }

  const trimmed = transform.trim();
  if (trimmed.startsWith('matrix3d(')) {
    // Handle planar 3D matrices (e.g. `perspective(1500px)` / `translate3d(...)` GPU layers on carousels)
    // cleanly without raising false UNSUPPORTED_CSS warnings when there is no X/Y 3D tilt!
    const m3d = /^matrix3d\(\s*([^)]+)\s*\)$/i.exec(trimmed);
    if (m3d && m3d[1]) {
      const nums = m3d[1].split(',').map((n) => parseFloat(n.trim()));
      if (nums.length === 16 && nums.every(Number.isFinite)) {
        const a = nums[0]!;
        const b = nums[1]!;
        const m2 = nums[2]!;
        const c = nums[4]!;
        const d = nums[5]!;
        const m6 = nums[6]!;
        const m8 = nums[8]!;
        const m9 = nums[9]!;
        const isPlanar =
          Math.abs(m2) < 0.01 &&
          Math.abs(m6) < 0.01 &&
          Math.abs(m8) < 0.01 &&
          Math.abs(m9) < 0.01;
        if (isPlanar) {
          const dot = Math.abs(a * c + b * d);
          if (dot <= 0.05) {
            const angleRad = Math.atan2(b, a);
            const deg = Number(((angleRad * 180) / Math.PI).toFixed(2));
            return { rotationDeg: Math.abs(deg) < 0.05 ? 0 : deg };
          }
        }
      }
    }
    return { rotationDeg: 0, unsupported: trimmed };
  }

  const m2d = /^matrix\(\s*([^)]+)\s*\)$/i.exec(trimmed);
  if (m2d && m2d[1]) {
    const nums = m2d[1].split(',').map((n) => parseFloat(n.trim()));
    if (nums.length === 6 && nums.every(Number.isFinite)) {
      const [a, b, c, d] = nums as [number, number, number, number, number, number];
      const dot = Math.abs(a * c + b * d);
      const isSkewed = dot > 0.05;
      const hasDims =
        typeof offsetWidth === 'number' &&
        typeof offsetHeight === 'number' &&
        offsetWidth > 0 &&
        offsetHeight > 0;

      // Exact geometric equivalence for thin 1D strips under CSS skewX/skewY (e.g. `w-[2px] h-full skewX(-10deg)`):
      // Without this, getBoundingClientRect() inflates a 2px-wide skewed hairline into a 227px-wide translucent band!
      if (isSkewed && hasDims) {
        const isVerticalThinStrip =
          offsetWidth <= 16 && offsetHeight > offsetWidth * 4 && Math.abs(b) < 0.01 && Math.abs(c) > 0.01;
        if (isVerticalThinStrip) {
          const thetaRad = Math.atan2(-c, d);
          const deg = Number(((thetaRad * 180) / Math.PI).toFixed(2));
          const len = offsetHeight * Math.hypot(c, d);
          const thickness = Math.max(0.5, (offsetWidth * Math.abs(a * d)) / Math.hypot(c, d));
          return {
            rotationDeg: Math.abs(deg) < 0.05 ? 0 : deg,
            localWidth: Number(thickness.toFixed(2)),
            localHeight: Number(len.toFixed(2)),
          };
        }

        const isHorizontalThinStrip =
          offsetHeight <= 16 && offsetWidth > offsetHeight * 4 && Math.abs(c) < 0.01 && Math.abs(b) > 0.01;
        if (isHorizontalThinStrip) {
          const thetaRad = Math.atan2(b, a);
          const deg = Number(((thetaRad * 180) / Math.PI).toFixed(2));
          const len = offsetWidth * Math.hypot(a, b);
          const thickness = Math.max(0.5, (offsetHeight * Math.abs(a * d)) / Math.hypot(a, b));
          return {
            rotationDeg: Math.abs(deg) < 0.05 ? 0 : deg,
            localWidth: Number(len.toFixed(2)),
            localHeight: Number(thickness.toFixed(2)),
          };
        }
      }

      const angleRad = Math.atan2(b, a);
      const deg = Number(((angleRad * 180) / Math.PI).toFixed(2));
      const cleanDeg = Math.abs(deg) < 0.05 ? 0 : deg;
      const localWidth =
        !isSkewed && cleanDeg !== 0 && hasDims
          ? Number((offsetWidth * Math.hypot(a, b)).toFixed(2))
          : undefined;
      const localHeight =
        !isSkewed && cleanDeg !== 0 && hasDims
          ? Number((offsetHeight * Math.hypot(c, d)).toFixed(2))
          : undefined;

      return {
        rotationDeg: cleanDeg,
        ...(localWidth !== undefined ? { localWidth } : {}),
        ...(localHeight !== undefined ? { localHeight } : {}),
        ...(isSkewed ? { unsupported: trimmed } : {}),
      };
    }
  }

  // Handle raw rotate(Ndeg) in unit tests or non-computed styles
  const rotMatch = /rotate\(\s*(-?[\d.]+)deg\s*\)/i.exec(trimmed);
  if (rotMatch && rotMatch[1]) {
    const deg = parseFloat(rotMatch[1]);
    if (Number.isFinite(deg)) {
      return { rotationDeg: Number(deg.toFixed(2)) };
    }
  }

  return { rotationDeg: 0 };
}

/**
 * Parses a single CSS box-shadow or text-shadow token into a Figma DROP_SHADOW or INNER_SHADOW effect.
 */
function parseSingleShadow(rawShadow: string, allowSpread: boolean): Effect | null {
  const trimmed = rawShadow.trim();
  if (!trimmed || trimmed === 'none') return null;

  let working = trimmed;
  let isInset = false;

  if (allowSpread && /\binset\b/i.test(working)) {
    isInset = true;
    working = working.replace(/\binset\b/gi, '').trim();
  }

  // Extract functional color (rgb/rgba/hsl/hsla/oklab/oklch/color) first if present
  let colorStr: string | undefined;
  const funcColorMatch =
    /(rgba?\([^)]+\)|hsla?\([^)]+\)|hwb\([^)]+\)|(?:ok)?lab\([^)]+\)|(?:ok)?lch\([^)]+\)|color\([^)]+\))/i.exec(working);
  if (funcColorMatch && funcColorMatch[1]) {
    colorStr = funcColorMatch[1];
    working = working.replace(funcColorMatch[1], '').trim();
  }

  const tokens = working.split(/\s+/).filter(Boolean);
  const lengths: number[] = [];

  for (const tok of tokens) {
    if (/^-?[\d.]+(px|rem|em)?$/i.test(tok)) {
      const val = parseFloat(tok);
      if (Number.isFinite(val)) lengths.push(val);
    } else if (!colorStr) {
      colorStr = tok;
    }
  }

  if (lengths.length < 2) return null;

  const offsetX = lengths[0] ?? 0;
  const offsetY = lengths[1] ?? 0;
  const blur = Math.max(0, lengths[2] ?? 0);
  const spread = allowSpread ? (lengths[3] ?? 0) : 0;

  const parsedColor = parseCssColor(colorStr) ?? { r: 0, g: 0, b: 0, a: 0.25 };
  if (parsedColor.a <= 0.001) return null;

  return {
    type: isInset ? 'INNER_SHADOW' : 'DROP_SHADOW',
    visible: true,
    color: parsedColor,
    offset: { x: offsetX, y: offsetY },
    radius: blur,
    spread,
  };
}

export function parseBoxShadows(boxShadow: string | undefined): Effect[] {
  if (!boxShadow || boxShadow === 'none') return [];
  const effects: Effect[] = [];
  for (const part of splitTopLevelCommas(boxShadow)) {
    const parsed = parseSingleShadow(part, true);
    if (parsed) effects.push(parsed);
  }
  return effects;
}

export function parseTextShadows(textShadow: string | undefined): Effect[] {
  if (!textShadow || textShadow === 'none') return [];
  const effects: Effect[] = [];
  for (const part of splitTopLevelCommas(textShadow)) {
    const parsed = parseSingleShadow(part, false);
    if (parsed) effects.push(parsed);
  }
  return effects;
}

/**
 * Extracts parenthesis-balanced CSS `filter` function calls (e.g. `drop-shadow(rgba(...) 0px 14px 18px)`, `blur(8px)`).
 */
function parseCssFilterFunctions(rawFilter: string): Array<{ name: string; args: string; full: string }> {
  const fns: Array<{ name: string; args: string; full: string }> = [];
  let i = 0;
  const len = rawFilter.length;
  while (i < len) {
    while (i < len && /\s/.test(rawFilter[i]!)) i += 1;
    if (i >= len) break;
    const start = i;
    while (i < len && /[a-zA-Z-]/.test(rawFilter[i]!)) i += 1;
    const name = rawFilter.slice(start, i).toLowerCase();
    if (i >= len || rawFilter[i] !== '(') {
      while (i < len && !/\s/.test(rawFilter[i]!)) i += 1;
      continue;
    }
    const argsStart = i + 1;
    let depth = 0;
    while (i < len) {
      if (rawFilter[i] === '(') depth += 1;
      else if (rawFilter[i] === ')') {
        depth -= 1;
        if (depth === 0) {
          fns.push({
            name,
            args: rawFilter.slice(argsStart, i).trim(),
            full: rawFilter.slice(start, i + 1),
          });
          i += 1;
          break;
        }
      }
      i += 1;
    }
  }
  return fns;
}

/**
 * Maps CSS `outline: <color> <style> <width>` into a Figma OUTSIDE stroke when no border exists.
 */
function parseOutlineStroke(rawOutline: string | undefined): Stroke | null {
  if (!rawOutline || rawOutline === 'none') return null;
  const trimmed = rawOutline.trim();
  if (/\b(?:none|hidden)\b/i.test(trimmed)) return null;

  let working = trimmed;
  let colorStr: string | undefined;
  const funcMatch =
    /(rgba?\([^)]+\)|hsla?\([^)]+\)|hwb\([^)]+\)|(?:ok)?lab\([^)]+\)|(?:ok)?lch\([^)]+\)|color\([^)]+\))/i.exec(working);
  if (funcMatch && funcMatch[1]) {
    colorStr = funcMatch[1];
    working = working.replace(funcMatch[1], '').trim();
  }

  let width = 0;
  let style: 'SOLID' | 'DASHED' | 'DOTTED' = 'SOLID';
  for (const tok of working.split(/\s+/).filter(Boolean)) {
    const lower = tok.toLowerCase();
    if (/^[\d.]+px$/i.test(lower)) {
      width = parseFloat(lower);
    } else if (lower === 'dashed') {
      style = 'DASHED';
    } else if (lower === 'dotted') {
      style = 'DOTTED';
    } else if (lower === 'solid' || lower === 'double' || lower === 'groove' || lower === 'ridge') {
      style = 'SOLID';
    } else if (!colorStr) {
      colorStr = tok;
    }
  }

  if (width <= 0) return null;
  const color = parseCssColor(colorStr);
  if (!isVisibleColor(color)) return null;

  const dashPattern =
    style === 'DASHED'
      ? [Math.max(4, width * 3), Math.max(3, width * 2)]
      : style === 'DOTTED'
        ? [Math.max(1, width), Math.max(2, width * 2)]
        : undefined;

  return {
    color,
    weight: width,
    align: 'OUTSIDE',
    style,
    ...(dashPattern ? { dashPattern } : {}),
  };
}

function mapBorderStrokes(raw: RawElementNode, options: CaptureOptions): Stroke[] {
  if (!options.includeBordersAndShadows) return [];

  const { borderTop, borderRight, borderBottom, borderLeft } = raw.visual;
  const sides = [borderTop, borderRight, borderBottom, borderLeft];
  const visibleSides = sides.filter(
    (s) =>
      s.width > 0 &&
      s.style !== 'none' &&
      s.style !== 'hidden' &&
      isVisibleColor(parseCssColor(s.color)),
  );

  if (visibleSides.length === 0) return [];

  const primary = visibleSides[0]!;
  const color = parseCssColor(primary.color);
  if (!isVisibleColor(color)) return [];

  const tw = borderTop.style !== 'none' && borderTop.style !== 'hidden' ? borderTop.width : 0;
  const rw = borderRight.style !== 'none' && borderRight.style !== 'hidden' ? borderRight.width : 0;
  const bw =
    borderBottom.style !== 'none' && borderBottom.style !== 'hidden' ? borderBottom.width : 0;
  const lw = borderLeft.style !== 'none' && borderLeft.style !== 'hidden' ? borderLeft.width : 0;

  const uniform = tw === rw && rw === bw && bw === lw;
  const maxWeight = Math.max(tw, rw, bw, lw);

  const styleLower = primary.style.toLowerCase();
  let strokeStyle: 'SOLID' | 'DASHED' | 'DOTTED' = 'SOLID';
  let dashPattern: number[] | undefined;
  if (styleLower === 'dashed') {
    strokeStyle = 'DASHED';
    dashPattern = [Math.max(4, maxWeight * 3), Math.max(3, maxWeight * 2)];
  } else if (styleLower === 'dotted') {
    strokeStyle = 'DOTTED';
    dashPattern = [Math.max(1, maxWeight), Math.max(2, maxWeight * 2)];
  }

  return [
    {
      color,
      weight: uniform ? tw : maxWeight,
      ...(uniform
        ? {}
        : {
            topWeight: tw,
            rightWeight: rw,
            bottomWeight: bw,
            leftWeight: lw,
          }),
      align: 'INSIDE',
      style: strokeStyle,
      ...(dashPattern ? { dashPattern } : {}),
    },
  ];
}

/** Turns paints that only show in a rim of the box into inside strokes. */
function ringStrokes(paints: Paint[], side: { top: number; right: number; bottom: number; left: number }): Stroke[] {
  const weight = Math.max(side.top, side.right, side.bottom, side.left);
  if (weight <= 0) return [];
  const even = [side.top, side.right, side.bottom, side.left].every(v => Math.abs(v - weight) < 0.05);
  return paints.map(paint => ({
    color: paint.type === 'SOLID' ? paint.color
      : 'gradientStops' in paint ? paint.gradientStops[0]!.color : { r: 0, g: 0, b: 0, a: 1 },
    ...(paint.type === 'SOLID' ? {} : { paint }),
    weight,
    ...(even ? {} : { topWeight: side.top, rightWeight: side.right, bottomWeight: side.bottom, leftWeight: side.left }),
    align: 'INSIDE' as const,
    style: 'SOLID' as const,
  }));
}

/**
 * Maps CSS visual properties into Figma fills (solid + stacked gradients + stacked background images),
 * strokes, effects (box-shadows + blur + backdrop-filter BACKGROUND_BLUR), corner radii,
 * clipping, blendMode, rotation, and unsupported CSS metadata.
 */
export function mapVisualStyles(
  raw: RawElementNode,
  options: CaptureOptions,
  warnings: CaptureWarning[],
  rawAssets: Record<string, RawAssetRecord> = {},
): MappedStyles {
  const fills: Paint[] = [];
  const textClippedFills: Paint[] = [];
  const unsupportedCss: Record<string, string> = {};

  const bgClipNorm = (raw.visual.backgroundClip ?? '').trim().toLowerCase();
  const textFillNorm = (raw.typography.webkitTextFillColor ?? '').trim().toLowerCase();
  const isTextClip =
    bgClipNorm.includes('text') ||
    ((textFillNorm === 'transparent' || textFillNorm === 'rgba(0, 0, 0, 0)') &&
      raw.visual.backgroundImage.toLowerCase().includes('gradient'));
  const fillTarget = isTextClip ? textClippedFills : fills;

  // 1. Solid background color sits at the bottom of the fill stack
  if (options.extractColors) {
    const bgColor = parseCssColor(raw.visual.backgroundColor);
    if (isVisibleColor(bgColor)) {
      fillTarget.push({
        type: 'SOLID',
        color: bgColor,
        visible: true,
      });
    }
  }

  // 2. Multi-layer CSS background-image stack (gradients + multiple background images in exact paint order)
  const bgAssetIds = raw.backgroundAssetIds ?? (raw.backgroundAssetId ? [raw.backgroundAssetId] : []);
  const bgSizes = splitTopLevelCommas(raw.visual.backgroundSize || 'auto');
  const bgRepeats = splitTopLevelCommas(raw.visual.backgroundRepeat || 'repeat');
  const bgPositions = splitTopLevelCommas(raw.visual.backgroundPosition || '0% 0%');
  // CSS repeats the size/position/repeat lists to match the image layers.
  const ofLayer = (list: string[], index: number) => list.length ? list[index % list.length] : undefined;
  let sawBgImage = false;
  const backgroundStrips: BackgroundStrip[] = [];
  const borderLeft = raw.visual.borderLeft?.width ?? 0;
  const borderTop = raw.visual.borderTop?.width ?? 0;
  const boxW = raw.geometry.width - borderLeft - (raw.visual.borderRight?.width ?? 0);
  const boxH = raw.geometry.height - borderTop - (raw.visual.borderBottom?.width ?? 0);

  const bgLayers = parseCssBackgroundLayers(raw.visual.backgroundImage,
    (index) => gradientSize(ofLayer(bgSizes, index), boxW, boxH));
  const box = { x: borderLeft, y: borderTop, width: boxW, height: boxH };
  // Strips paint above every fill, so once one layer needs a strip, the layers over it do too.
  const paintWhole = (paint: Paint) => {
    if (backgroundStrips.length && !isTextClip) backgroundStrips.push({ paint, ...box, full: true });
    else fillTarget.push(paint);
  };

  // `background-clip: padding-box, border-box` under a transparent border is a
  // gradient border: the lower layer only shows in the border's width.
  const clips = splitTopLevelCommas(bgClipNorm);
  const rimmed = clips.length > 1 && clips[0] === 'padding-box' && borderLeft > 0 &&
    !isVisibleColor(parseCssColor(raw.visual.borderLeft.color));
  const rim: Paint[] = [];

  for (const layer of bgLayers) {
    if (layer.kind === 'gradient' && rimmed && ofLayer(clips, layer.layerIndex) === 'border-box') {
      rim.push(layer.paint);
      continue;
    }
    if (layer.kind === 'gradient' && options.extractColors) {
      const placement = placeGradientLayer(
        ofLayer(bgSizes, layer.layerIndex), ofLayer(bgPositions, layer.layerIndex),
        ofLayer(bgRepeats, layer.layerIndex), boxW, boxH, isUniformPaint(layer.paint));
      if (placement.kind === 'full' || isTextClip) {
        paintWhole(layer.paint);
      } else if (placement.kind === 'strip') {
        backgroundStrips.push({ paint: layer.paint, x: borderLeft + placement.x, y: borderTop + placement.y,
          width: placement.width, height: placement.height });
      }
    } else if (layer.kind === 'url' && options.includeBackgroundImages) {
      const assetId = bgAssetIds[layer.urlIndex] ?? (layer.urlIndex === 0 ? raw.backgroundAssetId : undefined);
      if (assetId) {
        const sizeVal = ofLayer(bgSizes, layer.layerIndex) ?? 'auto';
        const repeatVal = ofLayer(bgRepeats, layer.layerIndex) ?? 'repeat';
        const asset = rawAssets[assetId];
        // SVG backgrounds are drawn as vectors elsewhere; an image-set's file size is not its CSS size.
        const at = isTextClip || !asset || asset.svgMarkup || asset.mimeType === 'image/svg+xml' ||
          raw.visual.backgroundImage.includes('image-set(') ? undefined
          : placeImageLayer(sizeVal, ofLayer(bgPositions, layer.layerIndex), repeatVal, boxW, boxH, asset);
        const paint: Paint = {
          type: 'IMAGE',
          imageAssetId: assetId,
          scaleMode: at ? (at.scale ? 'TILE' : 'FILL') : mapBackgroundScaleMode(sizeVal, repeatVal),
          ...(at?.scale ? { scalingFactor: at.scale } : {}),
          visible: true,
        };
        sawBgImage = true;
        const right = at && at.x + at.width, bottom = at && at.y + at.height;
        if (!at || (Math.abs(at.x) < 1 && Math.abs(at.y) < 1 &&
            Math.abs(right! - boxW) < 1 && Math.abs(bottom! - boxH) < 1)) {
          paintWhole(paint);
        } else if (at.width >= 0.5 && at.height >= 0.5 && at.x < boxW && at.y < boxH && right! > 0 && bottom! > 0) {
          const spills = at.x < -0.5 || at.y < -0.5 || right! > boxW + 0.5 || bottom! > boxH + 0.5;
          backgroundStrips.push({ paint, x: borderLeft + at.x, y: borderTop + at.y,
            width: at.width, height: at.height, ...(spills ? { clip: box } : {}) });
        }
      }
    }
  }

  // Fallback for raw captures that attached backgroundAssetId without full CSS url() string
  if (options.includeBackgroundImages && !sawBgImage && raw.backgroundAssetId) {
    fillTarget.push({
      type: 'IMAGE',
      imageAssetId: raw.backgroundAssetId,
      scaleMode: mapBackgroundScaleMode(raw.visual.backgroundSize, raw.visual.backgroundRepeat),
      visible: true,
    });
  }

  // 3. Strokes (borders, repeating-linear-gradient dashed divider lines, or CSS outline as OUTSIDE stroke)
  const strokes = mapBorderStrokes(raw, options);
  const ring = raw.visual.maskRing;
  if (ring) {
    // The mask leaves only the rim of the background: that is a border.
    if (options.includeBordersAndShadows) strokes.unshift(...ringStrokes(fills, ring));
    fills.length = 0;
    backgroundStrips.length = 0;
  }
  if (rim.length && options.includeBordersAndShadows) {
    strokes.push(...ringStrokes(rim, { top: borderTop, right: raw.visual.borderRight.width,
      bottom: raw.visual.borderBottom.width, left: borderLeft }));
  }
  if (strokes.length === 0 && options.includeBordersAndShadows) {
    const dashedBgStroke = parseRepeatingGradientDashedBorder(
      raw.visual.backgroundImage,
      raw.visual.backgroundSize,
      raw.visual.backgroundPosition,
    );
    if (dashedBgStroke) {
      strokes.push(dashedBgStroke);
    } else {
      const outlineStroke = parseOutlineStroke(raw.visual.outline);
      if (outlineStroke) strokes.push(outlineStroke);
    }
  }

  // 4. Effects (box-shadows + filter blur + filter drop-shadow + backdrop-filter BACKGROUND_BLUR)
  const effects: Effect[] = [];
  if (options.includeBordersAndShadows) {
    effects.push(...parseBoxShadows(raw.visual.boxShadow));
    // An outline drawn as `box-shadow: 0 0 0 1px` round a box without a fill:
    // Figma has no shape there to cast it from, and would shade the text.
    const painted = fills.some(fill => fill.visible !== false && (fill.type !== 'SOLID' || fill.color.a > 0));
    const ring = effects.findIndex(effect => 'spread' in effect && (effect.spread ?? 0) > 0 && !effect.radius && !effect.offset?.x && !effect.offset?.y);
    const line = effects[ring];
    if (line?.color && !painted && !strokes.length && (line.type === 'DROP_SHADOW' || line.type === 'INNER_SHADOW')) {
      effects.splice(ring, 1);
      strokes.push({ color: line.color, weight: line.spread ?? 1, align: line.type === 'DROP_SHADOW' ? 'OUTSIDE' : 'INSIDE', style: 'SOLID' });
    }
  }

  if (raw.visual.filter && raw.visual.filter !== 'none') {
    const filterFns = parseCssFilterFunctions(raw.visual.filter);
    const unhandledFilters: string[] = [];
    for (const fn of filterFns) {
      if (fn.name === 'blur') {
        const radius = parseFloat(fn.args);
        if (Number.isFinite(radius) && radius > 0) {
          effects.push({
            type: 'LAYER_BLUR',
            visible: true,
            radius,
          });
        }
      } else if (fn.name === 'drop-shadow') {
        if (options.includeBordersAndShadows) {
          const dropShadow = parseSingleShadow(fn.args, false);
          if (dropShadow) {
            effects.push(dropShadow);
          }
        }
      } else if (!parseColorFilter(fn.full)) {
        // Colour filters repaint the finished layer (filterLayerColors).
        unhandledFilters.push(fn.full);
      }
    }
    if (unhandledFilters.length > 0) {
      unsupportedCss.filter = unhandledFilters.join(' ');
    }
  }

  if (raw.visual.backdropFilter && raw.visual.backdropFilter !== 'none') {
    const bgBlurMatch = /blur\(([\d.]+)px\)/i.exec(raw.visual.backdropFilter);
    if (bgBlurMatch && bgBlurMatch[1]) {
      const radius = parseFloat(bgBlurMatch[1]);
      if (Number.isFinite(radius) && radius > 0) {
        effects.push({
          type: 'BACKGROUND_BLUR',
          visible: true,
          radius,
        });
      }
    }
    const strippedBackdrop = raw.visual.backdropFilter.replace(/blur\([^)]+\)/gi, '').trim();
    if (strippedBackdrop.length > 0) {
      unsupportedCss.backdropFilter = raw.visual.backdropFilter;
    }
  }

  // Parse CSS clip-path into a real Figma VECTOR shape or `isMask = true` vector mask alternative!
  // Only report UNSUPPORTED_CSS when clip-path uses an unresolvable reference like `url(#external)`.
  let parsedClipPath: ParsedClipPath | undefined;
  if (raw.visual.clipPath && raw.visual.clipPath !== 'none') {
    const parsed = raw.visual.clipShapes
      ? clipFromShapes(raw.visual.clipShapes, raw.geometry.width, raw.geometry.height)
      : parseCssClipPath(raw.visual.clipPath, raw.geometry.width, raw.geometry.height);
    if (parsed) {
      parsedClipPath = parsed;
    } else {
      unsupportedCss.clipPath = raw.visual.clipPath;
      warnings.push({
        code: 'UNSUPPORTED_CSS',
        nodeId: raw.id,
        message: `CSS clip-path ("${raw.visual.clipPath}") cannot be mapped 1:1; approximated with bounding box.`,
      });
    }
  }

  // 5. Transform rotation & pre-transform local box decomposition
  const transformInfo: ReturnType<typeof extractTransformRotation> = raw.geometry.rotation !== undefined
    ? { rotationDeg: raw.geometry.rotation }
    : extractTransformRotation(raw.geometry.transform, raw.geometry.offsetWidth, raw.geometry.offsetHeight);
  if (transformInfo.unsupported) {
    unsupportedCss.transform = transformInfo.unsupported;
  }

  // 6. Corner radius clamped safely to element dimensions
  const refW = transformInfo.localWidth ?? raw.geometry.width;
  const refH = transformInfo.localHeight ?? raw.geometry.height;
  const maxR = Math.max(0, Math.min(refW, refH) / 2);
  const cornerRadius: CornerRadius = {
    topLeft: Math.min(maxR, Math.max(0, raw.visual.borderRadius.topLeft || 0)),
    topRight: Math.min(maxR, Math.max(0, raw.visual.borderRadius.topRight || 0)),
    bottomRight: Math.min(maxR, Math.max(0, raw.visual.borderRadius.bottomRight || 0)),
    bottomLeft: Math.min(maxR, Math.max(0, raw.visual.borderRadius.bottomLeft || 0)),
  };

  // 7. Clipping
  // Preserve clipping on true overflow:hidden/scroll/auto boxes (including marquees & rounded cards),
  // while leaving unrounded single-axis `overflow-x: clip; overflow-y: visible` horizontal card carousels
  // unclipped so designers can inspect & edit every carousel card in Figma!
  const ox = raw.visual.overflowX.toLowerCase();
  const oy = raw.visual.overflowY.toLowerCase();
  const hasRoundedCorners =
    cornerRadius.topLeft > 0 ||
    cornerRadius.topRight > 0 ||
    cornerRadius.bottomRight > 0 ||
    cornerRadius.bottomLeft > 0;
  const isHorizontalCardCarouselClip = ox === 'clip' && oy === 'visible' && !hasRoundedCorners;
  const clipping =
    !isHorizontalCardCarouselClip &&
    (ox === 'hidden' ||
      ox === 'clip' ||
      ox === 'scroll' ||
      ox === 'auto' ||
      oy === 'hidden' ||
      oy === 'clip' ||
      oy === 'scroll' ||
      oy === 'auto');

  const opacity = Number.isFinite(raw.visual.opacity)
    ? Math.max(0, Math.min(1, raw.visual.opacity))
    : 1;

  return {
    fills,
    textClippedFills,
    strokes,
    effects,
    cornerRadius,
    clipping,
    opacity,
    rotation: transformInfo.rotationDeg,
    ...(transformInfo.localWidth !== undefined ? { localWidth: transformInfo.localWidth } : {}),
    ...(transformInfo.localHeight !== undefined ? { localHeight: transformInfo.localHeight } : {}),
    ...(parsedClipPath ? { parsedClipPath } : {}),
    blendMode: mapBlendMode(raw.visual.mixBlendMode),
    unsupportedCss,
    ...(backgroundStrips.length ? { backgroundStrips } : {}),
  };
}
