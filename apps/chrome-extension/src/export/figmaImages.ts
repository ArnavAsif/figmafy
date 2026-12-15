import { parseDataUri } from '@web2figma/asset-manager';
import { sanitizeSvgMarkup, type DesignNode, type Web2FigmaDocument } from '@web2figma/shared-schema';
import { editableShapes, type SvgShape } from './figmaVectors.js';

interface ImageRef {
  hash: Uint8Array;
  dataBlob?: number;
  animatedImage?: ImageRef;
}

async function rasterize(blob: Blob, width?: number, height?: number): Promise<Uint8Array> {
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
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

async function imageBytes(doc: Web2FigmaDocument, id: string, node: DesignNode) {
  const asset = doc.assets[id];
  const data = asset?.dataUri ? parseDataUri(asset.dataUri) : null;
  const svg = node.type === 'VECTOR' && id === node.id ? node.svgMarkup : asset?.svgMarkup;
  if (svg || data?.mimeType === 'image/svg+xml') {
    const markup = sanitizeSvgMarkup(svg || new TextDecoder().decode(data?.bytes));
    return rasterize(new Blob([markup], { type: 'image/svg+xml' }), node.width, node.height);
  }
  if (!data?.bytes.length || !data.mimeType.startsWith('image/')) return null;
  if (/^image\/(png|jpe?g|gif)$/.test(data.mimeType)) return data.bytes;
  return rasterize(new Blob([data.bytes.slice()], { type: data.mimeType }));
}

// Figma looks up images by SHA-1 in the file archive. A paste carries the same
// bytes in the message's blob table because it cannot access the source file.
export async function collectImages(doc: Web2FigmaDocument, clipboard: boolean) {
  const needed = new Map<string, DesignNode>();
  const vectors = new Map<DesignNode, SvgShape[]>();
  let rasterized = 0;
  function visit(node: DesignNode) {
    if (node.type === 'VECTOR') {
      const asset = node.svgAssetId ? doc.assets[node.svgAssetId] : undefined;
      const shapes = editableShapes(node.svgMarkup || asset?.svgMarkup || '', node);
      if (shapes) vectors.set(node, shapes);
      else needed.set(node.svgMarkup ? node.id : node.svgAssetId || node.id, node);
    }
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
  return { refs, files, blobs, vectors, rasterized, missing: needed.size - refs.size };
}

export type ImageRefs = Awaited<ReturnType<typeof collectImages>>['refs'];
