import { composeClipboardHtml, encodeFigmaData } from '@figit/fig-kiwi';
import { strToU8, zipSync } from 'fflate';
import type { Web2FigmaDocument } from '@web2figma/shared-schema';
import { collectImages } from './figmaImages.js';
import { figmaLayers, pageColor, pageId } from './figmaLayers.js';
import { emptyTextReport } from './textGlyphs.js';

async function encode(doc: Web2FigmaDocument, pasteID?: number) {
  const images = await collectImages(doc, pasteID !== undefined);
  const text = emptyTextReport();
  const message = {
    type: 'NODE_CHANGES', sessionID: 0, ackID: 0,
    nodeChanges: figmaLayers(doc.root, images.refs, images.blobs, images.vectors, doc.fontOutlines, text), blobs: images.blobs,
    ...(pasteID !== undefined && {
      pasteID, pasteFileKey: 'figmafy', pastePageId: pageId, pasteEditorType: 'DESIGN', isCut: false,
    }),
  };
  return { ...encodeFigmaData(message), files: images.files, missing: images.missing, rasterized: images.rasterized, text };
}

export async function figmaClipboard(doc: Web2FigmaDocument) {
  const pasteID = crypto.getRandomValues(new Uint32Array(1))[0]! & 0x7fffffff;
  const { base64, missing, rasterized, text } = await encode(doc, pasteID);
  const html = composeClipboardHtml(base64, { dataType: 'scene', fileKey: 'figmafy', pasteID });
  return { html, missing, rasterized, text };
}

export async function figmaFile(doc: Web2FigmaDocument, thumbnail: { png: Uint8Array; width: number; height: number }) {
  const { figBytes, files, missing, rasterized } = await encode(doc);
  const { x, y, width, height } = doc.root;
  const metadata = {
    client_meta: {
      background_color: pageColor,
      thumbnail_size: { width: thumbnail.width, height: thumbnail.height },
      render_coordinates: { x, y, width, height },
    },
    file_name: doc.metadata.title || doc.metadata.domain || 'Figmafy',
    developer_related_links: [],
    exported_at: new Date().toISOString(),
  };
  // The Kiwi payload and encoded images are already compressed.
  const bytes = zipSync({
    'canvas.fig': figBytes,
    'meta.json': strToU8(JSON.stringify(metadata)),
    'thumbnail.png': thumbnail.png,
    ...files,
  }, { level: 0 });
  return { bytes, missing, rasterized };
}
