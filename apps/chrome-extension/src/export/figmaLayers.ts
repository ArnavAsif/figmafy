import { createGlyphWriter, type TextReport } from './textGlyphs.js';
import { withFigmaFonts, withScriptFonts } from './scriptFonts.js';
import { figmaStyleName, type DesignNode, type Paint, type RGBA, type TypographyStyle, type Web2FigmaDocument } from '@web2figma/shared-schema';
import { symbolId, type ImageRefs } from './figmaImages.js';
import type { SvgShape } from './figmaVectors.js';

const identity = { m00: 1, m01: 0, m02: 0, m10: 0, m11: 1, m12: 0 };
export const pageColor = { r: 0.96, g: 0.96, b: 0.96, a: 1 };
const documentId = { sessionID: 0, localID: 0 };
export const pageId = { sessionID: 0, localID: 1 };
const base = { phase: 'CREATED', visible: true, opacity: 1, transform: identity };
const black = { r: 0, g: 0, b: 0, a: 1 };

// Kiwi strings are NUL-terminated. Keep character indices stable for rich text.
function clean(value: string) {
  return value.replaceAll('\0', '\uFFFD');
}

function solid(color: RGBA, opacity = 1) {
  return {
    type: 'SOLID', color: { ...color, a: 1 }, opacity: color.a * opacity,
    visible: true, blendMode: 'NORMAL',
  };
}

function paints(fills: Paint[], refs: ImageRefs) {
  const result = [];
  for (const fill of fills) {
    if (fill.visible === false) continue;
    const common = { type: fill.type, opacity: fill.opacity ?? 1, visible: true, blendMode: 'NORMAL' };
    if (fill.type === 'SOLID') {
      result.push(solid(fill.color, fill.opacity));
    } else if (fill.type === 'IMAGE') {
      const ref = refs.get(fill.imageAssetId);
      if (!ref) continue;
      const { animatedImage, ...image } = ref;
      result.push({
        ...common, image, transform: identity, scale: fill.scalingFactor ?? 1,
        ...(animatedImage && { animatedImage, animationFrame: 0 }),
        imageScaleMode: fill.scaleMode === 'CROP' ? 'FILL' : fill.scaleMode,
      });
    } else {
      const [[m00, m01, m02], [m10, m11, m12]] = fill.gradientTransform;
      result.push({ ...common, stops: fill.gradientStops, transform: { m00, m01, m02, m10, m11, m12 } });
    }
  }
  return result;
}

function textStyle(t?: TypographyStyle) {
  const italic = t?.fontStyle === 'ITALIC';
  const style = figmaStyleName(t?.fontFamily || 'Inter', t?.fontWeight ?? 400, italic);
  // The file's own face name only fits when Figma's copy has that weight.
  const sameFace = t?.fontStyleName || style.replace(/ /g, '') === figmaStyleName('', t?.fontWeight ?? 400, italic).replace(/ /g, '');
  return {
    fontName: { family: clean(t?.fontFamily || 'Inter'), style: clean(t?.fontStyleName || style),
      postscript: clean(sameFace && t?.fontPostscript || '') },
    fontSize: t?.fontSize ?? 16,
    lineHeight: t?.lineHeightPx ? { value: t.lineHeightPx, units: 'PIXELS' }
      : t?.lineHeightPercent ? { value: t.lineHeightPercent / 100, units: 'RAW' }
      : { value: 100, units: 'PERCENT' },
    letterSpacing: { value: t?.letterSpacingPx ?? 0, units: 'PIXELS' },
    textDecoration: t?.textDecoration ?? 'NONE',
    ...(t?.decorationColor && { textDecorationFillPaints: [solid(t.decorationColor)] }),
    ...(t?.decorationThicknessPx && { textDecorationThickness: { value: t.decorationThicknessPx, units: 'PIXELS' } }),
    textCase: t?.textTransform ?? 'ORIGINAL',
  };
}

function textFields(node: DesignNode, refs: ImageRefs) {
  const characters = clean(node.text ?? '');
  const t = node.typography;
  const textData: Record<string, unknown> = {
    characters,
    lines: characters.split('\n').map(() => ({ lineType: 'PLAIN', indentationLevel: 0 })),
  };
  if (node.textRuns?.length) {
    const ids = new Array<number>(characters.length).fill(0);
    textData.characterStyleIDs = ids;
    textData.styleOverrideTable = node.textRuns.map((run, i) => {
      ids.fill(i + 1, Math.max(0, run.start), Math.min(characters.length, run.end));
      return {
        styleID: i + 1, ...textStyle(run.typography),
        fillPaints: run.fills?.length ? paints(run.fills, refs) : [solid(run.typography.color)],
        ...(run.href && /^https?:\/\//i.test(run.href) && { hyperlink: { url: clean(run.href) } }),
      };
    });
  }
  return {
    ...textStyle(t), textData, textAutoResize: !characters.includes('\n') &&
      (!t?.measuredLines?.length || Math.abs(t.measuredLines[0]!.width - node.width) <= 1) &&
      (t?.isSingleLine || t?.expectedLineCount === 1 || t?.whiteSpace === 'nowrap')
      ? 'WIDTH_AND_HEIGHT' : 'NONE',
    textUserLayoutVersion: 4, textExplicitLayoutVersion: 1, textBidiVersion: 1,
    paragraphSpacing: t?.paragraphSpacingPx ?? 0, paragraphIndent: t?.paragraphIndentPx ?? 0,
    textAlignHorizontal: t?.textAlignHorizontal ?? 'LEFT', textAlignVertical: t?.textAlignVertical ?? 'TOP',
  };
}

function layoutFields(node: DesignNode) {
  if (node.layoutMode === 'NONE') return {};
  return {
    stackMode: node.layoutMode,
    stackPrimarySizing: node.primaryAxisSizingMode === 'AUTO' ? 'RESIZE_TO_FIT' : 'FIXED',
    stackCounterSizing: node.counterAxisSizingMode === 'AUTO' ? 'RESIZE_TO_FIT' : 'FIXED',
    stackPrimaryAlignItems: node.primaryAxisAlignItems ?? 'MIN',
    stackCounterAlignItems: node.counterAxisAlignItems ?? 'MIN',
    stackSpacing: node.itemSpacing, stackCounterSpacing: node.counterAxisSpacing ?? node.itemSpacing,
    stackWrap: node.layoutWrap ?? 'NO_WRAP',
    stackHorizontalPadding: node.padding.left, stackVerticalPadding: node.padding.top,
    stackPaddingRight: node.padding.right, stackPaddingBottom: node.padding.bottom,
  };
}

function borderFields(node: DesignNode) {
  const { topLeft, topRight, bottomRight, bottomLeft } = node.cornerRadius;
  const s = node.strokes[0];
  return {
    cornerRadius: topLeft,
    ...(new Set([topLeft, topRight, bottomRight, bottomLeft]).size > 1 && {
      rectangleCornerRadiiIndependent: true,
      rectangleTopLeftCornerRadius: topLeft, rectangleTopRightCornerRadius: topRight,
      rectangleBottomLeftCornerRadius: bottomLeft, rectangleBottomRightCornerRadius: bottomRight,
    }),
    ...(s && {
      strokePaints: node.strokes.flatMap((stroke) => stroke.paint ? paints([stroke.paint], new Map()) : [solid(stroke.color)]),
      strokeWeight: s.weight, strokeAlign: s.align, dashPattern: s.dashPattern ?? [],
      ...([s.topWeight, s.rightWeight, s.bottomWeight, s.leftWeight].some((v) => v !== undefined) && {
        borderStrokeWeightsIndependent: true,
        borderTopWeight: s.topWeight ?? s.weight, borderRightWeight: s.rightWeight ?? s.weight,
        borderBottomWeight: s.bottomWeight ?? s.weight, borderLeftWeight: s.leftWeight ?? s.weight,
      }),
    }),
  };
}

function transform(node: DesignNode) {
  const angle = (node.rotation ?? 0) * Math.PI / 180;
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const up = node.mirrored ? -1 : 1;
  return {
    m00: c, m01: -s * up, m02: node.x + ((1 - c) * node.width + s * up * node.height) / 2,
    m10: s, m11: c * up, m12: node.y + ((1 - c * up) * node.height - s * node.width) / 2,
  };
}

/** An emoji used as an icon: as text it would be an empty box until edited in Figma. */
function symbolImage(node: DesignNode): DesignNode {
  return { ...node, type: 'IMAGE', strokes: [], fills: [{ type: 'IMAGE', imageAssetId: symbolId(node), scaleMode: 'FILL', visible: true }] };
}

export function figmaLayers(
  root: DesignNode,
  refs: ImageRefs,
  blobs: { bytes: Uint8Array }[] = [],
  vectors = new Map<DesignNode, SvgShape[]>(),
  outlines?: Web2FigmaDocument['fontOutlines'],
  report?: TextReport,
) {
  const derivedText = createGlyphWriter(blobs, outlines, report);
  const rootId = { sessionID: 1, localID: 1 };
  const nodeChanges: Record<string, unknown>[] = [
    { ...base, guid: documentId, type: 'DOCUMENT', name: 'Document', documentColorProfile: 'SRGB',
      containersSupportFillStrokeAndCorners: true },
    { ...base, guid: pageId, type: 'CANVAS', name: 'Page 1', pageType: 'DESIGN',
      ...(root.type === 'FRAME' && { prototypeStartNodeID: rootId, prototypeBackgroundColor: pageColor }),
      parentIndex: { guid: documentId, position: '!' }, backgroundColor: pageColor, backgroundEnabled: true },
    { ...base, guid: { sessionID: 0, localID: 2 }, type: 'CANVAS', name: 'Internal Only Canvas',
      parentIndex: { guid: documentId, position: '"' }, internalOnly: true },
  ];
  function append(source: DesignNode, parent: typeof pageId, index: number) {
    // Complex scripts need Figma's shaper and a font it has (see scriptFonts).
    let node = source.type === 'TEXT' && refs.has(symbolId(source)) ? symbolImage(source)
      : source.type === 'TEXT' ? withScriptFonts(source, true) : source;
    let cachedText = node.type === 'TEXT' ? derivedText(node, textStyle, source) : undefined;
    if (node.type === 'TEXT' && !cachedText) node = withScriptFonts(source);
    // Without cached glyphs, text in a font Figma may lack would be invisible.
    if (node.type === 'TEXT' && !cachedText) node = withFigmaFonts(node);
    const guid = source === root ? rootId : { sessionID: 1, localID: nodeChanges.length - 2 };
    // Fixed-width keys preserve paint order even for hundreds of siblings.
    const position = index.toString(36).padStart(6, '0');
    const shapes = vectors.get(node);
    const rectangle = node.type === 'IMAGE' || node.type === 'VECTOR' ||
      (node.type === 'LINE' && (!node.strokes.length || node.height > 2));
    const type = shapes ? 'FRAME' : rectangle ? 'RECTANGLE' : node.type;
    const fills = [...node.fills];
    if (node.type === 'VECTOR' && !shapes) {
      fills.push({ type: 'IMAGE', imageAssetId: node.svgMarkup ? node.id : node.svgAssetId || node.id, scaleMode: 'FIT' });
    }
    const fillPaints = paints(fills, refs);
    const derivedTextData = type === 'TEXT' ? cachedText : undefined;
    cachedText = undefined;
    if (type === 'TEXT' && report) {
      report.texts++;
      if (derivedTextData) report.cached++;
      else report.native++;
      if (node !== source) report.scriptFonts++;
    }
    if (type === 'TEXT' && !fillPaints.length) fillPaints.push(solid(node.typography?.color ?? black));
    nodeChanges.push({
      ...base, guid, parentIndex: { guid: parent, position }, type, name: clean(node.name),
      ...(node === root && type === 'FRAME' && {
        prototypeStartingPoint: { name: clean(root.name), position: '!' },
      }),
      size: { x: Math.max(0.01, node.width), y: type === 'LINE' ? 0 : Math.max(0.01, node.height) },
      transform: transform(node), opacity: node.opacity, blendMode: node.blendMode ?? 'PASS_THROUGH',
      horizontalConstraint: node.constraints.horizontal, verticalConstraint: node.constraints.vertical,
      fillPaints, ...borderFields(node),
      effects: node.effects.map((fx) => ({
        ...fx, type: fx.type === 'LAYER_BLUR' ? 'FOREGROUND_BLUR' : fx.type, blendMode: 'NORMAL',
      })),
      ...(node.isMask && { mask: true, maskType: 'ALPHA' }),
      ...(type === 'FRAME' && { frameMaskDisabled: !node.clipping, containerSupportsFillStrokeAndCorners: true, ...layoutFields(node) }),
      ...(node.layoutPositioning === 'ABSOLUTE' && { stackPositioning: 'ABSOLUTE' }),
      ...(type === 'TEXT' && textFields(node, refs)),
      ...(derivedTextData && { derivedTextData }),
    });
    // Keep the original SVG viewport as a frame, with each path editable inside it.
    shapes?.forEach((shape, i) => {
      const size = { x: node.width, y: node.height };
      const vectorNetworkBlob = blobs.push({ bytes: shape.network }) - 1;
      nodeChanges.push({
        ...base, type: 'VECTOR', name: clean(shape.name), size, opacity: shape.opacity,
        guid: { sessionID: 1, localID: nodeChanges.length - 2 },
        parentIndex: { guid, position: i.toString(36).padStart(6, '0') },
        horizontalConstraint: 'SCALE', verticalConstraint: 'SCALE',
        vectorData: { vectorNetworkBlob, normalizedSize: size },
        fillPaints: shape.fill ? [solid(shape.fill)] : [],
        strokePaints: shape.stroke ? [solid(shape.stroke)] : [],
        strokeWeight: shape.weight, strokeAlign: 'CENTER', strokeCap: shape.cap, strokeJoin: shape.join,
      });
    });
    node.children.forEach((child, i) => append(child, guid, i + (shapes?.length ?? 0)));
  }
  append(root, pageId, 0);
  return nodeChanges;
}
