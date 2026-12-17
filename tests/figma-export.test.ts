import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { decodeVectorNetworkBlob } from '@open-pencil/fig/node-change';
import { editableShapes } from '../apps/chrome-extension/src/export/figmaVectors.js';
import { materializeFigArchive, parseFigBuffer, readFigArchiveMeta } from '@open-pencil/fig';
import { parseFigmaClipboard } from '@open-pencil/fig/clipboard';
import { decodeFigmaData, parseClipboardHtml } from '@figit/fig-kiwi';
import { figmaClipboard, figmaFile } from '../apps/chrome-extension/src/export/figma.js';
import { makeMinimalValidDoc } from './fixtures/design.js';

const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const thumbnail = { png: new Uint8Array(Buffer.from(pixel, 'base64')), width: 1, height: 1 };

function capture() {
  const doc = makeMinimalValidDoc();
  const root = doc.root;
  const text = {
    fontFamily: 'Inter', fontWeight: 400, fontSize: 20, fontStyle: 'NORMAL',
    textAlignHorizontal: 'LEFT', textDecoration: 'NONE', textTransform: 'ORIGINAL',
    color: { r: 0, g: 0, b: 0, a: 1 }, letterSpacingPx: 0, fontFallbacks: [],
  } as const;
  doc.assets.a = { id: 'a', kind: 'image', status: 'embedded', mimeType: 'image/png', dataUri: 'data:image/png;base64,' + pixel };
  root.layoutMode = 'VERTICAL';
  root.itemSpacing = 16;
  root.children = [
    {
      ...root, layoutMode: 'NONE', id: 'title', name: 'Heading', type: 'TEXT', width: 200, height: 32,
      text: 'Hi 🌍', typography: { ...text, fontFallbacks: [] }, fills: [],
      textRuns: [{ start: 0, end: 2, typography: { ...text, fontFallbacks: [], fontWeight: 700 } }],
    },
    ...['one', 'two'].map((id) => ({
      ...root, layoutMode: 'NONE' as const, id, name: id, type: 'IMAGE' as const, width: 64, height: 64,
      fills: [{ type: 'IMAGE' as const, imageAssetId: 'a', scaleMode: 'FIT' as const }],
    })),
  ];
  return doc;
}

describe('plugin-free Figma exports', () => {
  it('uses measured soft breaks and line widths without inserting hard returns into editable text', async () => {
    const doc = capture();
    const title = doc.root.children[0]!;
    title.text = 'Hello world';
    title.height = 48;
    title.typography!.measuredLines = [{ start: 0, width: 50 }, { start: 6, width: 55 }];
    title.typography!.expectedLineCount = 2;
    const copy = await figmaClipboard(doc);
    const clipboard = decodeFigmaData(parseClipboardHtml(copy.html).fig).message;
    const file = await figmaFile(doc, thumbnail);
    for (const nodes of [clipboard.nodeChanges!, parseFigBuffer(file.bytes.buffer).nodeChanges]) {
      expect(nodes.find(n => n.type === 'TEXT')).toMatchObject({
        textData: { characters: 'Hello world' },
        derivedTextData: { baselines: [
          { firstCharacter: 0, endCharacter: 6, width: 50 },
          { firstCharacter: 6, endCharacter: 11, width: 55 },
        ] },
      });
    }
  });

  it('keeps SVG curves, strokes and holes editable alongside bitmap images in both outputs', async () => {
    const dom = new JSDOM();
    vi.stubGlobal('DOMParser', dom.window.DOMParser);
    try {
      const doc = capture();
      const icon = {
        ...doc.root, children: [], type: 'VECTOR' as const, layoutMode: 'NONE' as const,
        name: 'Logo', id: 'logo', width: 48, height: 48, fills: [],
        svgMarkup: `<svg viewBox="0 0 24 24">
          <path fill="#ff0000" fill-rule="evenodd" d="M0 0H24V24H0Z M4 4H20V20H4Z"/>
          <g fill="none" stroke="blue" stroke-width="2" stroke-linecap="round">
            <circle cx="12" cy="12" r="6"/>
            <path d="M4 12Q12 8 20 12"/>
          </g>
        </svg>`,
      };
      doc.root.children.push(icon);
      const file = await figmaFile(doc, thumbnail);
      const copy = await figmaClipboard(doc);
      expect(file.rasterized + copy.rasterized + file.missing + copy.missing).toBe(0);
      const archive = parseFigBuffer(file.bytes.buffer);
      const paste = await parseFigmaClipboard(copy.html);
      for (const [nodes, blobs, offset] of [
        [archive.nodeChanges, archive.blobs, 0],
        [paste!.nodes, paste!.blobs, 1],
      ] as const) {
        const vectors = nodes.filter((node) => node.type === 'VECTOR');
        expect(vectors).toHaveLength(3);
        expect(vectors[0]?.vectorData).toMatchObject({ vectorNetworkBlob: offset });
        const shape = decodeVectorNetworkBlob(blobs[offset]!);
        expect(shape.regions[0]?.windingRule).toBe('EVENODD');
        expect(shape.regions[0]?.loops).toHaveLength(2);
        expect(shape.vertices[1]?.x).toBe(48);
        expect(vectors[1]).toMatchObject({ strokeWeight: 4, strokeCap: 'ROUND' });
        const curve = decodeVectorNetworkBlob(blobs[offset + 2]!);
        expect(curve.segments[0]?.tangentStart.y).toBeLessThan(0);
      }
      expect(editableShapes('<svg><path d="M0 0L5 5"/><image/></svg>', icon)).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      dom.window.close();
    }
  });

  it('opens as a document with editable layers and SHA-1 named media in an independent reader', async () => {
    const doc = capture();
    const { bytes, missing } = await figmaFile(doc, thumbnail);
    expect(missing).toBe(0);
    const archive = parseFigBuffer(bytes.buffer);
    expect(readFigArchiveMeta(archive.metaJSON!).success).toBe(true);
    expect(archive.thumbnailPNG).toEqual(thumbnail.png);
    expect(archive.images).toEqual([[createHash('sha1').update(thumbnail.png).digest('hex'), thumbnail.png]]);
    expect(archive.blobs).toHaveLength(0);
    const { graph } = materializeFigArchive(bytes.buffer);
    const [page] = graph.getPages();
    const [frame] = graph.getChildren(page!.id);
    expect(frame).toMatchObject({ type: 'FRAME', layoutMode: 'VERTICAL', itemSpacing: 16 });
    const children = graph.getChildren(frame!.id);
    expect(children.map((n) => n.name)).toEqual(['Heading', 'one', 'two']);
    expect(children[0]).toMatchObject({ type: 'TEXT', text: 'Hi 🌍', fontSize: 20 });
    expect(children[1]?.fills[0]?.imageHash).toBe(archive.images[0]?.[0]);
  });

  it('encodes clipboard HTML with matching paste metadata, styled text and embedded media', async () => {
    const { html } = await figmaClipboard(capture());
    const parsed = await parseFigmaClipboard(html);
    expect(parsed?.meta.dataType).toBe('scene');
    expect(parsed?.blobs).toEqual([thumbnail.png]);
    const message = decodeFigmaData(parseClipboardHtml(html).fig).message;
    expect(message.pasteID).toBe(parsed?.meta.pasteID);
    expect(message.pasteFileKey).toBe(parsed?.meta.fileKey);
    expect(parsed?.nodes.find((n) => n.type === 'TEXT')?.textData).toMatchObject({
      // Offsets follow UTF-16, with two entries for the emoji.
      characters: 'Hi 🌍', characterStyleIDs: [1, 1, 0, 0, 0],
      styleOverrideTable: [{ styleID: 1, fontName: { style: 'Bold' } }],
    });
    expect(parsed?.nodes.filter((n) => n.type === 'RECTANGLE').map((n) => n.fillPaints?.[0]?.image?.dataBlob)).toEqual([0, 0]);
  });

  it('marks the root as a prototype start and keeps browser single-line labels unwrapped', async () => {
    const doc = capture();
    const label = doc.root.children[0]!;
    label.text = 'Get Started';
    label.typography!.isSingleLine = true;
    const file = await figmaFile(doc, thumbnail);
    const copy = await figmaClipboard(doc);
    const clipboard = decodeFigmaData(parseClipboardHtml(copy.html).fig).message;
    for (const nodes of [parseFigBuffer(file.bytes.buffer).nodeChanges, clipboard.nodeChanges!]) {
      expect(nodes.find(node => node.type === 'CANVAS')).toMatchObject({
        prototypeStartNodeID: nodes.find(node => node.type === 'FRAME')!.guid,
      });
      expect(nodes.find((node) => node.type === 'FRAME')).toMatchObject({
        prototypeStartingPoint: { name: doc.root.name },
      });
      expect(nodes.find((node) => node.type === 'TEXT')).toMatchObject({
        textAutoResize: 'WIDTH_AND_HEIGHT',
        derivedTextData: { glyphs: expect.arrayContaining([expect.objectContaining({ firstCharacter: 0 })]) },
      });
    }
  });

  it('keeps the design usable if a referenced image is missing', async () => {
    const doc = capture();
    doc.assets = {};
    const { html, missing } = await figmaClipboard(doc);
    expect(missing).toBe(1);
    const parsed = await parseFigmaClipboard(html);
    expect(parsed?.blobs).toEqual([]);
    expect(parsed?.nodes.find((n) => n.name === 'one')?.fillPaints).toEqual([]);
  });
});
