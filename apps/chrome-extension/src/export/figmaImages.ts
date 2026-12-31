import { parseDataUri } from '@web2figma/asset-manager';
import { sanitizeSvgMarkup, type DesignNode, type Web2FigmaDocument } from '@web2figma/shared-schema';
import { editableShapes, type SvgShape } from './figmaVectors.js';
import { isSymbolOnly } from './textGlyphs.js';

interface ImageRef {
  hash: Uint8Array;
  dataBlob?: number;
  animatedImage?: ImageRef;
}

const DECODE_MS = 8000;

/** Chrome never settles `decode()` for some broken files, such as the cut-off 1x1 GIF lazy loaders use. */
async function decoded(image: HTMLImageElement): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([image.decode(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('The image could not be decoded.')), DECODE_MS);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

/** A one-pixel GIF is a placeholder: nothing to draw or animate. */
const isBlankGif = (bytes: Uint8Array) =>
  bytes[0] === 71 && bytes[1] === 73 && bytes[2] === 70 && bytes[6] === 1 && bytes[7] === 0 && bytes[8] === 1 && bytes[9] === 0;
const BLANK_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=';

async function rasterize(blob: Blob, width?: number, height?: number): Promise<Uint8Array> {
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await decoded(image);
    const w = width || image.naturalWidth;
    const h = height || image.naturalHeight;
    const scale = Math.min(width ? 2 : 1, 4096 / Math.max(w, h, 1));
    const canvas = new OffscreenCanvas(Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale)));
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Image conversion unavailable.');
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    const png = await canvas.convertToBlob({ type: 'image/png' });
    return new Uint8Array(await png.arrayBuffer());
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Image key of a symbol-only text layer. */
export const symbolId = (node: DesignNode) => node.id + '-symbol';

/** Draws an emoji or arrow label the way the browser does, with the system's symbol fonts. */
async function drawSymbol(node: DesignNode): Promise<Uint8Array> {
  const t = node.typography!;
  const scale = Math.min(4, 4096 / Math.max(node.width, node.height, 1));
  const canvas = new OffscreenCanvas(Math.max(1, Math.ceil(node.width * scale)), Math.max(1, Math.ceil(node.height * scale)));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Image conversion unavailable.');
  ctx.scale(scale, scale);
  ctx.font = `${t.fontStyle === 'ITALIC' ? 'italic ' : ''}${t.fontWeight} ${t.fontSize}px ${JSON.stringify(t.fontFamily)}, sans-serif`;
  const fill = node.fills.find(f => f.type === 'SOLID' && f.visible !== false);
  const { r, g, b, a } = fill?.type === 'SOLID' ? fill.color : t.color;
  ctx.fillStyle = `rgba(${[r, g, b].map(c => Math.round(c * 255)).join()},${a})`;
  const center = t.textAlignHorizontal === 'CENTER', right = t.textAlignHorizontal === 'RIGHT';
  ctx.textAlign = center ? 'center' : right ? 'right' : 'left';
  const text = node.text!.trim();
  const { fontBoundingBoxAscent: up, fontBoundingBoxDescent: down } = ctx.measureText(text);
  const at = [text, center ? node.width / 2 : right ? node.width : 0, (node.height - up - down) / 2 + up] as const;
  ctx.fillText(...at);
  const [outline] = node.strokes;
  if (outline) {
    ctx.strokeStyle = `rgba(${[outline.color.r, outline.color.g, outline.color.b].map(c => Math.round(c * 255)).join()},${outline.color.a})`;
    ctx.lineWidth = outline.weight;
    ctx.strokeText(...at);
  }
  const png = await canvas.convertToBlob({ type: 'image/png' });
  return new Uint8Array(await png.arrayBuffer());
}

async function imageBytes(doc: Web2FigmaDocument, id: string, node: DesignNode) {
  const asset = doc.assets[id];
  const data = asset?.dataUri ? parseDataUri(asset.dataUri) : null;
  const svg = node.type === 'VECTOR' && id === node.id ? node.svgMarkup : asset?.svgMarkup;
  if (svg || data?.mimeType === 'image/svg+xml') {
    const markup = sanitizeSvgMarkup(svg || new TextDecoder().decode(data?.bytes));
    return rasterize(new Blob([markup], { type: 'image/svg+xml' }), node.width, node.height);
  }
  if (!data?.bytes.length || !data.mimeType.startsWith('image/')) return null;
  if (isBlankGif(data.bytes)) return parseDataUri(BLANK_PNG)?.bytes ?? null;
  if (/^image\/(png|jpe?g|gif)$/.test(data.mimeType)) return data.bytes;
  return rasterize(new Blob([data.bytes.slice()], { type: data.mimeType }));
}

// Figma looks up images by SHA-1 in the file archive. A paste carries the same
// bytes in the message's blob table because it cannot access the source file.
export async function collectImages(doc: Web2FigmaDocument, clipboard: boolean) {
  const needed = new Map<string, DesignNode>();
  const vectors = new Map<DesignNode, SvgShape[]>();
  const symbols: DesignNode[] = [];
  let rasterized = 0;
  function visit(node: DesignNode) {
    if (node.type === 'VECTOR') {
      const asset = node.svgAssetId ? doc.assets[node.svgAssetId] : undefined;
      const shapes = editableShapes(node.svgMarkup || asset?.svgMarkup || '', node);
      if (shapes) vectors.set(node, shapes);
      else needed.set(node.svgMarkup ? node.id : node.svgAssetId || node.id, node);
    }
    if (isSymbolOnly(node, doc.fontOutlines)) symbols.push(node);
    for (const fill of node.fills) {
      if (fill.type === 'IMAGE') needed.set(fill.imageAssetId, node);
    }
    for (const child of node.children) visit(child);
  }
  visit(doc.root);

  const refs = new Map<string, ImageRef>();
  const unique = new Map<string, ImageRef>();
  const files: Record<string, Uint8Array> = {};
  const blobs: { bytes: Uint8Array }[] = [];
  async function storeImage(bytes: Uint8Array) {
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-1', bytes.slice()));
    const name = Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('');
    let ref = unique.get(name);
    if (!ref) {
      ref = { hash };
      if (clipboard) ref.dataBlob = blobs.push({ bytes }) - 1;
      else files[`images/${name}`] = bytes;
      unique.set(name, ref);
    }
    return ref;
  }
  // Decode in sequence so a large page doesn't create hundreds of canvases at once.
  for (const [id, node] of needed) {
    const bytes = await imageBytes(doc, id, node).catch(() => null);
    if (!bytes) continue;
    if (node.type === 'VECTOR') rasterized++;
    const ref = await storeImage(bytes);
    if (bytes[0] === 71 && bytes[1] === 73 && bytes[2] === 70) {
      // Figma uses a still image on the canvas and the original GIF in Present.
      const png = await rasterize(new Blob([bytes.slice()], { type: 'image/gif' })).catch(() => null);
      const poster = png ? await storeImage(png) : ref;
      refs.set(id, { ...poster, animatedImage: ref });
    } else {
      refs.set(id, ref);
    }
  }
  const missing = needed.size - refs.size;
  for (const node of symbols) {
    // Without a canvas the layer stays text.
    const bytes = await drawSymbol(node).catch(() => null);
    if (bytes) refs.set(symbolId(node), await storeImage(bytes));
  }
  return { refs, files, blobs, vectors, rasterized, missing };
}

export type ImageRefs = Awaited<ReturnType<typeof collectImages>>['refs'];
