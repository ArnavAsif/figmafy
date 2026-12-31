import type { DesignNode } from '@web2figma/shared-schema';
import type { FontResolver } from '../assets/fontResolver.js';
import type { FigmaImageStore } from '../assets/imageStore.js';
import type {
  FigmaImportOptions,
  NodeImportErrorRecord,
  TextWrappingMismatchRecord,
} from '../messages.js';
import {
  applyBlendMode,
  applyCornerRadius,
  applyEffects,
  applyRotation,
  applyStrokes,
  buildFigmaPaints,
  toFigmaRGB,
} from './paintApplier.js';

export interface GenerationContext {
  options: FigmaImportOptions;
  fontResolver: FontResolver;
  imageStore: FigmaImageStore;
  totalNodes: number;
  processed: number;
  created: number;
  failed: number;
  warnings: string[];
  importErrors: NodeImportErrorRecord[];
  textWrappingMismatches: TextWrappingMismatchRecord[];
  cancelled: boolean;
  onProgress: (message: string) => void;
}

function clampDim(val: number): number {
  if (!Number.isFinite(val)) return 1;
  return Math.max(0.01, val);
}

function yieldBatch(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function applyTextTransform(
  text: string,
  transform: 'ORIGINAL' | 'UPPER' | 'LOWER' | 'TITLE' | undefined,
): string {
  if (!transform || transform === 'ORIGINAL') return text;
  if (transform === 'UPPER') return text.toUpperCase();
  if (transform === 'LOWER') return text.toLowerCase();
  if (transform === 'TITLE') {
    return text.replace(/\b\w/g, (c) => c.toUpperCase());
  }
  return text;
}

function createMissingPlaceholder(
  node: DesignNode,
  label: string,
  scale: number,
): FrameNode {
  const placeholder = figma.createFrame();
  placeholder.name = `${node.name} (Missing Asset)`;
  placeholder.resize(clampDim(node.width * scale), clampDim(node.height * scale));
  placeholder.fills = [{ type: 'SOLID', color: { r: 0.55, g: 0.58, b: 0.65 }, opacity: 0.16 }];
  placeholder.strokes = [{ type: 'SOLID', color: { r: 0.55, g: 0.58, b: 0.65 }, opacity: 0.45 }];
  placeholder.strokeWeight = 1;
  placeholder.dashPattern = [4, 4];
  placeholder.clipsContent = true;
  applyCornerRadius(placeholder, node.cornerRadius, scale);

  // Store original asset URL in plugin data for designer reference
  if (node.imageAssetId) {
    placeholder.setPluginData('web2figma_missing_asset_id', node.imageAssetId);
  }
  placeholder.setPluginData('web2figma_placeholder_note', label);
  return placeholder;
}

async function createTextNode(
  node: DesignNode,
  ctx: GenerationContext,
  parentLayoutMode: 'NONE' | 'HORIZONTAL' | 'VERTICAL' = 'NONE',
): Promise<TextNode> {
  const scale = ctx.options.scale;
  const textNode = figma.createText();
  textNode.name = node.name || 'Text';
  textNode.opacity = Math.max(0, Math.min(1, node.opacity));

  const typo = node.typography;
  const loadedFont = await ctx.fontResolver.resolveAndLoad(typo);
  textNode.fontName = loadedFont;

  const fontSize = Math.max(1, (typo?.fontSize ?? 16) * scale);
  textNode.fontSize = fontSize;

  const content = applyTextTransform(node.text ?? '', typo?.textTransform);
  textNode.characters = content;

  if (typo?.lineHeightPx && typo.lineHeightPx > 0) {
    textNode.lineHeight = {
      unit: 'PIXELS',
      value: Math.max(1, typo.lineHeightPx * scale),
    };
  } else if (typo?.lineHeightPercent && typo.lineHeightPercent > 0) {
    textNode.lineHeight = {
      unit: 'PERCENT',
      value: typo.lineHeightPercent,
    };
  }

  if (typo && typo.letterSpacingPx !== 0) {
    textNode.letterSpacing = {
      unit: 'PIXELS',
      value: typo.letterSpacingPx * scale,
    };
  }

  if (typo?.textAlignHorizontal) {
    textNode.textAlignHorizontal = typo.textAlignHorizontal;
  }
  if (typo?.textAlignVertical) {
    textNode.textAlignVertical = typo.textAlignVertical;
  }
  if (typo?.paragraphSpacingPx && typo.paragraphSpacingPx > 0) {
    textNode.paragraphSpacing = typo.paragraphSpacingPx * scale;
  }
  if (typo?.paragraphIndentPx && typo.paragraphIndentPx > 0) {
    textNode.paragraphIndent = typo.paragraphIndentPx * scale;
  }

  if (typo?.textDecoration === 'UNDERLINE') {
    textNode.textDecoration = 'UNDERLINE';
  } else if (typo?.textDecoration === 'STRIKETHROUGH') {
    textNode.textDecoration = 'STRIKETHROUGH';
  }

  // CRITICAL FIX (background-clip: text): If node.fills contains a gradient (or image) fill,
  // apply it directly to TextNode.fills instead of overwriting it with solid typo.color!
  const hasGradientTextFill = node.fills.some(
    (f) =>
      f.type === 'GRADIENT_LINEAR' ||
      f.type === 'GRADIENT_RADIAL' ||
      f.type === 'GRADIENT_ANGULAR',
  );
  if (hasGradientTextFill) {
    const paints = buildFigmaPaints(node.fills, ctx.imageStore);
    if (paints.length > 0) textNode.fills = paints;
  } else if (typo?.color) {
    textNode.fills = [
      {
        type: 'SOLID',
        color: toFigmaRGB(typo.color),
        opacity: Math.max(0, Math.min(1, typo.color.a)),
      },
    ];
  } else if (node.fills.length > 0) {
    const paints = buildFigmaPaints(node.fills, ctx.imageStore);
    if (paints.length > 0) textNode.fills = paints;
  }

  // Apply rich-text inline runs (bold/italic/colored/link spans inside a single editable TextNode)
  if (node.textRuns && node.textRuns.length > 0 && content.length > 0) {
    for (const run of node.textRuns) {
      const start = Math.max(0, Math.min(content.length, run.start));
      const end = Math.max(start, Math.min(content.length, run.end));
      if (start >= end) continue;

      const runFont = await ctx.fontResolver.resolveAndLoad(run.typography);
      textNode.setRangeFontName(start, end, runFont);
      textNode.setRangeFontSize(start, end, Math.max(1, run.typography.fontSize * scale));
      if (run.fills && run.fills.length > 0) {
        const rangePaints = buildFigmaPaints(run.fills, ctx.imageStore);
        if (rangePaints.length > 0) {
          textNode.setRangeFills(start, end, rangePaints);
        }
      } else {
        textNode.setRangeFills(start, end, [
          {
            type: 'SOLID',
            color: toFigmaRGB(run.typography.color),
            opacity: Math.max(0, Math.min(1, run.typography.color.a)),
          },
        ]);
      }
      if (run.typography.textDecoration === 'UNDERLINE') {
        textNode.setRangeTextDecoration(start, end, 'UNDERLINE');
      } else if (run.typography.textDecoration === 'STRIKETHROUGH') {
        textNode.setRangeTextDecoration(start, end, 'STRIKETHROUGH');
      }
      if (run.typography.letterSpacingPx !== 0) {
        textNode.setRangeLetterSpacing(start, end, {
          unit: 'PIXELS',
          value: run.typography.letterSpacingPx * scale,
        });
      }
      if (run.href && /^https?:\/\//i.test(run.href)) {
        try {
          textNode.setRangeHyperlink(start, end, { type: 'URL', value: run.href });
        } catch {
          // Ignore invalid hyperlink targets gracefully
        }
      }
    }
  }

  applyStrokes(textNode, node.strokes, scale);
  applyEffects(textNode, node.effects, scale);
  applyBlendMode(textNode, node.blendMode);
  applyRotation(textNode, node);

  const targetW = clampDim(node.width * scale);
  const targetH = clampDim(node.height * scale);
  const effectiveLineHeight =
    (typo?.lineHeightPx ? typo.lineHeightPx * scale : undefined) ??
    (typo?.lineHeightPercent ? (typo.lineHeightPercent / 100) * fontSize : undefined) ??
    fontSize * 1.25;

  // CRITICAL FIX (P1-TXT-1): Determine single-line vs multi-line accurately!
  // Single-line text (button labels, nav links, badges, short headings) uses WIDTH_AND_HEIGHT
  // so Chrome-vs-Figma subpixel font metric deltas NEVER cause accidental 2-line wrapping.
  // nowrap/pre text never wraps on its own; its line breaks (<br>) stay explicit.
  let measuredBreaksApplied = false;
  const noSoftWrap = typo?.whiteSpace === 'nowrap' || typo?.whiteSpace === 'pre';
  const isSingleLine = noSoftWrap ||
    !content.includes('\n') &&
    (typo?.isSingleLine === true ||
      typo?.expectedLineCount === 1 ||
      typo?.whiteSpace === 'nowrap' ||
      (typo?.expectedLineCount === undefined && targetH <= effectiveLineHeight * 1.48));

  if (isSingleLine) {
    textNode.textAutoResize = 'WIDTH_AND_HEIGHT';
    // CRITICAL FIX (Horizontal Auto Layout flex-slot width preservation):
    // Inside a HORIZONTAL Auto Layout parent (e.g. FAQ question row `<h3>` 784px + `+` icon),
    // letting WIDTH_AND_HEIGHT shrink `<h3>` from 784px down to 320px pulls the `+` icon left!
    // Keep the exact browser slot width when targetW is wider than the natural single-line text width!
    const naturalW = textNode.width;
    const naturalH = textNode.height;
    if (
      parentLayoutMode === 'HORIZONTAL' &&
      Number.isFinite(naturalW) &&
      targetW > naturalW + 4
    ) {
      textNode.textAutoResize = 'NONE';
      textNode.resize(targetW, Math.max(naturalH || targetH, targetH));
    }
  } else {
    // Multi-line paragraph/heading: add 2px subpixel cushion, plus a modest proportional cushion
    // on large display headings when Figma substituted a wider fallback font (prevents 2-line headings
    // like "Big challenge? Bring it on." from wrapping to 3 lines and crashing into buttons below!)
    const fontWasSubstituted =
      Boolean(typo?.fontFamily) &&
      loadedFont.family.toLowerCase() !== typo!.fontFamily.toLowerCase();
    const expectedLineEstimate = typo?.expectedLineCount ?? Math.round(targetH / Math.max(1, effectiveLineHeight));
    const displayFallbackCushion =
      fontWasSubstituted &&
      parentLayoutMode === 'NONE' &&
      fontSize >= 28 * scale &&
      expectedLineEstimate <= 3
        ? Math.min(fontSize * 0.65, targetW * 0.08)
        : 0;
    textNode.textAutoResize = 'HEIGHT';
    const breaks = content.length === (node.text ?? '').length ? measuredBreaks(typo?.measuredLines, content) : undefined;
    if (breaks) {
      // Chrome's line starts are known. Keep Figma's own wrapping only when it
      // breaks at the same words (text-wrap: balance and pretty break earlier
      // than a greedy wrap); otherwise keep Chrome's breaks as soft line breaks.
      textNode.resize(Math.max(targetW, fontSize * 0.75), targetH);
      const widths = breaks.map(line => rangeWidth(textNode, line.start, line.visibleEnd));
      const greedySame = breaks.every((line, i) => widths[i]! <= targetW + 0.5 &&
        (line.nextWordEnd === undefined || rangeWidth(textNode, line.start, line.nextWordEnd) > targetW + 0.5));
      if (!greedySame) {
        for (const line of breaks.slice(1)) {
          if (!/\s/.test(content[line.start - 1] ?? '')) continue;
          textNode.deleteCharacters(line.start - 1, line.start);
          textNode.insertCharacters(line.start - 1, '\u2028', 'BEFORE');
        }
        // A wider substitute font must not wrap a Chrome line a second time.
        textNode.resize(Math.max(targetW, ...widths.map(w => w + 1)), targetH);
        measuredBreaksApplied = true;
      }
    } else {
      textNode.resize(Math.max(targetW + 2 * scale + displayFallbackCushion, fontSize * 0.75), targetH);
    }
  }

  // Text fidelity diagnostic: compare expected browser lines vs actual Figma rendered lines
  const expectedLines = typo?.measuredLines?.length ?? typo?.expectedLineCount ??
    (isSingleLine ? 1 : Math.max(1, Math.round(targetH / Math.max(1, effectiveLineHeight))));
  const measuredFigmaH = textNode.height;
  if (Number.isFinite(measuredFigmaH) && measuredFigmaH > 0 && effectiveLineHeight > 0) {
    const actualLines = Math.max(1, Math.round(measuredFigmaH / effectiveLineHeight));
    // Report both directions: 2 lines that became 1, and 1 that became 2.
    if ((actualLines !== expectedLines && !isSingleLine) || measuredBreaksApplied) {
      ctx.textWrappingMismatches.push({
        nodeId: node.id,
        nodeName: node.name,
        expectedLines,
        actualLines,
        fontUsed: `${loadedFont.family} (${loadedFont.style})`,
        ...(measuredBreaksApplied && { measuredBreaksApplied }),
      });
    }
  }

  return textNode;
}

interface MeasuredBreak {
  start: number;
  /** End of the line without its trailing space. */
  visibleEnd: number;
  /** End of the first word on the next line. */
  nextWordEnd?: number;
}

/** Chrome's measured line starts as ranges of the Figma string, or undefined. */
export function measuredBreaks(lines: Array<{ start: number }> | undefined, content: string): MeasuredBreak[] | undefined {
  if (!lines || lines.length < 2 || lines.length > 16 || content.includes('\n') || lines[0]?.start !== 0) return undefined;
  const result: MeasuredBreak[] = [];
  for (const [i, line] of lines.entries()) {
    const end = lines[i + 1]?.start ?? content.length;
    if (end <= line.start || end > content.length) return undefined;
    let visibleEnd = end;
    while (visibleEnd > line.start && /\s/.test(content[visibleEnd - 1]!)) visibleEnd--;
    let nextWordEnd: number | undefined;
    if (i + 1 < lines.length) {
      nextWordEnd = end;
      while (nextWordEnd < content.length && !/\s/.test(content[nextWordEnd]!)) nextWordEnd++;
    }
    result.push({ start: line.start, visibleEnd, ...(nextWordEnd !== undefined && { nextWordEnd }) });
  }
  return result;
}

/** Width Figma gives one range of a text layer on a single line, with its range styles. */
function rangeWidth(text: TextNode, start: number, end: number): number {
  const copy = text.clone();
  try {
    copy.textAutoResize = 'WIDTH_AND_HEIGHT';
    const length = copy.characters.length;
    if (end < length) copy.deleteCharacters(end, length);
    if (start > 0) copy.deleteCharacters(0, start);
    return copy.width;
  } finally {
    copy.remove();
  }
}

/**
 * Resizes a `figma.createNodeFromSvg()` frame into the target box while honoring CSS `object-fit: contain`
 * (or natural aspect ratio on `<img src="*.svg">` logos) so wide logos in `100x50` marquee slots
 * NEVER get stretched tall and skinny!
 */
function fitSvgFrameToNodeBox(
  svgFrame: FrameNode,
  node: DesignNode,
  scale: number,
): FrameNode {
  const targetW = clampDim(node.width * scale);
  const targetH = clampDim(node.height * scale);
  const natW = svgFrame.width > 0 ? svgFrame.width : (node.metadata?.naturalWidth ?? targetW);
  const natH = svgFrame.height > 0 ? svgFrame.height : (node.metadata?.naturalHeight ?? targetH);

  const objectFit = (node.metadata?.objectFit ?? '').toLowerCase().trim();
  const isImgSourced = node.metadata?.sourceTag?.toLowerCase() === 'img';
  const shouldContain =
    objectFit === 'contain' ||
    objectFit === 'scale-down' ||
    (isImgSourced && objectFit !== 'fill' && objectFit !== 'cover');

  const natRatio = natW / Math.max(0.01, natH);
  const boxRatio = targetW / Math.max(0.01, targetH);
  const ratioDiffers = Math.abs(natRatio - boxRatio) / Math.max(natRatio, boxRatio, 0.01) > 0.05;

  if (shouldContain && ratioDiffers && natW > 0 && natH > 0) {
    const fitScale = Math.min(targetW / natW, targetH / natH);
    const fitW = clampDim(natW * fitScale);
    const fitH = clampDim(natH * fitScale);

    const wrapper = figma.createFrame();
    wrapper.name = node.name || 'Vector';
    wrapper.resize(targetW, targetH);
    wrapper.fills = [];
    wrapper.clipsContent = false;
    wrapper.opacity = Math.max(0, Math.min(1, node.opacity));

    svgFrame.name = `${node.name || 'Vector'} Graphic`;
    svgFrame.resize(fitW, fitH);
    wrapper.appendChild(svgFrame);
    svgFrame.x = (targetW - fitW) / 2;
    svgFrame.y = (targetH - fitH) / 2;

    applyEffects(wrapper, node.effects, scale);
    applyBlendMode(wrapper, node.blendMode);
    applyRotation(wrapper, node);
    return wrapper;
  }

  svgFrame.name = node.name || 'Vector';
  svgFrame.opacity = Math.max(0, Math.min(1, node.opacity));
  // `overflow: visible`: a round badge may draw past its box.
  svgFrame.clipsContent = node.clipping || node.metadata?.sourceTag !== 'svg';
  svgFrame.resize(targetW, targetH);
  applyEffects(svgFrame, node.effects, scale);
  applyBlendMode(svgFrame, node.blendMode);
  applyRotation(svgFrame, node);
  return svgFrame;
}

function createImageNode(node: DesignNode, ctx: GenerationContext): SceneNode {
  const scale = ctx.options.scale;

  // Safety net: if an IMAGE node's asset resolved to SVG (e.g. external .svg <img> or legacy v1.0/v1.1 export),
  // render it as crisp Figma vectors with preserved aspect ratio instead of stretching or using a placeholder!
  const svgFallback = node.imageAssetId
    ? ctx.imageStore.getSvgMarkup(node.imageAssetId)
    : undefined;
  if (svgFallback) {
    try {
      const svgFrame = figma.createNodeFromSvg(svgFallback);
      return fitSvgFrameToNodeBox(svgFrame, node, scale);
    } catch {
      // Continue to raster/placeholder handling
    }
  }

  const paints = buildFigmaPaints(node.fills, ctx.imageStore, node.width, node.height);
  const hasImageFill = paints.some((p) => p.type === 'IMAGE');

  if (!hasImageFill && ctx.options.createMissingImagePlaceholders) {
    return createMissingPlaceholder(node, 'Missing or CORS-blocked image', scale);
  }

  const rect = figma.createRectangle();
  rect.name = node.name || 'Image';
  rect.resize(clampDim(node.width * scale), clampDim(node.height * scale));
  rect.opacity = Math.max(0, Math.min(1, node.opacity));
  rect.fills =
    paints.length > 0
      ? paints
      : [{ type: 'SOLID', color: { r: 0.92, g: 0.94, b: 0.96 }, opacity: 1 }];

  applyStrokes(rect, node.strokes, scale);
  applyEffects(rect, node.effects, scale);
  applyBlendMode(rect, node.blendMode);
  applyRotation(rect, node);
  applyCornerRadius(rect, node.cornerRadius, scale);
  return rect;
}

function createVectorNode(node: DesignNode, ctx: GenerationContext): SceneNode {
  const scale = ctx.options.scale;
  const svgMarkup = ctx.imageStore.getSvgMarkup(node.svgAssetId, node.svgMarkup);

  if (svgMarkup) {
    try {
      const svgFrame = figma.createNodeFromSvg(svgMarkup);
      return fitSvgFrameToNodeBox(svgFrame, node, scale);
    } catch (err) {
      ctx.warnings.push(
        `SVG "${node.name}" could not be parsed by Figma (${err instanceof Error ? err.message : 'invalid SVG'}); used vector placeholder.`,
      );
    }
  }

  return createMissingPlaceholder(node, 'Unsupported SVG fallback', scale);
}

function createRectangleNode(node: DesignNode, ctx: GenerationContext): SceneNode {
  const scale = ctx.options.scale;

  // Safety net: if a rectangle/pseudo-element's background IMAGE fill references an inline SVG asset
  // (e.g. CSS `background-image: url("data:image/svg+xml;charset=UTF-8,...")`), render crisp vectors!
  for (const fill of node.fills) {
    if (fill.type === 'IMAGE' && fill.imageAssetId) {
      const svgFallback = ctx.imageStore.getSvgMarkup(fill.imageAssetId);
      if (svgFallback) {
        try {
          const svgFrame = figma.createNodeFromSvg(svgFallback);
          svgFrame.name = node.name || 'Vector';
          svgFrame.opacity = Math.max(0, Math.min(1, node.opacity));
          svgFrame.resize(clampDim(node.width * scale), clampDim(node.height * scale));
          applyEffects(svgFrame, node.effects, scale);
          applyBlendMode(svgFrame, node.blendMode);
          applyRotation(svgFrame, node);
          return svgFrame;
        } catch {
          // Fall through to standard rectangle
        }
      }
    }
  }

  const rect = figma.createRectangle();
  rect.name = node.name || 'Rectangle';
  rect.resize(clampDim(node.width * scale), clampDim(node.height * scale));
  rect.opacity = Math.max(0, Math.min(1, node.opacity));
  rect.fills = buildFigmaPaints(node.fills, ctx.imageStore);
  applyStrokes(rect, node.strokes, scale);
  applyEffects(rect, node.effects, scale);
  applyBlendMode(rect, node.blendMode);
  applyRotation(rect, node);
  applyCornerRadius(rect, node.cornerRadius, scale);
  return rect;
}

function createEllipseNode(node: DesignNode, ctx: GenerationContext): EllipseNode {
  const scale = ctx.options.scale;
  const ellipse = figma.createEllipse();
  ellipse.name = node.name || 'Circle';
  ellipse.resize(clampDim(node.width * scale), clampDim(node.height * scale));
  ellipse.opacity = Math.max(0, Math.min(1, node.opacity));
  ellipse.fills = buildFigmaPaints(node.fills, ctx.imageStore);
  if (node.strokes[0]) {
    const first = node.strokes[0];
    ellipse.strokes = [
      {
        type: 'SOLID',
        color: toFigmaRGB(first.color),
        opacity: Math.max(0, Math.min(1, first.color.a)),
      },
    ];
    ellipse.strokeWeight = Math.max(0.5, first.weight * scale);
    ellipse.strokeAlign = first.align;
  }
  applyEffects(ellipse, node.effects, scale);
  applyBlendMode(ellipse, node.blendMode);
  applyRotation(ellipse, node);
  return ellipse;
}

function createLineNode(node: DesignNode, ctx: GenerationContext): SceneNode {
  const scale = ctx.options.scale;
  if (node.height <= 2) {
    const line = figma.createLine();
    line.name = node.name || 'Divider';
    line.resize(clampDim(node.width * scale), 0);
    line.opacity = Math.max(0, Math.min(1, node.opacity));
    const firstStroke = node.strokes[0];
    if (firstStroke) {
      line.strokes = [
        {
          type: 'SOLID',
          color: toFigmaRGB(firstStroke.color),
          opacity: Math.max(0, Math.min(1, firstStroke.color.a)),
        },
      ];
      line.strokeWeight = Math.max(1, firstStroke.weight * scale);
    } else {
      line.strokes = [{ type: 'SOLID', color: { r: 0.85, g: 0.87, b: 0.9 }, opacity: 1 }];
      line.strokeWeight = Math.max(1, scale);
    }
    return line;
  }

  return createRectangleNode(node, ctx);
}

function positionChildInsideParent(
  childScene: SceneNode,
  childSchema: DesignNode,
  parentAutoLayout: boolean,
  scale: number,
): void {
  let targetX = childSchema.x * scale;
  let targetY = childSchema.y * scale;
  if (childSchema.isMask && 'isMask' in childScene) childScene.isMask = true;
  // CSS turns a box around its center. Figma x/y refer to the
  // transformed local origin, just as in the native clipboard.
  if (childSchema.rotation || childSchema.mirrored) {
    const angle = (childSchema.rotation ?? 0) * Math.PI / 180;
    const c = Math.cos(angle), s = Math.sin(angle), up = childSchema.mirrored ? -1 : 1;
    targetX += ((1 - c) * childSchema.width + s * up * childSchema.height) * scale / 2;
    targetY += ((1 - c * up) * childSchema.height - s * childSchema.width) * scale / 2;
  }

  // When a single-line TEXT node auto-sized via WIDTH_AND_HEIGHT, preserve its horizontal alignment
  // (center or right) relative to its original browser box width!
  if (
    !parentAutoLayout &&
    childSchema.type === 'TEXT' &&
    childScene.type === 'TEXT' &&
    childScene.textAutoResize === 'WIDTH_AND_HEIGHT'
  ) {
    const origW = childSchema.width * scale;
    const actualW = childScene.width;
    const align = childSchema.typography?.textAlignHorizontal;
    // Also when Figma's font runs wider than the browser's: keep the centre or right edge.
    if (align === 'CENTER' && Number.isFinite(actualW)) {
      targetX += (origW - actualW) / 2;
    } else if (align === 'RIGHT' && Number.isFinite(actualW)) {
      targetX += origW - actualW;
    }
  }

  if (parentAutoLayout) {
    if (childSchema.layoutPositioning === 'ABSOLUTE' && 'layoutPositioning' in childScene) {
      childScene.layoutPositioning = 'ABSOLUTE';
      childScene.x = targetX;
      childScene.y = targetY;
    }
  } else {
    childScene.x = targetX;
    childScene.y = targetY;
  }
}

/**
 * Applies a CSS `clip-path` SVG shape as a native Figma vector mask (`isMask = true`) grouped
 * cleanly with the target IMAGE or FRAME node so clipped images & sections match the browser!
 */
function applyClipPathMaskIfPresent(
  targetScene: SceneNode,
  node: DesignNode,
  parent: BaseNode & ChildrenMixin,
  scale: number,
): SceneNode {
  if (!node.clipMaskSvg) return targetScene;
  try {
    const maskSvgFrame = figma.createNodeFromSvg(node.clipMaskSvg);
    maskSvgFrame.resize(clampDim(node.width * scale), clampDim(node.height * scale));
    const maskNode: SceneNode =
      maskSvgFrame.children && maskSvgFrame.children.length === 1
        ? maskSvgFrame.children[0]!
        : maskSvgFrame;

    const offsetX = maskNode !== maskSvgFrame ? maskNode.x : 0;
    const offsetY = maskNode !== maskSvgFrame ? maskNode.y : 0;

    parent.appendChild(maskNode);
    if (maskNode !== maskSvgFrame) {
      maskSvgFrame.remove();
    }

    maskNode.name = `${node.name || 'Clip'} Mask`;
    maskNode.x = targetScene.x + offsetX;
    maskNode.y = targetScene.y + offsetY;
    if ('isMask' in maskNode) {
      maskNode.isMask = true;
    }

    const maskedGroup = figma.group([maskNode, targetScene], parent);
    maskedGroup.name = node.name || 'Masked Layer';
    return maskedGroup;
  } catch {
    return targetScene;
  }
}

/**
 * Recursively generates editable Figma nodes from a Web2Figma DesignNode tree.
 */
export async function generateFigmaNode(
  node: DesignNode,
  parent: BaseNode & ChildrenMixin,
  parentAutoLayout: boolean,
  ctx: GenerationContext,
  isRoot = false,
  parentLayoutMode: 'NONE' | 'HORIZONTAL' | 'VERTICAL' = 'NONE',
): Promise<SceneNode | null> {
  if (ctx.cancelled) return null;

  ctx.processed += 1;
  if (ctx.processed % 25 === 0) {
    ctx.onProgress(`Building Figma layers (${ctx.processed}/${ctx.totalNodes})...`);
    await yieldBatch();
  }

  const scale = ctx.options.scale;

  try {
    if (node.type === 'TEXT') {
      const textNode = await createTextNode(node, ctx, parentAutoLayout ? parentLayoutMode : 'NONE');
      parent.appendChild(textNode);
      positionChildInsideParent(textNode, node, parentAutoLayout, scale);
      ctx.created += 1;
      return textNode;
    }

    if (node.type === 'IMAGE') {
      const imgNode = createImageNode(node, ctx);
      parent.appendChild(imgNode);
      positionChildInsideParent(imgNode, node, parentAutoLayout, scale);
      ctx.created += 1;
      return applyClipPathMaskIfPresent(imgNode, node, parent, scale);
    }

    if (node.type === 'VECTOR') {
      const vecNode = createVectorNode(node, ctx);
      parent.appendChild(vecNode);
      positionChildInsideParent(vecNode, node, parentAutoLayout, scale);
      ctx.created += 1;
      return vecNode;
    }

    if (node.type === 'RECTANGLE') {
      const rectNode = createRectangleNode(node, ctx);
      parent.appendChild(rectNode);
      positionChildInsideParent(rectNode, node, parentAutoLayout, scale);
      ctx.created += 1;
      return rectNode;
    }

    if (node.type === 'ELLIPSE') {
      const ellipseNode = createEllipseNode(node, ctx);
      parent.appendChild(ellipseNode);
      positionChildInsideParent(ellipseNode, node, parentAutoLayout, scale);
      ctx.created += 1;
      return ellipseNode;
    }

    if (node.type === 'LINE') {
      const lineNode = createLineNode(node, ctx);
      parent.appendChild(lineNode);
      positionChildInsideParent(lineNode, node, parentAutoLayout, scale);
      ctx.created += 1;
      return lineNode;
    }

    // FRAME or GROUP
    const frame = figma.createFrame();
    frame.name = node.name || 'Frame';
    frame.resize(clampDim(node.width * scale), clampDim(node.height * scale));
    frame.opacity = Math.max(0, Math.min(1, node.opacity));
    frame.clipsContent = node.clipping;
    frame.fills = buildFigmaPaints(node.fills, ctx.imageStore);
    applyStrokes(frame, node.strokes, scale);
    applyEffects(frame, node.effects, scale);
    applyBlendMode(frame, node.blendMode);
    applyRotation(frame, node);
    applyCornerRadius(frame, node.cornerRadius, scale);

    // Apply Auto Layout when enabled and detected by the converter
    const useAutoLayout =
      !isRoot &&
      ctx.options.applyAutoLayout &&
      (node.layoutMode === 'HORIZONTAL' || node.layoutMode === 'VERTICAL') &&
      node.children.length > 0;

    if (useAutoLayout) {
      frame.layoutMode = node.layoutMode;
      frame.primaryAxisSizingMode = 'FIXED';
      frame.counterAxisSizingMode = 'FIXED';
      frame.paddingTop = Math.max(0, node.padding.top * scale);
      frame.paddingRight = Math.max(0, node.padding.right * scale);
      frame.paddingBottom = Math.max(0, node.padding.bottom * scale);
      frame.paddingLeft = Math.max(0, node.padding.left * scale);
      frame.itemSpacing = Math.max(0, node.itemSpacing * scale);

      if (node.primaryAxisAlignItems) {
        frame.primaryAxisAlignItems = node.primaryAxisAlignItems;
      }
      if (node.counterAxisAlignItems) {
        frame.counterAxisAlignItems = node.counterAxisAlignItems;
      }
      if (node.layoutWrap === 'WRAP' && node.layoutMode === 'HORIZONTAL') {
        frame.layoutWrap = 'WRAP';
        if (node.counterAxisSpacing !== undefined) {
          frame.counterAxisSpacing = Math.max(0, node.counterAxisSpacing * scale);
        }
      }
    }

    // Append frame to parent BEFORE positioning it inside a parent auto-layout
    parent.appendChild(frame);
    if (!isRoot) {
      positionChildInsideParent(frame, node, parentAutoLayout, scale);
    }

    // Preserve useful semantic metadata on the Figma node
    if (node.metadata?.href) {
      frame.setPluginData('web2figma_href', node.metadata.href);
    }
    if (node.metadata?.sourceTag) {
      frame.setPluginData('web2figma_tag', node.metadata.sourceTag);
    }

    ctx.created += 1;

    // Generate children
    const createdChildren: SceneNode[] = [];
    const childLayoutMode: 'NONE' | 'HORIZONTAL' | 'VERTICAL' =
      useAutoLayout && (node.layoutMode === 'HORIZONTAL' || node.layoutMode === 'VERTICAL')
        ? node.layoutMode
        : 'NONE';
    for (const child of node.children) {
      if (ctx.cancelled) break;
      const createdChild = await generateFigmaNode(
        child,
        frame,
        useAutoLayout,
        ctx,
        false,
        childLayoutMode,
      );
      if (createdChild) createdChildren.push(createdChild);
    }

    // If explicitly typed GROUP and has children, group them inside parent
    if (node.type === 'GROUP' && createdChildren.length > 0 && !isRoot) {
      const grp = figma.group(createdChildren, parent);
      grp.name = node.name || 'Group';
      frame.remove();
      return grp;
    }

    return !isRoot ? applyClipPathMaskIfPresent(frame, node, parent, scale) : frame;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    ctx.failed += 1;
    ctx.warnings.push(`Failed to create ${node.type} "${node.name}": ${reason}`);
    ctx.importErrors.push({
      nodeId: node.id,
      nodeName: node.name,
      nodeType: node.type,
      assetId: node.imageAssetId ?? node.svgAssetId,
      reason,
    });
    return null;
  }
}
