import { parseDataUri } from '@web2figma/asset-manager';
import type {
  DesignNode,
  PixelComparisonSummary,
  RGBA,
  Web2FigmaDocument,
} from '@web2figma/shared-schema';

function rgbaToCss(color: RGBA, opacity = 1): string {
  const r = Math.round(color.r * 255);
  const g = Math.round(color.g * 255);
  const b = Math.round(color.b * 255);
  const a = Math.max(0, Math.min(1, color.a * opacity));
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

function renderNodeToCanvas(
  ctx: CanvasRenderingContext2D,
  node: DesignNode,
  offsetX: number,
  offsetY: number,
  scale: number,
  maxH: number,
): void {
  const absX = offsetX + node.x;
  const absY = offsetY + node.y;
  const sx = absX * scale;
  const sy = absY * scale;
  const sw = Math.max(1, node.width * scale);
  const sh = Math.max(1, node.height * scale);

  // Skip below viewport preview region
  if (sy > maxH || sy + sh < 0) return;

  ctx.save();
  ctx.globalAlpha = Math.max(0, Math.min(1, node.opacity));

  // Paint solid / gradient fills
  for (const fill of node.type === 'TEXT' ? [] : node.fills) {
    if (fill.visible === false) continue;
    if (fill.type === 'SOLID') {
      ctx.fillStyle = rgbaToCss(fill.color, fill.opacity ?? 1);
      if (node.type === 'ELLIPSE') {
        ctx.beginPath();
        ctx.ellipse(sx + sw / 2, sy + sh / 2, sw / 2, sh / 2, 0, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.fillRect(sx, sy, sw, sh);
      }
    } else if (fill.type === 'GRADIENT_LINEAR' && fill.gradientStops.length >= 2) {
      const grad = ctx.createLinearGradient(sx, sy, sx + sw, sy + sh);
      for (const stop of fill.gradientStops) {
        grad.addColorStop(Math.max(0, Math.min(1, stop.position)), rgbaToCss(stop.color));
      }
      ctx.fillStyle = grad;
      ctx.fillRect(sx, sy, sw, sh);
    }
  }

  // Paint text preview for realistic luminance comparison
  if (node.type === 'TEXT' && node.text && node.typography) {
    const fontSize = Math.max(3, node.typography.fontSize * scale);
    ctx.fillStyle = rgbaToCss(node.typography.color);
    ctx.font = `${node.typography.fontWeight} ${fontSize}px sans-serif`;
    ctx.textBaseline = 'top';
    ctx.fillText(node.text.slice(0, 120), sx, sy, sw);
  }

  // Paint border stroke
  const stroke = node.strokes[0];
  if (stroke) {
    ctx.strokeStyle = rgbaToCss(stroke.color);
    ctx.lineWidth = Math.max(0.5, stroke.weight * scale);
    ctx.strokeRect(sx, sy, sw, sh);
  }

  if (node.clipping) {
    ctx.beginPath();
    ctx.rect(sx, sy, sw, sh);
    ctx.clip();
  }

  for (const child of node.children) {
    renderNodeToCanvas(ctx, child, absX, absY, scale, maxH);
  }

  ctx.restore();
}

// Render only the selected tree. A tab screenshot can include unrelated content
// outside a section or multi-section capture.
export function figmaThumbnail(root: DesignNode) {
  const canvas = document.createElement('canvas');
  const scale = Math.min(1, 640 / Math.max(1, root.width, root.height));
  canvas.width = Math.max(1, Math.ceil(root.width * scale));
  canvas.height = Math.max(1, Math.ceil(root.height * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not create a preview.');
  renderNodeToCanvas(ctx, root, -root.x, -root.y, scale, canvas.height);
  const png = parseDataUri(canvas.toDataURL('image/png'))?.bytes;
  if (!png) throw new Error('Could not encode the preview.');
  return { png, width: canvas.width, height: canvas.height };
}

/**
 * Compares the real browser viewport screenshot (`thumbnailDataUrl`) against a lightweight
 * Canvas rendering of the reconstructed Web2Figma viewport to produce an honest visual similarity metric.
 */
export async function computeVisualPixelComparison(
  doc: Web2FigmaDocument,
): Promise<PixelComparisonSummary> {
  const thumb = doc.metadata.thumbnailDataUrl;
  if (!thumb || typeof document === 'undefined' || typeof Image === 'undefined') {
    return {
      compared: false,
      note: 'Viewport screenshot preview unavailable for pixel comparison.',
    };
  }

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Failed to decode browser screenshot thumbnail.'));
      el.src = thumb;
    });

    const compareW = 240;
    const aspect = img.naturalHeight / Math.max(1, img.naturalWidth);
    const compareH = Math.max(80, Math.min(360, Math.round(compareW * aspect)));

    // Canvas A: Real browser screenshot
    const realCanvas = document.createElement('canvas');
    realCanvas.width = compareW;
    realCanvas.height = compareH;
    const realCtx = realCanvas.getContext('2d');

    // Canvas B: Reconstructed Web2Figma design preview
    const reconCanvas = document.createElement('canvas');
    reconCanvas.width = compareW;
    reconCanvas.height = compareH;
    const reconCtx = reconCanvas.getContext('2d');

    if (!realCtx || !reconCtx) {
      return { compared: false, note: '2D canvas context unavailable.' };
    }

    realCtx.drawImage(img, 0, 0, compareW, compareH);
    reconCtx.fillStyle = '#ffffff';
    reconCtx.fillRect(0, 0, compareW, compareH);

    const scale = compareW / Math.max(1, doc.metadata.viewport.width || doc.metadata.pageWidth);
    renderNodeToCanvas(reconCtx, doc.root, 0, 0, scale, compareH);

    const realData = realCtx.getImageData(0, 0, compareW, compareH).data;
    const reconData = reconCtx.getImageData(0, 0, compareW, compareH).data;

    let totalPixels = 0;
    let mismatchedPixels = 0;
    let totalDiffSum = 0;

    for (let i = 0; i < realData.length; i += 4) {
      const dr = Math.abs((realData[i] ?? 0) - (reconData[i] ?? 0));
      const dg = Math.abs((realData[i + 1] ?? 0) - (reconData[i + 1] ?? 0));
      const db = Math.abs((realData[i + 2] ?? 0) - (reconData[i + 2] ?? 0));
      const avgChannelDiff = (dr + dg + db) / 3;
      totalDiffSum += avgChannelDiff;
      if (avgChannelDiff > 36) {
        mismatchedPixels += 1;
      }
      totalPixels += 1;
    }

    const meanDiffNorm = totalDiffSum / Math.max(1, totalPixels) / 255;
    const similarityPercent = Math.max(0, Math.min(99, Math.round((1 - meanDiffNorm) * 100)));
    const mismatchedPixelPercent = Number(
      ((mismatchedPixels / Math.max(1, totalPixels)) * 100).toFixed(1),
    );

    return {
      compared: true,
      similarityPercent,
      mismatchedPixelPercent,
      comparedWidth: compareW,
      comparedHeight: compareH,
      note: 'Approximate viewport color/layout comparison against captured browser screenshot (raster images & custom fonts may shift pixel delta).',
    };
  } catch (err) {
    return {
      compared: false,
      note: err instanceof Error ? err.message : 'Visual comparison skipped.',
    };
  }
}
