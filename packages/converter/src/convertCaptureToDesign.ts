import { revealCarousels } from './carousels.js';
import {
  APP_NAME,
  APP_VERSION,
  SCHEMA_VERSION,
  sanitizeSvgMarkup,
  sanitizeText,
  type AssetManifestEntry,
  type CaptureOptions,
  type CaptureWarning,
  type DesignNode,
  type DesignStats,
  type Paint,
  type RawCaptureDocument,
  type RawElementNode,
  type ReconstructionStrategy,
  type Web2FigmaDocument,
} from '@web2figma/shared-schema';
import { buildQualityReport } from './fidelityValidator.js';
import { filterLayerColors, parseColorFilter } from './colorFilter.js';
import { detectCssBorderTriangle } from './clipPathMapper.js';
import { isVisibleColor, parseCssBackgroundLayers, parseCssColor, splitTopLevelCommas } from './colorParser.js';
import { mapLayout } from './layoutMapper.js';
import { svgBackground } from './svgBackground.js';
import { backgroundStripNode, cssLength, lengthTokens, gradientSize, isUniformPaint, placeGradientLayer } from './backgroundLayers.js';
import {
  assignRepeatedSiblingNames,
  buildLayerName,
  classifyNodeType,
  hasVisualContainerBox,
} from './nodeClassifier.js';
import { gradientOnLayer, tryConsolidateRichText } from './richTextMerger.js';
import { placeOverlays, sortByVisualStackingOrder } from './stackingOrder.js';
import {
  mapObjectFitToScaleMode,
  mapVisualStyles,
  parseTextShadows,
} from './styleMapper.js';
import { optimizeDesignTree } from './treeOptimizer.js';
import { mapTypography, textStrokes } from './typographyMapper.js';

/** Union of the measured glyph boxes of the text leaves under a node. */
function textLeafBounds(raw: RawElementNode): { top: number; bottom: number } | undefined {
  let top = Infinity;
  let bottom = -Infinity;
  const visit = (node: RawElementNode) => {
    if (node.text?.trim() && node.geometry.height > 0) {
      top = Math.min(top, node.geometry.y);
      bottom = Math.max(bottom, node.geometry.y + node.geometry.height);
    }
    node.children.forEach(visit);
  };
  raw.children.forEach(visit);
  return Number.isFinite(top) && bottom > top ? { top, bottom } : undefined;
}

function round2(n: number): number {
  return Number.isFinite(n) ? Number(n.toFixed(2)) : 0;
}

function mapPositionMode(
  pos: string,
): 'STATIC' | 'RELATIVE' | 'ABSOLUTE' | 'FIXED' | 'STICKY' {
  switch (pos.toLowerCase().trim()) {
    case 'relative':
      return 'RELATIVE';
    case 'absolute':
      return 'ABSOLUTE';
    case 'fixed':
      return 'FIXED';
    case 'sticky':
      return 'STICKY';
    default:
      return 'STATIC';
  }
}

function parseOptionalZIndex(z: string | undefined): number | undefined {
  if (!z || z === 'auto') return undefined;
  const num = parseInt(z, 10);
  return Number.isFinite(num) ? num : undefined;
}

function resolveStrategy(unsupportedCss: Record<string, string>): ReconstructionStrategy {
  return Object.keys(unsupportedCss).length > 0 ? 'HYBRID_PARTIAL' : 'EDITABLE';
}

function colorsDifferSignificantly(
  a: { r: number; g: number; b: number; a: number },
  b: { r: number; g: number; b: number; a: number },
): boolean {
  return (
    Math.abs(a.r - b.r) > 0.08 ||
    Math.abs(a.g - b.g) > 0.08 ||
    Math.abs(a.b - b.b) > 0.08
  );
}

function parseOptionalPx(raw: string | undefined, fontSize: number): number | undefined {
  if (!raw) return undefined;
  const t = raw.trim().toLowerCase();
  if (!t || t === 'auto' || t === 'from-font' || t === 'normal') return undefined;
  if (t.endsWith('px')) {
    const v = parseFloat(t);
    return Number.isFinite(v) ? v : undefined;
  }
  if (t.endsWith('em')) {
    const v = parseFloat(t);
    return Number.isFinite(v) ? v * fontSize : undefined;
  }
  const v = parseFloat(t);
  return Number.isFinite(v) ? v : undefined;
}

/**
 * Checks whether a CSS underlined text node uses a custom `text-decoration-color` or thick
 * `text-decoration-thickness` (e.g. `text-decoration: underline 5px rgb(255, 189, 1)` on subheadings)
 * that Figma's native 1px monochrome `textDecoration = 'UNDERLINE'` cannot represent.
 */
function resolveCustomUnderlineSpec(
  raw: RawElementNode,
  typography: import('@web2figma/shared-schema').TypographyStyle | undefined,
  textContent: string,
  boxWidth: number,
  boxHeight: number,
): { color: import('@web2figma/shared-schema').RGBA; thickness: number; offsetY: number; barWidth: number; barX: number } | null {
  if (!typography || typography.textDecoration !== 'UNDERLINE' || !textContent.trim()) {
    return null;
  }
  // Only synthesize a crisp accent bar when the browser did not wrap the text across multiple lines
  if (textContent.includes('\n') || (raw.typography.measuredLineCount ?? 1) > 1 || textContent.length > 90) {
    return null;
  }

  const parsedDecColor = parseCssColor(raw.typography.textDecorationColor);
  const decColor = isVisibleColor(parsedDecColor) ? parsedDecColor! : typography.color;
  const thicknessPx = parseOptionalPx(raw.typography.textDecorationThickness, typography.fontSize);
  const hasCustomColor = isVisibleColor(parsedDecColor) && colorsDifferSignificantly(decColor, typography.color);
  const hasThickBar = thicknessPx !== undefined && thicknessPx >= 2.2;

  if (!hasCustomColor && !hasThickBar) return null;

  const thickness = round2(Math.max(1.5, thicknessPx ?? 2));
  const underlineOffset = parseOptionalPx(raw.typography.textUnderlineOffset, typography.fontSize) ?? Math.max(3, typography.fontSize * 0.25);
  const measuredW = raw.typography.measuredTextWidth;
  const estimatedW = Math.min(boxWidth, Math.max(12, textContent.length * typography.fontSize * 0.56));
  const barWidth = round2(
    Math.max(8, Math.min(boxWidth, measuredW && measuredW >= 4 ? measuredW : estimatedW)),
  );

  let barX = 0;
  if (typography.textAlignHorizontal === 'CENTER') {
    barX = round2(Math.max(0, (boxWidth - barWidth) / 2));
  } else if (typography.textAlignHorizontal === 'RIGHT') {
    barX = round2(Math.max(0, boxWidth - barWidth));
  }

  const baselineY = typography.lineHeightPx
    ? Math.min(boxHeight, (typography.lineHeightPx + typography.fontSize) / 2)
    : typography.fontSize * 1.15;
  const offsetY = round2(Math.max(typography.fontSize * 0.9, baselineY + underlineOffset - thickness * 0.35));

  return { color: decColor, thickness, offsetY, barWidth, barX };
}

/** True when a text layer filling its padded box would start away from where the browser paints it. */
function paddingShiftsText(raw: RawElementNode, text: DesignNode): boolean {
  if (text.type !== 'TEXT' || raw.tag === '#text' || text.rotation || text.mirrored || !text.typography) return false;
  const { left, right, top, bottom } = raw.geometry.padding;
  const align = text.typography.textAlignHorizontal;
  const shiftX = align === 'CENTER' ? Math.abs(left - right) / 2 : align === 'RIGHT' ? right : left;
  const shiftY = text.typography.textAlignVertical === 'CENTER' ? Math.abs(top - bottom) / 2 : top;
  // `text-box: trim-both` leaves a box lower than its line: the words start above it.
  const line = raw.typography.measuredLines?.[0], { lineHeightPx = 0 } = text.typography;
  if (line?.top !== undefined && line.height && raw.geometry.height < lineHeightPx - 2 && !text.typography.textAlignVertical &&
      Math.abs(line.top + line.height / 2 - raw.geometry.y - top - lineHeightPx / 2) > 2) return true;
  return shiftX > 1 || shiftY > 1;
}

/** The element's identity stays on its own layer, not on the crop around it. */
function wrapperMetadata({ metadata }: DesignNode): DesignNode['metadata'] {
  return { sourceTag: '#clip', ...(metadata?.positionMode ? { positionMode: metadata.positionMode } : {}) };
}

/**
 * Fades a layer the way its CSS gradient mask does: the mask is painted first
 * in a frame around it, and its alpha shows or hides what comes after.
 */
function withGradientMask(raw: RawElementNode, node: DesignNode, x: number, y: number): DesignNode {
  const { mask } = raw.visual;
  const { width, height } = raw.geometry;
  if (!mask || width < 1 || height < 1) return node;
  const sizes = splitTopLevelCommas(mask.size);
  const positions = splitTopLevelCommas(mask.position);
  const repeats = splitTopLevelCommas(mask.repeat);
  const of = (list: string[], index: number) => list.length ? list[index % list.length] : undefined;
  const masks: DesignNode[] = [];
  for (const layer of parseCssBackgroundLayers(mask.image, i => gradientSize(of(sizes, i), width, height))) {
    if (layer.kind !== 'gradient') return node;
    const alphas = layer.paint.gradientStops.map(stop => stop.color.a);
    const at = placeGradientLayer(of(sizes, layer.layerIndex), of(positions, layer.layerIndex),
      of(repeats, layer.layerIndex), width, height, isUniformPaint(layer.paint));
    if (at.kind === 'skip') return node;
    if (at.kind === 'full' && Math.min(...alphas) > 0.99) {
      if (mask.intersect) continue;
      return node;
    }
    const box = at.kind === 'strip' ? at : { x: 0, y: 0, width, height };
    masks.push({ ...backgroundStripNode(raw, { ...box, paint: layer.paint }, masks.length,
      { topLeft: 0, topRight: 0, bottomRight: 0, bottomLeft: 0 }), name: 'Mask', layoutPositioning: undefined });
  }
  // An element masked away completely waits for a reveal: keep it visible.
  const shown = masks.some(({ fills: [paint] }) => paint && 'gradientStops' in paint &&
    paint.gradientStops.some(stop => stop.color.a > 0.01));
  if (!masks.length || !shown) return node;
  const { rotation, blendMode, layoutPositioning, opacity, ...layer } = node;
  const square = { topLeft: 0, topRight: 0, bottomRight: 0, bottomLeft: 0 };
  let content: DesignNode = { ...layer, opacity: 1, x: round2(node.x - x), y: round2(node.y - y) };
  const groups = mask.intersect || masks.length === 1 ? masks.map(m => [m]) : [masks];
  groups.forEach((group, i) => {
    const single = group.length === 1 ? { ...group[0]!, isMask: true } : {
      ...group[0]!, id: `${raw.id}-mask`, type: 'FRAME' as const, x: 0, y: 0, width, height, fills: [], children: group, isMask: true,
    };
    const outer = i === groups.length - 1;
    content = {
      ...single, id: `${raw.id}-masked${i}`, type: 'FRAME', name: node.name, isMask: undefined,
      x: outer ? x : 0, y: outer ? y : 0, width, height, fills: [], clipping: true, cornerRadius: square,
      ...(outer ? { rotation, blendMode, layoutPositioning, opacity } : {}),
      children: [single, content], metadata: wrapperMetadata(node),
    };
  });
  return content;
}

/** Layers turn around their own centre: how far uneven padding moves that centre, beyond the upright offset. */
function padShift(rotation: number, dx: number, dy: number): { x: number; y: number } {
  const angle = (rotation * Math.PI) / 180;
  const cos = Math.cos(angle), sin = Math.sin(angle);
  return { x: (dx * cos - dy * sin - dx) / 2, y: (dx * sin + dy * cos - dy) / 2 };
}

/** Cuts a layer to its polygon or circle `clip-path`. */
function withShapeClip(raw: RawElementNode, node: DesignNode, x: number, y: number): DesignNode {
  if (!node.clipMaskSvg) return node;
  const { clipMaskSvg, rotation, blendMode, layoutPositioning, opacity, ...layer } = node;
  const { width, height } = raw.geometry;
  const shape = backgroundStripNode(raw, { paint: { type: 'SOLID', color: { r: 0, g: 0, b: 0, a: 1 }, visible: true }, x: 0, y: 0, width, height }, 0,
    { topLeft: 0, topRight: 0, bottomRight: 0, bottomLeft: 0 });
  return {
    ...shape, id: `${raw.id}-clip`, type: 'FRAME', name: node.name, x, y, fills: [], clipping: true,
    rotation, blendMode, layoutPositioning, opacity, metadata: wrapperMetadata(node),
    children: [
      { ...shape, id: `${raw.id}-mask`, type: 'VECTOR', name: 'Mask', fills: [], svgMarkup: clipMaskSvg, isMask: true, layoutPositioning: undefined },
      { ...layer, opacity: 1, x: round2(node.x - x), y: round2(node.y - y) },
    ],
  };
}

/** An `inset()` clip is a plain crop, with or without round corners. */
function withInsetClip(raw: RawElementNode, node: DesignNode): DesignNode {
  const match = /^inset\((.*)\)$/.exec(raw.visual.clipPath);
  if (!match || !node.clipMaskSvg) return node;
  const { width, height } = raw.geometry;
  const [insets = '', round = ''] = match[1]!.split(/\bround\b/);
  const read = (text: string, whole: [number, number]) => {
    const [a, b = a, c = a, d = b] = lengthTokens(text).map((token, i) => cssLength(token, whole[i % 2]!) ?? 0);
    return [a ?? 0, b ?? 0, c ?? 0, d ?? 0] as const;
  };
  const [top, right, bottom, left] = read(insets, [height, width]);
  const box = { width: width - left - right, height: height - top - bottom };
  const { clipMaskSvg: _, ...plain } = node;
  if (box.width < 0.5 || box.height < 0.5) return plain;
  const [topLeft, topRight, bottomRight, bottomLeft] = read(round.split('/')[0]!, [Math.min(width, height), Math.min(width, height)]);
  const even = Math.max(top, right, bottom, left) < 0.5 && Math.min(top, right, bottom, left) > -0.5;
  if (even && !topLeft && !topRight && !bottomRight && !bottomLeft) return { ...plain, clipping: true };
  const { rotation, blendMode, layoutPositioning, opacity, ...layer } = plain;
  // A clip larger than the box only cuts what overflows it.
  return {
    ...layer, id: `${raw.id}-clip`, type: 'FRAME', x: round2(node.x + left), y: round2(node.y + top),
    width: round2(box.width), height: round2(box.height), rotation, blendMode, layoutPositioning, opacity,
    fills: [], strokes: [], effects: [], clipping: true, layoutMode: 'NONE',
    primaryAxisSizingMode: 'FIXED', counterAxisSizingMode: 'FIXED', padding: { top: 0, right: 0, bottom: 0, left: 0 },
    cornerRadius: { topLeft, topRight, bottomRight, bottomLeft },
    typography: undefined, text: undefined, textRuns: undefined, svgMarkup: undefined, svgAssetId: undefined, imageAssetId: undefined,
    metadata: wrapperMetadata(node), children: [{ ...layer, opacity: 1, x: round2(-left), y: round2(-top) }],
  };
}

/**
 * An SVG picture keeps its shape inside an `<img>` of other proportions, unlike
 * a photo, which `fill` stretches. Widens its viewBox to those of the box.
 */
function svgForBox(markup: string, fit: string | undefined, width: number, height: number): string {
  const tag = /<svg\b[^>]*>/i.exec(markup)?.[0] ?? '';
  const [x = 0, y = 0, w, h] = (/\sviewBox\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1] ?? '').trim().split(/[\s,]+/).map(Number);
  const align = /\spreserveAspectRatio\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1] ?? 'xMidYMid meet';
  if (!w || !h || !width || !height || (fit && fit !== 'fill' && fit !== 'contain') || !/^xMidYMid(\s+meet)?$/.test(align.trim())) return markup;
  const scale = Math.min(width / w, height / h);
  const wide = width / scale, high = height / scale;
  if (Math.abs(wide - w) * scale < 1 && Math.abs(high - h) * scale < 1) return markup;
  const box = [x - (wide - w) / 2, y - (high - h) / 2, wide, high].map(round2).join(' ');
  return markup.replace(tag, tag.replace(/\s(viewBox|width|height)\s*=\s*(["'])[^"']*\2/gi, '')
    .replace(/^<svg/i, `<svg viewBox="${box}" width="${round2(width)}" height="${round2(height)}"`));
}

/** Converts one element, with the crops and fades that apply to its layer as a whole. */
function convertRawNode(...args: Parameters<typeof convertElement>): DesignNode | null {
  const [raw, parentAbsX, parentAbsY, , , , isRoot] = args;
  const converted = convertElement(...args);
  const filter = parseColorFilter(raw.visual.filter);
  const node = converted && filter ? filterLayerColors(converted, filter) : converted;
  if (!node || isRoot) return node;
  const x = round2(raw.geometry.x - parentAbsX), y = round2(raw.geometry.y - parentAbsY);
  const layer = withGradientMask(raw, withShapeClip(raw, withInsetClip(raw, node), x, y), x, y);
  return raw.geometry.mirrored ? mirrorLayer(raw, layer, x, y) : layer;
}

/** Flips a layer around the centre of its element. A text or icon off that centre changes sides. */
function mirrorLayer({ geometry }: RawElementNode, node: DesignNode, x: number, y: number): DesignNode {
  const twice = ((node.rotation ?? 0) * Math.PI) / 90;
  const cos = Math.cos(twice), sin = Math.sin(twice);
  const dx = node.x + node.width / 2 - (x + geometry.width / 2);
  const dy = node.y + node.height / 2 - (y + geometry.height / 2);
  return { ...node, mirrored: true, x: round2(node.x + dx * cos + dy * sin - dx), y: round2(node.y + dx * sin - dy * cos - dy) };
}

function convertElement(
  raw: RawElementNode,
  parentAbsX: number,
  parentAbsY: number,
  parentHasAutoLayout: boolean,
  options: CaptureOptions,
  warnings: CaptureWarning[],
  isRoot: boolean,
  rawAssets: Record<string, import('@web2figma/shared-schema').RawAssetRecord> = {},
): DesignNode | null {
  const width = Math.max(0, round2(raw.geometry.width));
  const height = Math.max(0, round2(raw.geometry.height));

  if (!isRoot && width < 0.5 && height < 0.5 && raw.children.length === 0 && !raw.text?.trim()) {
    return null;
  }

  const styles = mapVisualStyles(raw, options, warnings, rawAssets);
  const backgroundId = raw.backgroundAssetId;
  const markup = backgroundId && rawAssets[backgroundId]?.svgMarkup;
  const icon = options.includeSvgs && options.includeBackgroundImages && !raw.media && backgroundId && markup
    && !(raw.isPseudo && parentHasAutoLayout && styles.fills.length === 1)
    && styles.fills.filter(f => f.type !== 'SOLID').length === 1
    ? svgBackground(raw, markup, backgroundId) : null;
  const strips = styles.backgroundStrips?.map((strip, i) => backgroundStripNode(raw, strip, i, styles.cornerRadius)) ?? [];
  const nodeType = isRoot || icon || strips.length ? 'FRAME' : classifyNodeType(raw, styles);
  const name = isRoot
    ? raw.elementId || 'Captured Page'
    : buildLayerName(raw, nodeType);

  let finalWidth = width;
  let finalHeight = height;
  let relX = isRoot ? 0 : round2(raw.geometry.x - parentAbsX);
  let relY = isRoot ? 0 : round2(raw.geometry.y - parentAbsY);

  // When CSS rotation or thin-strip skew inflated getBoundingClientRect()'s AABB on a leaf node
  // (e.g. a 2px-wide `skewX(-10deg)` hairline whose AABB exploded to 227px wide), restore its
  // exact pre-transform local (width, height) around the same centre. Layers turn around their centre.
  if (
    !isRoot &&
    raw.children.length === 0 &&
    styles.rotation !== 0 &&
    styles.localWidth !== undefined &&
    styles.localHeight !== undefined &&
    (Math.abs(width - styles.localWidth) > 1 || Math.abs(height - styles.localHeight) > 1)
  ) {
    const cx = relX + width / 2;
    const cy = relY + height / 2;
    finalWidth = round2(styles.localWidth);
    finalHeight = round2(styles.localHeight);
    relX = round2(cx - finalWidth / 2);
    relY = round2(cy - finalHeight / 2);
  }

  const posMode = mapPositionMode(raw.geometry.position);
  const zIndex = parseOptionalZIndex(raw.geometry.zIndex);
  const isAbsInAutoLayout =
    parentHasAutoLayout && (posMode === 'ABSOLUTE' || posMode === 'FIXED');
  const strategy = resolveStrategy(styles.unsupportedCss);

  // A plain pseudo-icon needs no extra container when it fits its CSS box.
  if (icon && raw.isPseudo && !raw.text && styles.fills.length === 1 && !styles.strokes.length &&
      !styles.effects.length && !styles.rotation && !parentHasAutoLayout &&
      icon.x >= 0 && icon.y >= 0 && icon.x + icon.width <= width && icon.y + icon.height <= height) {
    return {
      ...icon, id: raw.id, name: name + ' Icon', x: relX + icon.x, y: relY + icon.y,
      opacity: styles.opacity, layoutPositioning: undefined,
      metadata: { sourceTag: raw.tag, isPseudo: raw.isPseudo, positionMode: posMode },
    };
  }

  // Rich-text consolidation for inline-formatted paragraphs/headings (e.g. <p>Hello <strong>world</strong></p>,
  // or <h1><span style="background-clip:text;background-image:linear-gradient(...)">AI built for finance,</span> without sacrificing control</h1>)
  if (!isRoot && nodeType === 'FRAME' && !hasVisualContainerBox(styles)) {
    const rich = tryConsolidateRichText(raw, options);
    if (rich) {
      const wholeSlot = parentHasAutoLayout && !rich.atoms.length;
      const padL = !wholeSlot ? Math.max(0, raw.geometry.padding.left || 0) : 0;
      const padR = !wholeSlot ? Math.max(0, raw.geometry.padding.right || 0) : 0;
      const padT = !wholeSlot ? Math.max(0, raw.geometry.padding.top || 0) : 0;
      const padB = !wholeSlot ? Math.max(0, raw.geometry.padding.bottom || 0) : 0;
      const contentW = Math.max(1, round2(width - padL - padR));
      let contentH = Math.max(1, round2(height - padT - padB));
      // A paragraph beside a float keeps its block box from the top of the
      // float, while its line boxes start below it (a full-width infobox on a
      // phone). Place the text where its glyphs are, not at the block's top.
      let textTop = round2(relY + padT);
      const glyphs = textLeafBounds(raw);
      const lineHeight = parseFloat(raw.typography.lineHeight) || raw.typography.fontSize * 1.2;
      if (glyphs && glyphs.top - (raw.geometry.y + padT) > Math.max(24, lineHeight * 1.5)) {
        textTop = round2(glyphs.top - parentAbsY);
        contentH = Math.max(1, round2(Math.min(glyphs.bottom, raw.geometry.y + height - padB) - glyphs.top));
      }
      const typography = options.extractTypography
        ? mapTypography({
            ...raw.typography,
            ...(rich.lines && {
              measuredLineCount: rich.lines.length,
              measuredLines: rich.lines.map(l => ({
                start: l.start, width: round2(l.right - l.left), x: round2(l.left - raw.geometry.x - padL),
              })),
            }),
          }, { text: rich.text, boxHeight: contentH })
        : undefined;
      const textEffects = [
        ...styles.effects,
        ...(options.includeBordersAndShadows
          ? parseTextShadows(raw.typography.textShadow ?? raw.visual.textShadow)
          : []),
      ];
      const richNode: DesignNode = {
        id: raw.id,
        type: 'TEXT',
        name: buildLayerName({ ...raw, text: rich.text }, 'TEXT'),
        x: round2(relX + padL),
        y: textTop,
        width: contentW,
        height: contentH,
        ...(styles.rotation !== 0 ? { rotation: styles.rotation } : {}),
        ...(styles.blendMode !== 'PASS_THROUGH' ? { blendMode: styles.blendMode } : {}),
        reconstructionStrategy: strategy,
        fills:
          styles.textClippedFills.length > 0
            ? styles.textClippedFills
            : typography
              ? [{ type: 'SOLID', color: typography.color, visible: true }]
              : [],
        strokes: textStrokes(raw.typography),
        effects: textEffects,
        opacity: styles.opacity,
        cornerRadius: { topLeft: 0, topRight: 0, bottomRight: 0, bottomLeft: 0 },
        clipping: false,
        layoutMode: 'NONE',
        primaryAxisSizingMode: 'AUTO',
        counterAxisSizingMode: 'AUTO',
        ...(isAbsInAutoLayout ? { layoutPositioning: 'ABSOLUTE' as const } : {}),
        padding: { top: 0, right: 0, bottom: 0, left: 0 },
        itemSpacing: 0,
        constraints: { horizontal: 'MIN', vertical: 'MIN' },
        typography,
        text: rich.text,
        textRuns: rich.runs.map((run, i) => {
          const own = rich.gradientBoxes[i];
          if (!own || !run.fills) return run;
          const layer = { x: raw.geometry.x + padL, y: parentAbsY + textTop, width: contentW, height: contentH };
          return { ...run, fills: run.fills.map(fill => gradientOnLayer(fill, own, layer)) };
        }),
        children: [],
        metadata: {
          sourceTag: raw.tag,
          sourceId: raw.elementId,
          sourceClasses: raw.classNames,
          role: raw.role,
          href: raw.href,
          positionMode: posMode,
          ...(zIndex !== undefined ? { zIndex } : {}),
          ...(Object.keys(styles.unsupportedCss).length > 0
            ? { unsupportedCss: styles.unsupportedCss }
            : {}),
        },
      };
      if (!rich.atoms.length) return richNode;
      // Icons inside the sentence (a closing quote mark after the last word)
      // keep their captured place; the words stay one editable text layer.
      const atomNodes = rich.atoms
        .map(atom => convertRawNode(atom, raw.geometry.x, raw.geometry.y, false, options, warnings, false, rawAssets))
        .filter((n): n is DesignNode => !!n);
      return {
        ...richNode,
        id: raw.id + '-rich',
        type: 'FRAME',
        x: relX,
        y: relY,
        width,
        height,
        fills: [],
        effects: styles.effects,
        primaryAxisSizingMode: 'FIXED',
        counterAxisSizingMode: 'FIXED',
        typography: undefined,
        text: undefined,
        textRuns: undefined,
        children: [{
          ...richNode,
          x: round2(richNode.x - relX),
          y: round2(richNode.y - relY),
          effects: textEffects.filter(e => !styles.effects.includes(e)),
          layoutPositioning: undefined,
        }, ...atomNodes],
      };
    }
  }

  // TEXT node
  if (nodeType === 'TEXT') {
    const textContent = sanitizeText(raw.text ?? '');
    const isSyntheticText = raw.tag === '#text';
    const padL = !parentHasAutoLayout && !isSyntheticText ? Math.max(0, raw.geometry.padding.left || 0) : 0;
    const padR = !parentHasAutoLayout && !isSyntheticText ? Math.max(0, raw.geometry.padding.right || 0) : 0;
    const padT = !parentHasAutoLayout && !isSyntheticText ? Math.max(0, raw.geometry.padding.top || 0) : 0;
    const padB = !parentHasAutoLayout && !isSyntheticText ? Math.max(0, raw.geometry.padding.bottom || 0) : 0;
    // Padding moves the text inside a turned box along the box's own sides.
    const turned = padShift(styles.rotation, padL - padR, padT - padB);
    const textX = round2(relX + padL + turned.x);
    const textY = round2(relY + padT + turned.y);
    const textW = Math.max(1, round2(finalWidth - padL - padR));
    const textH = Math.max(1, round2(finalHeight - padT - padB));
    const typography = options.extractTypography
      ? mapTypography(raw.typography, { text: textContent, boxHeight: textH })
      : undefined;
    // In a flex row the text layer keeps its full padded slot. Center the
    // single line inside it, without changing the spacing of adjacent items.
    const { top, bottom } = raw.geometry.padding;
    if (parentHasAutoLayout && !isSyntheticText && top > 0 && Math.abs(top - bottom) < 0.5 &&
        typography && (typography.isSingleLine || typography.expectedLineCount === 1 ||
          (typography.whiteSpace === 'nowrap' && !textContent.includes('\n')))) {
      typography.textAlignVertical = 'CENTER';
    }
    // A box can place its own text (`display: flex; align-items: center`).
    // The text layer follows where the browser drew the glyphs.
    let shiftX = 0, shiftY = 0;
    const { measuredTextOffsetX: glyphX, measuredTextOffsetY: glyphY, measuredTextWidth: glyphW } = raw.typography;
    if (typography && !isSyntheticText && !styles.rotation && !typography.textAlignVertical && glyphY !== undefined) {
      const lineHeight = typography.lineHeightPx ?? typography.fontSize * 1.2;
      const above = glyphY - top - raw.visual.borderTop.width;
      const below = finalHeight - bottom - raw.visual.borderBottom.width - glyphY -
        lineHeight * Math.max(1, raw.typography.measuredLineCount ?? 1);
      if (above > 2 && Math.abs(above - below) <= 3) typography.textAlignVertical = 'CENTER';
      else if (above > 2 && Math.abs(below) <= 3) typography.textAlignVertical = 'BOTTOM';
      else if (above > 2 && below > 2 && !parentHasAutoLayout) shiftY = above;
    }
    if (typography && !isSyntheticText && !styles.rotation && typography.textAlignHorizontal === 'LEFT' &&
        /flex|grid/.test(raw.layout.display) && glyphX !== undefined && glyphW && raw.typography.measuredLineCount === 1) {
      const before = glyphX - raw.geometry.padding.left - raw.visual.borderLeft.width;
      const after = finalWidth - raw.geometry.padding.right - raw.visual.borderRight.width - glyphX - glyphW;
      if (before > 2 && Math.abs(before - after) <= 3) typography.textAlignHorizontal = 'CENTER';
      else if (before > 2 && Math.abs(after) <= 3) typography.textAlignHorizontal = 'RIGHT';
      else if (before > 2 && !parentHasAutoLayout) shiftX = before;
    }
    // `text-box: trim-both` and boxes lower than their line cut the line box:
    // put the first line where the browser drew it.
    const first = raw.typography.measuredLines?.[0];
    if (typography && !styles.rotation && !parentHasAutoLayout && first?.top !== undefined && first.height) {
      const lineHeight = typography.lineHeightPx ?? typography.fontSize * 1.2;
      const spare = textH - shiftY - lineHeight * Math.max(1, raw.typography.measuredLineCount ?? 1);
      const lead = typography.textAlignVertical === 'CENTER' ? spare / 2 : typography.textAlignVertical === 'BOTTOM' ? spare : 0;
      const off = first.top + first.height / 2 - (parentAbsY + textY + shiftY + lead + lineHeight / 2);
      if (Math.abs(off) > 1 && Math.abs(off) < lineHeight) shiftY += off;
    }
    // A scaled, non-wrapping label can intentionally paint beyond its CSS
    // block. Preserve the text range when the browser allows that overflow.
    const measuredWidth = typography?.measuredLines?.[0]?.width;
    const expandLabel = !parentHasAutoLayout && typography?.whiteSpace === 'nowrap' &&
      typography.textAlignHorizontal === 'LEFT' && typography.measuredLines?.length === 1 &&
      raw.visual.overflowX === 'visible' && measuredWidth && measuredWidth > textW;
    const textEffects = [
      ...styles.effects,
      ...(options.includeBordersAndShadows
        ? parseTextShadows(raw.typography.textShadow ?? raw.visual.textShadow)
        : []),
    ];

    // CRITICAL FIX (Colored/Thick `text-decoration: underline 5px rgb(255, 189, 1)`):
    // Figma's native `textDecoration = 'UNDERLINE'` only draws a 1px underline in the text's own color!
    // When CSS uses a custom underline color or thick accent bar, wrap editable TEXT + crisp RECTANGLE bar.
    const customUnderline = resolveCustomUnderlineSpec(
      raw,
      typography,
      textContent,
      textW,
      textH,
    );
    if (customUnderline && typography) {
      const cleanTypo = { ...typography, textDecoration: 'NONE' as const };
      const frameH = round2(
        Math.max(textH, customUnderline.offsetY + customUnderline.thickness),
      );
      const textChild: DesignNode = {
        id: `${raw.id}-text`,
        type: 'TEXT',
        name,
        x: 0,
        y: 0,
        width: textW,
        height: textH,
        reconstructionStrategy: strategy,
        fills:
          styles.textClippedFills.length > 0
            ? styles.textClippedFills
            : [{ type: 'SOLID', color: cleanTypo.color, visible: true }],
        strokes: textStrokes(raw.typography),
        effects: textEffects,
        opacity: 1,
        cornerRadius: { topLeft: 0, topRight: 0, bottomRight: 0, bottomLeft: 0 },
        clipping: false,
        layoutMode: 'NONE',
        primaryAxisSizingMode: 'AUTO',
        counterAxisSizingMode: 'AUTO',
        padding: { top: 0, right: 0, bottom: 0, left: 0 },
        itemSpacing: 0,
        constraints: { horizontal: 'MIN', vertical: 'MIN' },
        typography: cleanTypo,
        text: textContent,
        children: [],
        metadata: { sourceTag: raw.tag },
      };
      const barChild: DesignNode = {
        id: `${raw.id}-underline`,
        type: 'RECTANGLE',
        name: `${name} Underline`,
        x: customUnderline.barX,
        y: customUnderline.offsetY,
        width: customUnderline.barWidth,
        height: customUnderline.thickness,
        reconstructionStrategy: 'EDITABLE',
        fills: [{ type: 'SOLID', color: customUnderline.color, visible: true }],
        strokes: [],
        effects: [],
        opacity: 1,
        cornerRadius: { topLeft: 0, topRight: 0, bottomRight: 0, bottomLeft: 0 },
        clipping: false,
        layoutMode: 'NONE',
        primaryAxisSizingMode: 'FIXED',
        counterAxisSizingMode: 'FIXED',
        padding: { top: 0, right: 0, bottom: 0, left: 0 },
        itemSpacing: 0,
        constraints: { horizontal: 'MIN', vertical: 'MIN' },
        children: [],
        metadata: { sourceTag: '#underline' },
      };
      return {
        id: raw.id,
        type: 'FRAME',
        name,
        x: textX,
        y: textY,
        width: textW,
        height: frameH,
        ...(styles.rotation !== 0 ? { rotation: styles.rotation } : {}),
        ...(styles.blendMode !== 'PASS_THROUGH' ? { blendMode: styles.blendMode } : {}),
        reconstructionStrategy: strategy,
        fills: [],
        strokes: [],
        effects: [],
        opacity: styles.opacity,
        cornerRadius: { topLeft: 0, topRight: 0, bottomRight: 0, bottomLeft: 0 },
        clipping: false,
        layoutMode: 'NONE',
        primaryAxisSizingMode: 'FIXED',
        counterAxisSizingMode: 'FIXED',
        ...(isAbsInAutoLayout ? { layoutPositioning: 'ABSOLUTE' as const } : {}),
        padding: { top: 0, right: 0, bottom: 0, left: 0 },
        itemSpacing: 0,
        constraints: { horizontal: 'MIN', vertical: 'MIN' },
        children: [textChild, barChild],
        metadata: {
          sourceTag: raw.tag,
          sourceId: raw.elementId,
          sourceClasses: raw.classNames,
          role: raw.role,
          href: raw.href,
          isPseudo: raw.isPseudo,
          positionMode: posMode,
          ...(zIndex !== undefined ? { zIndex } : {}),
        },
      };
    }

    return {
      id: raw.id,
      type: 'TEXT',
      name,
      x: round2(textX + shiftX),
      y: round2(textY + shiftY),
      width: expandLabel ? measuredWidth : Math.max(1, round2(textW - shiftX)),
      height: Math.max(1, round2(shiftY < 0 ? textH : textH - shiftY)),
      ...(styles.rotation !== 0 ? { rotation: styles.rotation } : {}),
      ...(styles.blendMode !== 'PASS_THROUGH' ? { blendMode: styles.blendMode } : {}),
      reconstructionStrategy: strategy,
      fills:
        styles.textClippedFills.length > 0
          ? styles.textClippedFills
          : typography
            ? [{ type: 'SOLID', color: typography.color, visible: true }]
            : [],
      strokes: textStrokes(raw.typography),
      effects: textEffects,
      opacity: styles.opacity,
      cornerRadius: { topLeft: 0, topRight: 0, bottomRight: 0, bottomLeft: 0 },
      clipping: false,
      layoutMode: 'NONE',
      primaryAxisSizingMode: 'AUTO',
      counterAxisSizingMode: 'AUTO',
      ...(isAbsInAutoLayout ? { layoutPositioning: 'ABSOLUTE' as const } : {}),
      padding: { top: 0, right: 0, bottom: 0, left: 0 },
      itemSpacing: 0,
      constraints: { horizontal: 'MIN', vertical: 'MIN' },
      typography,
      text: textContent,
      children: [],
      metadata: {
        sourceTag: raw.tag,
        sourceId: raw.elementId,
        sourceClasses: raw.classNames,
        role: raw.role,
        href: raw.href,
        isPseudo: raw.isPseudo,
        positionMode: posMode,
        ...(zIndex !== undefined ? { zIndex } : {}),
        ...(Object.keys(styles.unsupportedCss).length > 0
          ? { unsupportedCss: styles.unsupportedCss }
          : {}),
      },
    };
  }

  // IMAGE node (including <img>, <canvas>, and <video> poster)
  if (nodeType === 'IMAGE') {
    const assetId = raw.media?.assetId;
    const resolvedAsset = assetId ? rawAssets[assetId] : undefined;

    // External `.svg` <img> files that resolved to SVG markup should become crisp VECTOR nodes!
    if (
      options.includeSvgs &&
      resolvedAsset &&
      (resolvedAsset.status === 'inline-svg' || resolvedAsset.mimeType === 'image/svg+xml') &&
      resolvedAsset.svgMarkup
    ) {
      const markup = /^(50% 50%|center.*|)$/.test(raw.media?.objectPosition ?? '')
        ? svgForBox(resolvedAsset.svgMarkup, raw.media?.objectFit, finalWidth, finalHeight) : resolvedAsset.svgMarkup;
      return {
        id: raw.id,
        type: 'VECTOR',
        name: name.replace(/^Image · /, 'Vector · '),
        x: relX,
        y: relY,
        width: Math.max(1, finalWidth),
        height: Math.max(1, finalHeight),
        ...(styles.rotation !== 0 ? { rotation: styles.rotation } : {}),
        ...(styles.blendMode !== 'PASS_THROUGH' ? { blendMode: styles.blendMode } : {}),
        reconstructionStrategy: strategy,
        fills: styles.fills,
        strokes: styles.strokes,
        effects: styles.effects,
        opacity: styles.opacity,
        cornerRadius: styles.cornerRadius,
        clipping: false,
        layoutMode: 'NONE',
        primaryAxisSizingMode: 'FIXED',
        counterAxisSizingMode: 'FIXED',
        ...(isAbsInAutoLayout ? { layoutPositioning: 'ABSOLUTE' as const } : {}),
        padding: { top: 0, right: 0, bottom: 0, left: 0 },
        itemSpacing: 0,
        constraints: { horizontal: 'MIN', vertical: 'MIN' },
        // The asset still has the proportions of its file.
        ...(markup === resolvedAsset.svgMarkup ? { svgAssetId: assetId } : {}),
        svgMarkup: sanitizeSvgMarkup(markup),
        children: [],
        metadata: {
          sourceTag: raw.tag,
          sourceId: raw.elementId,
          sourceClasses: raw.classNames,
          alt: raw.media?.alt,
          ...(raw.media?.objectFit ? { objectFit: raw.media.objectFit } : {}),
          ...(raw.media?.naturalWidth ? { naturalWidth: raw.media.naturalWidth } : {}),
          ...(raw.media?.naturalHeight ? { naturalHeight: raw.media.naturalHeight } : {}),
          positionMode: posMode,
          ...(zIndex !== undefined ? { zIndex } : {}),
          ...(Object.keys(styles.unsupportedCss).length > 0
            ? { unsupportedCss: styles.unsupportedCss }
            : {}),
        },
      };
    }

    const fills: Paint[] = [...styles.fills];
    if (options.includeImages && assetId) {
      fills.push({
        type: 'IMAGE',
        imageAssetId: assetId,
        scaleMode: mapObjectFitToScaleMode(raw.media?.objectFit),
        ...(raw.media?.objectPosition ? { objectPosition: raw.media.objectPosition } : {}),
        ...(raw.media?.naturalWidth ? { naturalWidth: raw.media.naturalWidth } : {}),
        ...(raw.media?.naturalHeight ? { naturalHeight: raw.media.naturalHeight } : {}),
        visible: true,
      });
    }
    return {
      id: raw.id,
      type: 'IMAGE',
      name,
      x: relX,
      y: relY,
      width: Math.max(1, finalWidth),
      height: Math.max(1, finalHeight),
      ...(styles.rotation !== 0 ? { rotation: styles.rotation } : {}),
      ...(styles.blendMode !== 'PASS_THROUGH' ? { blendMode: styles.blendMode } : {}),
      reconstructionStrategy: raw.media?.kind === 'canvas' ? 'RASTER_FALLBACK' : strategy,
      fills,
      strokes: styles.strokes,
      effects: styles.effects,
      opacity: styles.opacity,
      cornerRadius: styles.cornerRadius,
      clipping: true,
      layoutMode: 'NONE',
      primaryAxisSizingMode: 'FIXED',
      counterAxisSizingMode: 'FIXED',
      ...(isAbsInAutoLayout ? { layoutPositioning: 'ABSOLUTE' as const } : {}),
      padding: { top: 0, right: 0, bottom: 0, left: 0 },
      itemSpacing: 0,
      constraints: { horizontal: 'MIN', vertical: 'MIN' },
      imageAssetId: assetId,
      ...(styles.parsedClipPath ? { clipMaskSvg: styles.parsedClipPath.maskSvg } : {}),
      children: [],
      metadata: {
        sourceTag: raw.tag,
        sourceId: raw.elementId,
        sourceClasses: raw.classNames,
        alt: raw.media?.alt,
        positionMode: posMode,
        ...(zIndex !== undefined ? { zIndex } : {}),
        ...(Object.keys(styles.unsupportedCss).length > 0
          ? { unsupportedCss: styles.unsupportedCss }
          : {}),
      },
    };
  }

  // VECTOR (SVG) node
  if (nodeType === 'VECTOR') {
    const svgAssetId = raw.media?.assetId;
    const resolvedSvgAsset = svgAssetId ? rawAssets[svgAssetId] : undefined;

    // If an inline <svg> contained embedded raster <image> tags (e.g. <dotlottie-player> / Bodymovin)
    // and was rasterized to a 2x transparent PNG during asset resolution, emit it as an IMAGE node so
    // Figma renders every embedded photo & mask faithfully instead of dropping <image> tags!
    if (
      resolvedSvgAsset &&
      resolvedSvgAsset.status === 'embedded' &&
      resolvedSvgAsset.mimeType !== 'image/svg+xml'
    ) {
      const fills: Paint[] = [
        ...styles.fills,
        {
          type: 'IMAGE',
          imageAssetId: resolvedSvgAsset.id,
          scaleMode: 'FIT',
          ...(resolvedSvgAsset.width ? { naturalWidth: resolvedSvgAsset.width } : {}),
          ...(resolvedSvgAsset.height ? { naturalHeight: resolvedSvgAsset.height } : {}),
          visible: true,
        },
      ];
      return {
        id: raw.id,
        type: 'IMAGE',
        name,
        x: relX,
        y: relY,
        width: Math.max(1, finalWidth),
        height: Math.max(1, finalHeight),
        ...(styles.rotation !== 0 ? { rotation: styles.rotation } : {}),
        ...(styles.blendMode !== 'PASS_THROUGH' ? { blendMode: styles.blendMode } : {}),
        reconstructionStrategy: 'RASTER_FALLBACK',
        fills,
        strokes: styles.strokes,
        effects: styles.effects,
        opacity: styles.opacity,
        cornerRadius: styles.cornerRadius,
        clipping: false,
        layoutMode: 'NONE',
        primaryAxisSizingMode: 'FIXED',
        counterAxisSizingMode: 'FIXED',
        ...(isAbsInAutoLayout ? { layoutPositioning: 'ABSOLUTE' as const } : {}),
        padding: { top: 0, right: 0, bottom: 0, left: 0 },
        itemSpacing: 0,
        constraints: { horizontal: 'MIN', vertical: 'MIN' },
        imageAssetId: resolvedSvgAsset.id,
        children: [],
        metadata: {
          sourceTag: raw.tag,
          sourceId: raw.elementId,
          sourceClasses: raw.classNames,
          positionMode: posMode,
          ...(zIndex !== undefined ? { zIndex } : {}),
          ...(Object.keys(styles.unsupportedCss).length > 0
            ? { unsupportedCss: styles.unsupportedCss }
            : {}),
        },
      };
    }

    const cleanSvg = raw.media?.svgMarkup ? sanitizeSvgMarkup(raw.media.svgMarkup) : undefined;
    const vector: DesignNode = {
      id: raw.id,
      type: 'VECTOR',
      name,
      x: relX,
      y: relY,
      width: Math.max(1, finalWidth),
      height: Math.max(1, finalHeight),
      ...(styles.rotation !== 0 ? { rotation: styles.rotation } : {}),
      ...(styles.blendMode !== 'PASS_THROUGH' ? { blendMode: styles.blendMode } : {}),
      reconstructionStrategy: strategy,
      fills: styles.fills,
      strokes: styles.strokes,
      effects: styles.effects,
      opacity: styles.opacity,
      cornerRadius: styles.cornerRadius,
      // Browsers cut an SVG at its box, except with `overflow: visible`.
      clipping: raw.tag === 'svg' && styles.clipping,
      layoutMode: 'NONE',
      primaryAxisSizingMode: 'FIXED',
      counterAxisSizingMode: 'FIXED',
      ...(isAbsInAutoLayout ? { layoutPositioning: 'ABSOLUTE' as const } : {}),
      padding: { top: 0, right: 0, bottom: 0, left: 0 },
      itemSpacing: 0,
      constraints: { horizontal: 'MIN', vertical: 'MIN' },
      svgAssetId: raw.media?.assetId,
      svgMarkup: cleanSvg,
      children: [],
      metadata: {
        sourceTag: raw.tag,
        sourceId: raw.elementId,
        sourceClasses: raw.classNames,
        ...(raw.media?.alt ? { alt: raw.media.alt } : {}),
        ...(raw.media?.objectFit ? { objectFit: raw.media.objectFit } : {}),
        ...(raw.media?.naturalWidth ? { naturalWidth: raw.media.naturalWidth } : {}),
        ...(raw.media?.naturalHeight ? { naturalHeight: raw.media.naturalHeight } : {}),
        positionMode: posMode,
        ...(zIndex !== undefined ? { zIndex } : {}),
        ...(Object.keys(styles.unsupportedCss).length > 0
          ? { unsupportedCss: styles.unsupportedCss }
          : {}),
      },
    };
    // CSS can paint a box around an icon: an <svg> with its own background,
    // border, radius or padding (a white circle behind a chevron). Figma
    // draws SVG markup without that CSS, so keep the box as a frame and
    // inset the drawing by the padding and border.
    const pad = raw.geometry.padding;
    const border = {
      top: raw.visual.borderTop.style !== 'none' ? raw.visual.borderTop.width : 0,
      right: raw.visual.borderRight.style !== 'none' ? raw.visual.borderRight.width : 0,
      bottom: raw.visual.borderBottom.style !== 'none' ? raw.visual.borderBottom.width : 0,
      left: raw.visual.borderLeft.style !== 'none' ? raw.visual.borderLeft.width : 0,
    };
    const inset = {
      top: pad.top + border.top, right: pad.right + border.right,
      bottom: pad.bottom + border.bottom, left: pad.left + border.left,
    };
    const insetTotal = inset.top + inset.right + inset.bottom + inset.left;
    const innerW = vector.width - inset.left - inset.right;
    const innerH = vector.height - inset.top - inset.bottom;
    if ((styles.fills.length || styles.strokes.length || insetTotal > 0.5) && innerW >= 1 && innerH >= 1) {
      return {
        ...vector,
        id: `${raw.id}-box`,
        type: 'FRAME',
        name: `${name} box`,
        svgAssetId: undefined,
        svgMarkup: undefined,
        clipping: styles.cornerRadius.topLeft > 0 || styles.cornerRadius.topRight > 0 ||
          styles.cornerRadius.bottomLeft > 0 || styles.cornerRadius.bottomRight > 0,
        children: [{
          ...vector,
          x: round2(inset.left),
          y: round2(inset.top),
          width: round2(innerW),
          height: round2(innerH),
          fills: [],
          strokes: [],
          effects: [],
          opacity: 1,
          cornerRadius: { topLeft: 0, topRight: 0, bottomRight: 0, bottomLeft: 0 },
          rotation: undefined,
          blendMode: undefined,
          layoutPositioning: undefined,
        }],
      };
    }
    return vector;
  }

  // LINE (<hr>), RECTANGLE, or ELLIPSE
  if (nodeType === 'LINE' || nodeType === 'RECTANGLE' || nodeType === 'ELLIPSE') {
    // Classic CSS 0x0 border triangle hack (1 colored border + 2 transparent adjacent borders) -> crisp triangle VECTOR!
    const borderTriangleSvg = options.includeSvgs ? detectCssBorderTriangle(raw) : null;
    if (borderTriangleSvg) {
      return {
        id: raw.id,
        type: 'VECTOR',
        name: `${name} Triangle`,
        x: relX,
        y: relY,
        width: Math.max(1, finalWidth),
        height: Math.max(1, finalHeight),
        ...(styles.rotation !== 0 ? { rotation: styles.rotation } : {}),
        ...(styles.blendMode !== 'PASS_THROUGH' ? { blendMode: styles.blendMode } : {}),
        reconstructionStrategy: 'EDITABLE',
        fills: [],
        strokes: [],
        effects: styles.effects,
        opacity: styles.opacity,
        cornerRadius: { topLeft: 0, topRight: 0, bottomRight: 0, bottomLeft: 0 },
        clipping: false,
        layoutMode: 'NONE',
        primaryAxisSizingMode: 'FIXED',
        counterAxisSizingMode: 'FIXED',
        ...(isAbsInAutoLayout ? { layoutPositioning: 'ABSOLUTE' as const } : {}),
        padding: { top: 0, right: 0, bottom: 0, left: 0 },
        itemSpacing: 0,
        constraints: { horizontal: 'MIN', vertical: 'MIN' },
        svgMarkup: borderTriangleSvg,
        children: [],
        metadata: {
          sourceTag: raw.tag,
          sourceId: raw.elementId,
          sourceClasses: raw.classNames,
          isPseudo: raw.isPseudo,
          positionMode: posMode,
          ...(zIndex !== undefined ? { zIndex } : {}),
        },
      };
    }

    // CSS `clip-path` leaf shape (e.g. `polygon(0px 0px, 100% 0px, 50% 100%)` triangle/chevron/hexagon)
    // -> real editable Figma VECTOR shape with its solid/gradient fill!
    // A box without a paint has nothing to show: filling it drew a black shape.
    if (options.includeSvgs && styles.parsedClipPath && !raw.backgroundAssetId &&
        styles.fills.some(fill => fill.visible !== false && (fill.type !== 'SOLID' || (fill.opacity ?? 1) * fill.color.a > 0))) {
      return {
        id: raw.id,
        type: 'VECTOR',
        name: `${name} Shape`,
        x: relX,
        y: relY,
        width: Math.max(1, finalWidth),
        height: Math.max(1, finalHeight),
        ...(styles.rotation !== 0 ? { rotation: styles.rotation } : {}),
        ...(styles.blendMode !== 'PASS_THROUGH' ? { blendMode: styles.blendMode } : {}),
        reconstructionStrategy: 'EDITABLE',
        fills: [],
        strokes: [],
        effects: styles.effects,
        opacity: styles.opacity,
        cornerRadius: { topLeft: 0, topRight: 0, bottomRight: 0, bottomLeft: 0 },
        // A clip-path intersects the element's painted box. Its circle or
        // polygon can extend well beyond the original SVG viewport.
        clipping: true,
        layoutMode: 'NONE',
        primaryAxisSizingMode: 'FIXED',
        counterAxisSizingMode: 'FIXED',
        ...(isAbsInAutoLayout ? { layoutPositioning: 'ABSOLUTE' as const } : {}),
        padding: { top: 0, right: 0, bottom: 0, left: 0 },
        itemSpacing: 0,
        constraints: { horizontal: 'MIN', vertical: 'MIN' },
        svgMarkup: styles.parsedClipPath.buildFilledSvg(styles.fills),
        children: [],
        metadata: {
          sourceTag: raw.tag,
          sourceId: raw.elementId,
          sourceClasses: raw.classNames,
          isPseudo: raw.isPseudo,
          positionMode: posMode,
          ...(zIndex !== undefined ? { zIndex } : {}),
        },
      };
    }

    // Leaf shape / ::before / ::after whose CSS `background-image` resolved to an inline SVG
    // (e.g. `background-image: url("data:image/svg+xml;charset=UTF-8,...")` arrow icons) -> crisp VECTOR node!
    const bgAssetId = raw.backgroundAssetId;
    const resolvedBgAsset = bgAssetId ? rawAssets[bgAssetId] : undefined;
    if (
      options.includeSvgs &&
      resolvedBgAsset &&
      (resolvedBgAsset.status === 'inline-svg' || resolvedBgAsset.mimeType === 'image/svg+xml') &&
      resolvedBgAsset.svgMarkup
    ) {
      return {
        id: raw.id,
        type: 'VECTOR',
        name: raw.isPseudo ? `${name} Icon` : name,
        x: relX,
        y: relY,
        width: Math.max(1, finalWidth),
        height: Math.max(1, finalHeight),
        ...(styles.rotation !== 0 ? { rotation: styles.rotation } : {}),
        ...(styles.blendMode !== 'PASS_THROUGH' ? { blendMode: styles.blendMode } : {}),
        reconstructionStrategy: strategy,
        fills: styles.fills.filter((f) => f.type !== 'IMAGE'),
        strokes: styles.strokes,
        effects: styles.effects,
        opacity: styles.opacity,
        cornerRadius: styles.cornerRadius,
        clipping: false,
        layoutMode: 'NONE',
        primaryAxisSizingMode: 'FIXED',
        counterAxisSizingMode: 'FIXED',
        ...(isAbsInAutoLayout ? { layoutPositioning: 'ABSOLUTE' as const } : {}),
        padding: { top: 0, right: 0, bottom: 0, left: 0 },
        itemSpacing: 0,
        constraints: { horizontal: 'MIN', vertical: 'MIN' },
        svgAssetId: bgAssetId,
        svgMarkup: sanitizeSvgMarkup(resolvedBgAsset.svgMarkup),
        children: [],
        metadata: {
          sourceTag: raw.tag,
          sourceId: raw.elementId,
          sourceClasses: raw.classNames,
          isPseudo: raw.isPseudo,
          positionMode: posMode,
          ...(zIndex !== undefined ? { zIndex } : {}),
          ...(Object.keys(styles.unsupportedCss).length > 0
            ? { unsupportedCss: styles.unsupportedCss }
            : {}),
        },
      };
    }

    return {
      id: raw.id,
      type: nodeType,
      name,
      x: relX,
      y: relY,
      width: Math.max(1, finalWidth),
      height: Math.max(1, finalHeight),
      ...(styles.rotation !== 0 ? { rotation: styles.rotation } : {}),
      ...(styles.blendMode !== 'PASS_THROUGH' ? { blendMode: styles.blendMode } : {}),
      reconstructionStrategy: strategy,
      fills: styles.fills,
      strokes: styles.strokes,
      effects: styles.effects,
      opacity: styles.opacity,
      cornerRadius: styles.cornerRadius,
      clipping: styles.clipping,
      layoutMode: 'NONE',
      primaryAxisSizingMode: 'FIXED',
      counterAxisSizingMode: 'FIXED',
      ...(isAbsInAutoLayout ? { layoutPositioning: 'ABSOLUTE' as const } : {}),
      padding: { top: 0, right: 0, bottom: 0, left: 0 },
      itemSpacing: 0,
      constraints: { horizontal: 'MIN', vertical: 'MIN' },
      children: [],
      metadata: {
        sourceTag: raw.tag,
        sourceId: raw.elementId,
        sourceClasses: raw.classNames,
        isPseudo: raw.isPseudo,
        positionMode: posMode,
        ...(zIndex !== undefined ? { zIndex } : {}),
        ...(Object.keys(styles.unsupportedCss).length > 0
          ? { unsupportedCss: styles.unsupportedCss }
          : {}),
      },
    };
  }

  // FRAME container (including buttons, styled links, inputs, sections, divs)
  const layout = mapLayout(raw, options);
  const childAutoLayout = layout.layoutMode !== 'NONE';
  let orderedRawChildren = layout.reverseChildren ? [...raw.children].reverse() : raw.children;

  // Apply CSS stacking/z-index paint order for non-Auto-Layout containers
  if (!childAutoLayout) {
    orderedRawChildren = sortByVisualStackingOrder(orderedRawChildren, raw.layout.display);
  } else {
    orderedRawChildren = placeOverlays(orderedRawChildren, raw.layout.display, raw.children);
  }

  const convertedChildren: DesignNode[] = [...strips, ...(icon ? [icon] : [])];
  for (const child of orderedRawChildren) {
    const converted = convertRawNode(
      child,
      raw.geometry.x,
      raw.geometry.y,
      childAutoLayout,
      options,
      warnings,
      false,
      rawAssets,
    );
    if (converted && childAutoLayout && paddingShiftsText(child, converted)) {
      // Auto Layout sizes by the whole padded box, but a Figma text layer has
      // no padding, so the text sits at its place inside a frame of that size.
      const text = convertRawNode(child, child.geometry.x, child.geometry.y, false, options, warnings, false, rawAssets)!;
      convertedChildren.push({
        ...converted, id: `${child.id}-slot`, type: 'FRAME', fills: [], effects: [], opacity: 1, blendMode: undefined,
        primaryAxisSizingMode: 'FIXED', counterAxisSizingMode: 'FIXED',
        typography: undefined, text: undefined, textRuns: undefined, children: [text],
      });
    } else if (converted) convertedChildren.push(converted);
  }

  const tagLower = raw.tag.toLowerCase();
  const isButton = tagLower === 'button' || raw.role === 'button' ||
    (tagLower === 'input' && (raw.inputType === 'submit' || raw.inputType === 'button' || raw.inputType === 'reset'));
  const isLink = tagLower === 'a' || Boolean(raw.href);

  // Synthesize editable TEXT child inside buttons, inputs, or styled containers with direct text.
  // CRITICAL FIX (P0-BTN-1): Check whether a non-pseudo TEXT child already exists rather than requiring
  // `convertedChildren.length === 0`, so buttons with `::before`/`::after` pseudo-elements or icons NEVER lose their label!
  const fromPlaceholder = !raw.text?.trim() && (raw.tag === 'input' || raw.tag === 'textarea') &&
    Boolean(raw.placeholder?.trim());
  const directText = raw.text?.trim() || (fromPlaceholder ? raw.placeholder!.trim() : '');

  const hasNonPseudoTextChild = convertedChildren.some(
    (c) => c.type === 'TEXT' && !c.metadata?.isPseudo && Boolean(c.text?.trim()),
  );

  const hiddenIconLabel = icon && parseCssColor(raw.typography.color)?.a === 0;
  if (directText && !hiddenIconLabel && !hasNonPseudoTextChild) {
    const cleanLabel = sanitizeText(directText);
    const innerWidth = Math.max(1, round2(width - layout.padding.left - layout.padding.right));
    const innerHeight = Math.max(1, round2(height - layout.padding.top - layout.padding.bottom));
    // A placeholder is drawn in its ::placeholder colour, not the field's.
    const textStyle = fromPlaceholder && raw.placeholderStyle
      ? { ...raw.typography, color: raw.placeholderStyle.color, webkitTextFillColor: undefined }
      : raw.typography;
    const typography = options.extractTypography
      ? mapTypography(textStyle, {
          text: cleanLabel,
          boxHeight: innerHeight,
          isButtonLabel: isButton || isLink,
        })
      : undefined;

    if (typography && fromPlaceholder && raw.placeholderStyle && raw.placeholderStyle.opacity < 1) {
      typography.color = { ...typography.color, a: round2(typography.color.a * raw.placeholderStyle.opacity) };
    }
    if (typography && isButton) {
      // HTML <button> centers text vertically by default
      typography.textAlignVertical = typography.textAlignVertical ?? 'CENTER';
      // Native submit inputs expose a value rather than a measurable text
      // node. Their control height must not become a second line of text.
      if (tagLower === 'input' && !cleanLabel.includes('\n')) {
        typography.isSingleLine = true;
        typography.expectedLineCount = 1;
      }
    }

    // Position single-line labels inside buttons, links, pills, badges & centered flex boxes
    // using Chrome's exact Range glyph offset when measured, falling back to vertical centering!
    const effectiveLineH =
      typography?.lineHeightPx ??
      (typography ? typography.fontSize * 1.2 : innerHeight);
    const isFlexCentered =
      raw.layout.display.toLowerCase().includes('flex') &&
      raw.layout.alignItems.toLowerCase() === 'center';
    const shouldVertCenter = isButton || isLink || isFlexCentered;

    let labelX = layout.padding.left;
    let labelY = layout.padding.top;
    if (
      raw.typography.measuredTextOffsetX !== undefined &&
      raw.typography.measuredTextOffsetY !== undefined
    ) {
      // A wrapped label keeps the full content width. Its measured range
      // already includes centering, which Figma applies to each line again.
      if (typography?.textAlignHorizontal !== 'CENTER' || typography.isSingleLine) {
        labelX = round2(raw.typography.measuredTextOffsetX);
      }
      labelY = round2(raw.typography.measuredTextOffsetY);
    } else {
      // Center the label's own lines, not a single line, in the box.
      const lineCount = Math.max(1, raw.typography.measuredLineCount ?? cleanLabel.split('\n').length);
      const textHeight = effectiveLineH * lineCount;
      if (shouldVertCenter && innerHeight > textHeight + 2) {
        labelY = round2(layout.padding.top + (innerHeight - textHeight) / 2);
      }
    }

    // An inline link is as high as its glyphs, not as its line: put the line
    // where the browser drew it.
    const first = raw.typography.measuredLines?.[0];
    let lift = 0;
    if (!typography?.textAlignVertical && first?.top !== undefined && first.height) {
      const off = first.top + first.height / 2 - (raw.geometry.y + labelY + effectiveLineH / 2);
      if (Math.abs(off) > 1 && Math.abs(off) < effectiveLineH) lift = off;
    }

    const synthesizedLabel: DesignNode = {
      id: `${raw.id}-label`,
      type: 'TEXT',
      name: cleanLabel.slice(0, 40),
      x: Math.max(0, labelX),
      y: round2(Math.max(0, labelY) + lift),
      width: typography?.isSingleLine && raw.typography.measuredTextOffsetX !== undefined &&
        raw.typography.measuredTextWidth ? raw.typography.measuredTextWidth : innerWidth,
      height:
        (isButton || isLink || isFlexCentered) && typography?.isSingleLine
          ? round2(Math.min(innerHeight, Math.max(effectiveLineH, typography.fontSize * 1.2)))
          : innerHeight,
      reconstructionStrategy: 'EDITABLE',
      fills:
        styles.textClippedFills.length > 0
          ? styles.textClippedFills
          : typography
            ? [{ type: 'SOLID', color: typography.color, visible: true }]
            : [],
      strokes: textStrokes(raw.typography),
      effects: options.includeBordersAndShadows
        ? parseTextShadows(raw.typography.textShadow ?? raw.visual.textShadow)
        : [],
      opacity: 1,
      cornerRadius: { topLeft: 0, topRight: 0, bottomRight: 0, bottomLeft: 0 },
      clipping: false,
      layoutMode: 'NONE',
      primaryAxisSizingMode: 'AUTO',
      counterAxisSizingMode: 'AUTO',
      padding: { top: 0, right: 0, bottom: 0, left: 0 },
      itemSpacing: 0,
      constraints: { horizontal: 'MIN', vertical: 'MIN' },
      typography,
      text: cleanLabel,
      children: [],
      metadata: {
        sourceTag: '#text',
      },
    };

    // Insert synthesized label BEFORE any ::after pseudo-element so Auto Layout preserves [::before, label, ::after] order!
    const firstAfterIdx = convertedChildren.findIndex((c) => c.metadata?.isPseudo === 'after');
    if (firstAfterIdx >= 0) {
      convertedChildren.splice(firstAfterIdx, 0, synthesizedLabel);
    } else {
      convertedChildren.push(synthesizedLabel);
    }
  }

  // Empty landmark/button/link FRAME whose sole visual content is an inline SVG CSS background-image -> crisp VECTOR
  if (
    !isRoot &&
    convertedChildren.length === 0 &&
    !directText &&
    options.includeSvgs &&
    raw.backgroundAssetId
  ) {
    const resolvedBgAsset = rawAssets[raw.backgroundAssetId];
    if (
      resolvedBgAsset &&
      (resolvedBgAsset.status === 'inline-svg' || resolvedBgAsset.mimeType === 'image/svg+xml') &&
      resolvedBgAsset.svgMarkup
    ) {
      return {
        id: raw.id,
        type: 'VECTOR',
        name,
        x: relX,
        y: relY,
        width: Math.max(1, finalWidth),
        height: Math.max(1, finalHeight),
        ...(styles.rotation !== 0 ? { rotation: styles.rotation } : {}),
        ...(styles.blendMode !== 'PASS_THROUGH' ? { blendMode: styles.blendMode } : {}),
        reconstructionStrategy: strategy,
        fills: styles.fills.filter((f) => f.type !== 'IMAGE'),
        strokes: styles.strokes,
        effects: styles.effects,
        opacity: styles.opacity,
        cornerRadius: styles.cornerRadius,
        clipping: false,
        layoutMode: 'NONE',
        primaryAxisSizingMode: 'FIXED',
        counterAxisSizingMode: 'FIXED',
        ...(isAbsInAutoLayout ? { layoutPositioning: 'ABSOLUTE' as const } : {}),
        padding: { top: 0, right: 0, bottom: 0, left: 0 },
        itemSpacing: 0,
        constraints: { horizontal: 'MIN', vertical: 'MIN' },
        svgAssetId: raw.backgroundAssetId,
        svgMarkup: sanitizeSvgMarkup(resolvedBgAsset.svgMarkup),
        children: [],
        metadata: {
          sourceTag: raw.tag,
          sourceId: raw.elementId,
          sourceClasses: raw.classNames,
          role: raw.role,
          href: options.captureLinksAndButtons ? raw.href : undefined,
          isPseudo: raw.isPseudo,
          positionMode: posMode,
          ...(zIndex !== undefined ? { zIndex } : {}),
          ...(Object.keys(styles.unsupportedCss).length > 0
            ? { unsupportedCss: styles.unsupportedCss }
            : {}),
        },
      };
    }
  }

  return {
    id: raw.id,
    type: 'FRAME',
    name,
    x: relX,
    y: relY,
    width: Math.max(1, finalWidth),
    height: Math.max(1, finalHeight),
    ...(styles.rotation !== 0 ? { rotation: styles.rotation } : {}),
    ...(styles.blendMode !== 'PASS_THROUGH' ? { blendMode: styles.blendMode } : {}),
    reconstructionStrategy: strategy,
    fills: icon ? styles.fills.filter(f => f.type !== 'IMAGE') : styles.fills,
    strokes: styles.strokes,
    effects: styles.effects,
    opacity: styles.opacity,
    cornerRadius: styles.cornerRadius,
    clipping: isRoot ? false : Boolean(icon) || styles.clipping,
    layoutMode: layout.layoutMode,
    primaryAxisSizingMode: layout.primaryAxisSizingMode,
    counterAxisSizingMode: layout.counterAxisSizingMode,
    ...(layout.primaryAxisAlignItems
      ? { primaryAxisAlignItems: layout.primaryAxisAlignItems }
      : {}),
    ...(layout.counterAxisAlignItems
      ? { counterAxisAlignItems: layout.counterAxisAlignItems }
      : {}),
    ...(layout.layoutWrap ? { layoutWrap: layout.layoutWrap } : {}),
    ...(isAbsInAutoLayout ? { layoutPositioning: 'ABSOLUTE' as const } : {}),
    padding: layout.padding,
    itemSpacing: layout.itemSpacing,
    ...(layout.counterAxisSpacing !== undefined
      ? { counterAxisSpacing: layout.counterAxisSpacing }
      : {}),
    constraints: { horizontal: 'MIN', vertical: 'MIN' },
    ...(styles.parsedClipPath ? { clipMaskSvg: styles.parsedClipPath.maskSvg } : {}),
    children: convertedChildren,
    metadata: {
      sourceTag: raw.tag,
      sourceId: raw.elementId,
      sourceClasses: raw.classNames,
      role: raw.role,
      href: options.captureLinksAndButtons ? raw.href : undefined,
      isButton: options.captureLinksAndButtons ? isButton : undefined,
      isLink: options.captureLinksAndButtons ? isLink : undefined,
      isPseudo: raw.isPseudo,
      isShadowHost: raw.isShadowHost,
      positionMode: posMode,
      ...(zIndex !== undefined ? { zIndex } : {}),
      autoLayoutHint: layout.autoLayoutHint,
      ...(layout.gridInfo ? { gridInfo: layout.gridInfo } : {}),
      ...(Object.keys(styles.unsupportedCss).length > 0
        ? { unsupportedCss: styles.unsupportedCss }
        : {}),
    },
  };
}

function collectDesignStats(
  root: DesignNode,
  assets: Record<string, AssetManifestEntry>,
  unsupportedElements: number,
): DesignStats {
  const stats: DesignStats = {
    totalNodes: 0,
    frameNodes: 0,
    textNodes: 0,
    imageNodes: 0,
    vectorNodes: 0,
    shapeNodes: 0,
    autoLayoutFrames: 0,
    unsupportedElements,
    missingAssets: 0,
    embeddedAssets: 0,
  };

  const walk = (node: DesignNode): void => {
    stats.totalNodes += 1;
    switch (node.type) {
      case 'FRAME':
      case 'GROUP':
        stats.frameNodes += 1;
        if (node.layoutMode !== 'NONE') stats.autoLayoutFrames += 1;
        break;
      case 'TEXT':
        stats.textNodes += 1;
        break;
      case 'IMAGE':
        stats.imageNodes += 1;
        break;
      case 'VECTOR':
        stats.vectorNodes += 1;
        break;
      case 'RECTANGLE':
      case 'ELLIPSE':
      case 'LINE':
        stats.shapeNodes += 1;
        break;
    }
    for (const child of node.children) walk(child);
  };

  walk(root);

  for (const asset of Object.values(assets)) {
    if (asset.status === 'embedded' || asset.status === 'inline-svg') {
      stats.embeddedAssets += 1;
    } else {
      stats.missingAssets += 1;
    }
  }

  return stats;
}

/**
 * Main conversion entry point: transforms a RawCaptureDocument into a standardized,
 * optimized Web2FigmaDocument complete with rich text, stacking order, semantic numbering,
 * and Visual Fidelity QualityReport.
 */
export function convertCaptureToDesign(capture: RawCaptureDocument): Web2FigmaDocument {
  const warnings: CaptureWarning[] = [...capture.warnings];

  const convertedRoot = convertRawNode(
    capture.root,
    capture.pageDimensions.originX,
    capture.pageDimensions.originY,
    false,
    capture.options,
    warnings,
    true,
    capture.assets,
  );

  const fallbackRoot: DesignNode = convertedRoot ?? {
    id: 'root',
    type: 'FRAME',
    name: capture.title || 'Captured Page',
    x: 0,
    y: 0,
    width: Math.max(1, capture.pageDimensions.width),
    height: Math.max(1, capture.pageDimensions.height),
    fills: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1, a: 1 }, visible: true }],
    strokes: [],
    effects: [],
    opacity: 1,
    cornerRadius: { topLeft: 0, topRight: 0, bottomRight: 0, bottomLeft: 0 },
    clipping: true,
    layoutMode: 'NONE',
    primaryAxisSizingMode: 'FIXED',
    counterAxisSizingMode: 'FIXED',
    padding: { top: 0, right: 0, bottom: 0, left: 0 },
    itemSpacing: 0,
    constraints: { horizontal: 'MIN', vertical: 'MIN' },
    children: [],
  };

  const optimizedRoot = optimizeDesignTree(fallbackRoot, true);
  assignRepeatedSiblingNames(optimizedRoot);
  // Every card of a carousel, not only those in its window (see carousels.ts).
  if (capture.mode !== 'visible-viewport') revealCarousels(optimizedRoot);
  optimizedRoot.name = `${capture.title || capture.domain || 'Web Page'} (${Math.round(capture.viewport.width)}px)`;
  if (optimizedRoot.fills.length === 0) {
    optimizedRoot.fills = [{ type: 'SOLID', color: { r: 1, g: 1, b: 1, a: 1 }, visible: true }];
  }

  const assets: Record<string, AssetManifestEntry> = {};
  for (const [id, rec] of Object.entries(capture.assets)) {
    assets[id] = {
      id: rec.id,
      kind: rec.kind,
      originalUrl: rec.originalUrl,
      mimeType: rec.mimeType,
      width: rec.width,
      height: rec.height,
      dataUri: rec.dataUri,
      svgMarkup: rec.svgMarkup ? sanitizeSvgMarkup(rec.svgMarkup) : undefined,
      zipPath: rec.zipPath,
      byteLength: rec.byteLength,
      status: rec.status,
      ...(rec.lifecycleStatus ? { lifecycleStatus: rec.lifecycleStatus } : {}),
      error: rec.error,
    };
  }

  const stats = collectDesignStats(optimizedRoot, assets, capture.stats.unsupportedElements);

  const doc: Web2FigmaDocument = {
    schemaVersion: SCHEMA_VERSION,
    metadata: {
      schemaVersion: SCHEMA_VERSION,
      generator: `${APP_NAME} Chrome Extension ${APP_VERSION}`,
      capturedAt: capture.capturedAt,
      url: capture.url,
      domain: capture.domain,
      title: capture.title,
      mode: capture.mode,
      captureState: capture.captureState ?? capture.options.captureState ?? 'current',
      viewport: capture.viewport,
      pageWidth: round2(capture.pageDimensions.width),
      pageHeight: round2(capture.pageDimensions.height),
      fontsDetected: capture.fontsDetected,
      thumbnailDataUrl: capture.thumbnailDataUrl,
    },
    root: optimizedRoot,
    assets,
    stats,
    warnings,
  };

  doc.qualityReport = buildQualityReport(capture, doc);
  return doc;
}
