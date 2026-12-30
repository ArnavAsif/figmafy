import type { AssetRegistry } from '@web2figma/asset-manager';
import { gradientSize, isTiledGradient, splitTopLevelCommas } from '@web2figma/converter';
import type { RawElementNode } from '@web2figma/shared-schema';

/**
 * Dots, grids and hatching are drawn in CSS with small repeating gradients.
 * Figma stretches a gradient over the whole layer, so each pattern is drawn
 * once by the browser and used as a tiled image instead.
 */
const MAX_PIXELS = 12_000_000;
const MAX_SIDE = 4096;

async function draw(layer: string, color: string, width: number, height: number, position: string): Promise<{ url: string; width: number; height: number } | undefined> {
  const small = Math.max(width, height) <= 256;
  const scale = Math.min(small ? 4 : 2, MAX_SIDE / Math.max(width, height), Math.sqrt(MAX_PIXELS / (width * height)));
  const pixels = { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
  const box = document.createElement('div');
  box.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml');
  Object.assign(box.style, { width: `${width}px`, height: `${height}px`, color, backgroundImage: layer,
    backgroundSize: `${width}px ${height}px`, backgroundPosition: position });
  if (!box.style.backgroundImage) return undefined;
  const html = new XMLSerializer().serializeToString(box);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${pixels.width}" height="${pixels.height}" ` +
    `viewBox="0 0 ${width} ${height}" preserveAspectRatio="none"><foreignObject width="${width}" height="${height}">${html}</foreignObject></svg>`;
  const image = new Image();
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  await image.decode();
  const canvas = document.createElement('canvas');
  Object.assign(canvas, pixels);
  const ctx = canvas.getContext('2d');
  if (!ctx) return undefined;
  ctx.drawImage(image, 0, 0, pixels.width, pixels.height);
  return { url: canvas.toDataURL('image/png'), ...pixels };
}

const of = (list: string[], index: number) => list[index % list.length] ?? '';

/** Where a pattern starts inside its box, wrapped into one tile. */
function phase(position: string, size: { width: number; height: number }, box: { width: number; height: number }): string {
  const [x = '0%', y = '0%'] = position.trim().split(/\s+/);
  const offset = (token: string, free: number, tile: number) => {
    const at = token.endsWith('%') ? (parseFloat(token) / 100) * free : parseFloat(token);
    return Number.isFinite(at) ? ((at % tile) + tile) % tile : 0;
  };
  return `${offset(x, box.width - size.width, size.width).toFixed(2)}px ${offset(y, box.height - size.height, size.height).toFixed(2)}px`;
}

export async function bakePatterns(root: RawElementNode, registry: AssetRegistry, signal: AbortSignal): Promise<number> {
  const cache = new Map<string, ReturnType<typeof draw>>();
  const nodes: RawElementNode[] = [];
  const visit = (node: RawElementNode) => {
    if (node.visual.backgroundImage.includes('gradient(') && node.visual.backgroundClip !== 'text') nodes.push(node);
    node.children.forEach(visit);
  };
  visit(root);
  let baked = 0;
  for (const node of nodes) {
    if (signal.aborted || cache.size > 200) break;
    const { visual, geometry } = node;
    const layers = splitTopLevelCommas(visual.backgroundImage);
    const sizes = splitTopLevelCommas(visual.backgroundSize || 'auto');
    const repeats = splitTopLevelCommas(visual.backgroundRepeat || 'repeat');
    const positions = splitTopLevelCommas(visual.backgroundPosition || '0% 0%');
    const box = {
      width: geometry.width - visual.borderLeft.width - visual.borderRight.width,
      height: geometry.height - visual.borderTop.width - visual.borderBottom.width,
    };
    if (!layers.some((layer, i) => isTiledGradient(layer, of(sizes, i), of(repeats, i), box.width, box.height))) continue;
    const ids = node.backgroundAssetIds ?? (node.backgroundAssetId ? [node.backgroundAssetId] : []);
    const next = { layers: [] as string[], sizes: [] as string[], repeats: [] as string[], positions: [] as string[], ids: [] as string[] };
    let urls = 0;
    for (const [i, layer] of layers.entries()) {
      const at = { size: of(sizes, i), repeat: of(repeats, i), position: of(positions, i) };
      let shown = layer;
      if (/url\(/.test(layer)) next.ids.push(ids[urls++] ?? '');
      else if (isTiledGradient(layer, at.size, at.repeat, box.width, box.height)) {
        const size = gradientSize(at.size, box.width, box.height)!;
        // Along an axis that does not repeat, the layer keeps its own position.
        const start = /^repeat(\s+repeat)?$/.test(at.repeat.trim()) ? phase(at.position, size, box) : '0px 0px';
        const key = [layer, node.typography.color, size.width, size.height, start].join('|');
        let tile = cache.get(key);
        if (!tile) cache.set(key, tile = draw(layer, node.typography.color, size.width, size.height, start).catch(() => undefined));
        const png = await tile;
        if (png) {
          next.ids.push(registry.registerImageUrl(png.url, 'background', { width: png.width, height: png.height }).id);
          shown = `url("figmafy-pattern-${baked++}")`;
          at.size = `${size.width}px ${size.height}px`;
        }
      }
      next.layers.push(shown);
      next.sizes.push(at.size);
      next.repeats.push(at.repeat);
      next.positions.push(at.position);
    }
    Object.assign(visual, {
      backgroundImage: next.layers.join(', '), backgroundSize: next.sizes.join(', '),
      backgroundRepeat: next.repeats.join(', '), backgroundPosition: next.positions.join(', '),
    });
    if (next.ids.length) {
      node.backgroundAssetId = next.ids[0];
      node.backgroundAssetIds = next.ids.length > 1 ? next.ids : undefined;
    }
  }
  return baked;
}
