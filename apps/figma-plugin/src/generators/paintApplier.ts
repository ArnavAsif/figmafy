import type {
  CornerRadius,
  DesignNode,
  Effect as SchemaEffect,
  FigmaBlendMode,
  Paint as SchemaPaint,
  RGBA as SchemaRGBA,
  Stroke as SchemaStroke,
} from '@web2figma/shared-schema';
import type { FigmaImageStore } from '../assets/imageStore.js';

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

export function toFigmaRGB(color: SchemaRGBA): RGB {
  return {
    r: clamp01(color.r),
    g: clamp01(color.g),
    b: clamp01(color.b),
  };
}

export function toFigmaRGBA(color: SchemaRGBA): RGBA {
  return {
    r: clamp01(color.r),
    g: clamp01(color.g),
    b: clamp01(color.b),
    a: clamp01(color.a),
  };
}

function parseObjectPositionFraction(raw: string | undefined): { fx: number; fy: number } {
  if (!raw) return { fx: 0.5, fy: 0.5 };
  const parts = raw.trim().toLowerCase().split(/\s+/);
  const parseAxis = (token: string | undefined, isX: boolean): number => {
    if (!token) return 0.5;
    if (token === 'left' || token === 'top') return 0;
    if (token === 'right' || token === 'bottom') return 1;
    if (token === 'center') return 0.5;
    if (token.endsWith('%')) {
      const pct = parseFloat(token);
      return Number.isFinite(pct) ? clamp01(pct / 100) : 0.5;
    }
    return isX ? 0.5 : 0.5;
  };
  return {
    fx: parseAxis(parts[0], true),
    fy: parseAxis(parts[1] ?? parts[0], false),
  };
}

/**
 * Computes a Figma 2x3 `imageTransform` matrix for `scaleMode: 'CROP'` when CSS `object-fit: cover`
 * has a non-centered `object-position` (e.g. `50% 0%` top-aligned portrait) and known natural dimensions.
 */
function computeCoverCropTransform(
  boxW: number,
  boxH: number,
  natW: number,
  natH: number,
  objectPosition: string,
): Transform | null {
  if (boxW <= 0 || boxH <= 0 || natW <= 0 || natH <= 0) return null;
  const { fx, fy } = parseObjectPositionFraction(objectPosition);
  if (Math.abs(fx - 0.5) < 0.02 && Math.abs(fy - 0.5) < 0.02) {
    return null; // Default centered FILL handles 50% 50% natively
  }

  const boxRatio = boxW / boxH;
  const natRatio = natW / natH;

  if (natRatio > boxRatio) {
    // Image is wider than box -> crop horizontally
    const visibleFracW = boxRatio / natRatio;
    const tx = (1 - visibleFracW) * fx;
    return [
      [visibleFracW, 0, tx],
      [0, 1, 0],
    ];
  } else if (natRatio < boxRatio) {
    // Image is taller than box -> crop vertically
    const visibleFracH = natRatio / boxRatio;
    const ty = (1 - visibleFracH) * fy;
    return [
      [1, 0, 0],
      [0, visibleFracH, ty],
    ];
  }
  return null;
}

export function buildFigmaPaints(
  schemaPaints: SchemaPaint[],
  imageStore?: FigmaImageStore,
  nodeWidth?: number,
  nodeHeight?: number,
): Paint[] {
  const paints: Paint[] = [];

  for (const p of schemaPaints) {
    if (p.visible === false) continue;

    if (p.type === 'SOLID') {
      const alpha = clamp01((p.opacity ?? 1) * p.color.a);
      if (alpha <= 0.001) continue;
      paints.push({
        type: 'SOLID',
        color: toFigmaRGB(p.color),
        opacity: alpha,
        visible: true,
      });
    } else if (
      p.type === 'GRADIENT_LINEAR' ||
      p.type === 'GRADIENT_RADIAL' ||
      p.type === 'GRADIENT_ANGULAR'
    ) {
      if (p.gradientStops.length < 2) continue;
      const stops: ColorStop[] = p.gradientStops.map((s) => ({
        position: clamp01(s.position),
        color: toFigmaRGBA(s.color),
      }));
      const m = p.gradientTransform;
      const transform: Transform = [
        [m[0][0], m[0][1], m[0][2]],
        [m[1][0], m[1][1], m[1][2]],
      ];
      paints.push({
        type: p.type,
        gradientStops: stops,
        gradientTransform: transform,
        opacity: clamp01(p.opacity ?? 1),
        visible: true,
      });
    } else if (p.type === 'IMAGE') {
      const hash = imageStore?.getOrCreateImageHash(p.imageAssetId);
      if (!hash) continue;

      if (
        p.scaleMode === 'FILL' &&
        p.objectPosition &&
        nodeWidth &&
        nodeHeight &&
        p.naturalWidth &&
        p.naturalHeight
      ) {
        const cropTransform = computeCoverCropTransform(
          nodeWidth,
          nodeHeight,
          p.naturalWidth,
          p.naturalHeight,
          p.objectPosition,
        );
        if (cropTransform) {
          paints.push({
            type: 'IMAGE',
            imageHash: hash,
            scaleMode: 'CROP',
            imageTransform: cropTransform,
            opacity: clamp01(p.opacity ?? 1),
            visible: true,
          });
          continue;
        }
      }

      paints.push({
        type: 'IMAGE',
        imageHash: hash,
        scaleMode: p.scaleMode === 'CROP' ? 'FILL' : p.scaleMode,
        ...(p.scaleMode === 'TILE' && p.scalingFactor ? { scalingFactor: p.scalingFactor } : {}),
        opacity: clamp01(p.opacity ?? 1),
        visible: true,
      });
    }
  }

  return paints;
}

export function applyStrokes(
  node: GeometryMixin & Partial<IndividualStrokesMixin>,
  strokes: SchemaStroke[],
  scale: number,
): void {
  const first = strokes[0];
  if (!first) return;

  const alpha = clamp01(first.color.a);
  if (alpha <= 0.001 && !first.paint) return;

  const gradients = strokes.flatMap((stroke) => stroke.paint && stroke.paint.type !== 'IMAGE' ? [stroke.paint] : []);
  node.strokes = gradients.length ? buildFigmaPaints(gradients) : [
    {
      type: 'SOLID',
      color: toFigmaRGB(first.color),
      opacity: alpha,
      visible: true,
    },
  ];
  node.strokeAlign = first.align;

  if (
    first.topWeight !== undefined ||
    first.rightWeight !== undefined ||
    first.bottomWeight !== undefined ||
    first.leftWeight !== undefined
  ) {
    node.strokeTopWeight = Math.max(0, (first.topWeight ?? 0) * scale);
    node.strokeRightWeight = Math.max(0, (first.rightWeight ?? 0) * scale);
    node.strokeBottomWeight = Math.max(0, (first.bottomWeight ?? 0) * scale);
    node.strokeLeftWeight = Math.max(0, (first.leftWeight ?? 0) * scale);
  } else {
    node.strokeWeight = Math.max(0.5, first.weight * scale);
  }

  if (first.dashPattern && first.dashPattern.length > 0) {
    node.dashPattern = first.dashPattern.map((d) => Math.max(1, d * scale));
  }
}

export function applyEffects(
  node: BlendMixin,
  schemaEffects: SchemaEffect[],
  scale: number,
): void {
  const effects: Effect[] = [];

  for (const ef of schemaEffects) {
    if (!ef.visible) continue;
    if (ef.type === 'DROP_SHADOW' || ef.type === 'INNER_SHADOW') {
      const color = ef.color ? toFigmaRGBA(ef.color) : { r: 0, g: 0, b: 0, a: 0.25 };
      effects.push({
        type: ef.type,
        visible: true,
        color,
        offset: {
          x: (ef.offset?.x ?? 0) * scale,
          y: (ef.offset?.y ?? 0) * scale,
        },
        radius: Math.max(0, ef.radius * scale),
        spread: (ef.spread ?? 0) * scale,
        blendMode: 'NORMAL',
      });
    } else if (ef.type === 'LAYER_BLUR' || ef.type === 'BACKGROUND_BLUR') {
      effects.push({
        type: ef.type,
        blurType: 'NORMAL',
        visible: true,
        radius: Math.max(0, ef.radius * scale),
      });
    }
  }

  if (effects.length > 0) {
    node.effects = effects;
  }
}

export function applyBlendMode(node: BlendMixin, blendMode: FigmaBlendMode | undefined): void {
  if (!blendMode || blendMode === 'PASS_THROUGH') return;
  node.blendMode = blendMode as BlendMode;
}

export function applyRotation(
  node: LayoutMixin,
  { rotation: cssClockwiseDeg, mirrored }: Pick<DesignNode, 'rotation' | 'mirrored'>,
): void {
  if (mirrored) {
    const angle = (cssClockwiseDeg ?? 0) * Math.PI / 180;
    const c = Math.cos(angle), s = Math.sin(angle);
    // The position follows once the layer is in its parent.
    node.relativeTransform = [[c, s, 0], [s, -c, 0]];
    return;
  }
  if (!cssClockwiseDeg || Math.abs(cssClockwiseDeg) < 0.05) return;
  // Figma rotation is counter-clockwise in degrees; CSS rotate() is clockwise
  node.rotation = -cssClockwiseDeg;
}

export function applyCornerRadius(
  node: RectangleCornerMixin,
  radius: CornerRadius,
  scale: number,
): void {
  const tl = Math.max(0, radius.topLeft * scale);
  const tr = Math.max(0, radius.topRight * scale);
  const br = Math.max(0, radius.bottomRight * scale);
  const bl = Math.max(0, radius.bottomLeft * scale);

  if (tl === 0 && tr === 0 && br === 0 && bl === 0) return;

  node.topLeftRadius = tl;
  node.topRightRadius = tr;
  node.bottomRightRadius = br;
  node.bottomLeftRadius = bl;
}
