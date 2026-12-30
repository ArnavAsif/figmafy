import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { captureWebFonts } from '../apps/chrome-extension/src/capture/webFonts.js';
import { FontResolver } from '../apps/figma-plugin/src/assets/fontResolver.js';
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
  it('uses the first available local family per run even when fonts.check accepts a missing name', async () => {
    const doc = capture();
    const label = doc.root.children[0]!;
    label.text = 'Hi there';
    const base = label.typography!;
    const run = label.textRuns![0]!.typography;
    base.fontFamily = 'Missing';
    base.fontFallbacks = ['Courier New', 'Arial', 'sans-serif'];
    run.fontFamily = 'Loaded';
    run.fontFallbacks = ['Arial', 'sans-serif'];
    const canvas = {
      font: '',
      measureText() {
        if (this.font.includes('"Loaded"') || this.font.includes('"Arial"')) return { width: 27 };
        if (this.font.includes('"Courier New"')) return { width: 30 };
        return { width: this.font.endsWith('monospace') ? 30 : 25 };
      },
    };
    vi.stubGlobal('CSSFontFaceRule', class {});
    vi.stubGlobal('document', {
      styleSheets: [],
      fonts: Object.assign(new Set([{ family: 'Loaded', status: 'loaded' }]), {
        check: (font: string) => !font.includes('"Loaded"'),
      }),
      createElement: () => ({ getContext: () => canvas }),
    });
    vi.stubGlobal('performance', { getEntriesByType: () => [] });
    try {
      await captureWebFonts(doc, new AbortController().signal);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(base.fontFamily).toBe('Courier New');
    expect(base.fontFallbacks).toEqual(['Missing', 'Arial', 'sans-serif']);
    expect(run.fontFamily).toBe('Loaded');
    expect(doc.metadata.fontsDetected).toEqual(['Courier New', 'Loaded']);
  });

  it('resolves CSS aliases from a loaded WOFF2 and carries its glyphs through both exports', async () => {
    const doc = capture();
    const label = doc.root.children[0]!;
    label.text = 'Hi';
    label.textRuns = [];
    label.typography!.fontFamily = 'SiteAlias';
    label.typography!.fontWeight = 600;
    const url = 'https://assets.example.com/fonts/loaded.woff2';
    class Rule {
      style = { fontFamily: '"SiteAlias"', fontWeight: '600', fontStyle: 'normal',
        getPropertyValue: () => 'url("../fonts/loaded.woff2"), url("../fonts/unused.woff")' };
    }
    const bytes = readFileSync(createRequire(import.meta.url).resolve('@fontsource/inter/files/inter-latin-600-normal.woff2'));
    const fetchFont = vi.fn(async () => new Response(bytes));
    vi.stubGlobal('CSSFontFaceRule', Rule);
    vi.stubGlobal('document', { styleSheets: [{ href: 'https://assets.example.com/css/site.css', cssRules: [new Rule()] }] });
    vi.stubGlobal('performance', { getEntriesByType: () => [{ name: url }] });
    vi.stubGlobal('fetch', fetchFont);
    try {
      await captureWebFonts(doc, new AbortController().signal);
      expect(fetchFont).toHaveBeenCalledTimes(1);
      expect(fetchFont).toHaveBeenCalledWith(url, expect.objectContaining({ credentials: 'omit' }));
    } finally {
      vi.unstubAllGlobals();
    }
    const glyphs = doc.fontOutlines![label.typography!.fontFaceId!]!;
    expect(Object.keys(glyphs).sort()).toEqual(['H', 'i']);
    expect(label.typography).toMatchObject({ fontFamily: 'Inter', fontFallbacks: ['SiteAlias'], fontPostscript: 'Inter-SemiBold' });
    const copy = await figmaClipboard(doc);
    const file = await figmaFile(doc, thumbnail);
    const clipboard = decodeFigmaData(parseClipboardHtml(copy.html).fig).message;
    for (const nodes of [clipboard.nodeChanges!, parseFigBuffer(file.bytes.buffer).nodeChanges]) {
      const text = nodes.find(n => n.type === 'TEXT');
      expect(text?.fontName).toMatchObject({ family: 'Inter', postscript: 'Inter-SemiBold' });
      expect(text?.derivedTextData?.glyphs).toHaveLength(2);
    }
  });

  it('embeds readable regular, medium and bold italic Lora from variable WOFF2 headings', async () => {
    const doc = capture();
    const title = doc.root.children[0]!;
    title.text = 'Heading Heading';
    title.typography!.fontFamily = 'Lora';
    title.textRuns = [{ start: 8, end: 15, typography: {
      ...title.typography!, fontWeight: 700, fontStyle: 'ITALIC',
    } }];
    doc.root.children.push({ ...title, id: 'medium', text: 'Heading', textRuns: [],
      typography: { ...title.typography!, fontWeight: 500 } });
    const urls = ['normal', 'italic'].map(style => 'https://example.com/' + style + '.woff2');
    class Rule {
      constructor(readonly index: number) {}
      get style() {
        return { fontFamily: 'Lora', fontWeight: '400 700', fontStyle: this.index ? 'italic' : 'normal',
          getPropertyValue: () => 'url("' + urls[this.index] + '")' };
      }
    }
    vi.stubGlobal('CSSFontFaceRule', Rule);
    vi.stubGlobal('document', { styleSheets: [{ href: urls[0], cssRules: [new Rule(0), new Rule(1)] }] });
    vi.stubGlobal('performance', { getEntriesByType: () => urls.map(name => ({ name })) });
    vi.stubGlobal('fetch', async (url: string) => {
      const style = url === urls[0] ? 'normal' : 'italic';
      return new Response(readFileSync(createRequire(import.meta.url).resolve(
        '@fontsource-variable/lora/files/lora-latin-wght-' + style + '.woff2')));
    });
    try {
      await captureWebFonts(doc, new AbortController().signal);
    } finally {
      vi.unstubAllGlobals();
    }
    const paths = Object.values(doc.fontOutlines ?? {}).map(face => face.H?.path);
    expect(paths).toHaveLength(3);
    expect(new Set(paths).size).toBe(3);
    const copy = await figmaClipboard(doc);
    const file = await figmaFile(doc, thumbnail);
    const clipboard = decodeFigmaData(parseClipboardHtml(copy.html).fig).message;
    for (const nodes of [clipboard.nodeChanges!, parseFigBuffer(file.bytes.buffer).nodeChanges]) {
      const heading = nodes.find(n => n.textData?.characters === title.text);
      expect(heading?.fontName?.family).toBe('Lora');
      expect(heading?.textData?.styleOverrideTable?.[0]?.fontName?.style).toBe('Bold Italic');
      expect(heading?.derivedTextData?.glyphs).toHaveLength(title.text.length);
    }
  });

  it('keeps the full editable CTA when the captured font subset lacks the final arrow', async () => {
    const doc = capture();
    const label = doc.root.children[0]!;
    const value = 'Request Your Free Lighting Plan →';
    label.text = value;
    label.textRuns = [];
    label.typography!.fontFaceId = 'bold';
    label.typography!.fontWeight = 700;
    label.typography!.measuredLines = [{ start: 0, width: 300.78 }];
    doc.fontOutlines = { bold: Object.fromEntries([...value.slice(0, -1)].map(char =>
      [char, { path: 'AA==', advance: 0.48 }])) };
    const copy = await figmaClipboard(doc);
    const file = await figmaFile(doc, thumbnail);
    const clipboard = decodeFigmaData(parseClipboardHtml(copy.html).fig).message;
    for (const nodes of [clipboard.nodeChanges!, parseFigBuffer(file.bytes.buffer).nodeChanges]) {
      const text = nodes.find(n => n.type === 'TEXT');
      expect(text?.textData?.characters).toBe(value);
      expect(text?.derivedTextData?.glyphs).toHaveLength(value.length);
      expect(text?.derivedTextData?.glyphs?.at(-1)?.commandsBlob)
        .not.toBe(text?.derivedTextData?.glyphs?.[0]?.commandsBlob);
      expect(text?.derivedTextData?.baselines?.[0]?.width).toBeCloseTo(300.78);
    }
  });

  it('matches a cross-origin font file to its CSS family by measuring and keeps the CSS name', async () => {
    const doc = capture();
    const label = doc.root.children[0]!;
    label.text = 'Hi';
    label.textRuns = [];
    label.typography!.fontFamily = 'sohne-var';
    label.typography!.fontWeight = 600;
    const url = 'https://cdn.example.com/assets/Sohne-abc.woff2';
    const bytes = readFileSync(createRequire(import.meta.url).resolve('@fontsource/inter/files/inter-latin-600-normal.woff2'));
    // Draws the probe face and "sohne-var" alike, as Chrome does for one file under two names.
    const canvas = {
      font: '',
      measureText(this: { font: string }) {
        return { width: /figmafy-probe|sohne-var/.test(this.font) ? 40 : 30 };
      },
    };
    const added: unknown[] = [];
    vi.stubGlobal('CSSFontFaceRule', class {});
    vi.stubGlobal('FontFace', class { load() { return Promise.resolve(this); } });
    vi.stubGlobal('document', {
      styleSheets: [],
      fonts: Object.assign(new Set([{ family: 'sohne-var', status: 'loaded' }]), {
        add: (face: unknown) => added.push(face), delete: () => true, check: () => true,
      }),
      createElement: () => ({ getContext: () => canvas }),
    });
    vi.stubGlobal('performance', { getEntriesByType: () => [{ name: url }] });
    vi.stubGlobal('fetch', async () => new Response(bytes));
    try {
      await captureWebFonts(doc, new AbortController().signal);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(added).toHaveLength(1);
    expect(label.typography!.fontFamily).toBe('sohne-var');
    const glyphs = doc.fontOutlines![label.typography!.fontFaceId!]!;
    expect(Object.keys(glyphs).sort()).toEqual(['H', 'i']);
    const copy = await figmaClipboard(doc);
    const text = decodeFigmaData(parseClipboardHtml(copy.html).fig).message.nodeChanges!.find(n => n.type === 'TEXT');
    expect(text?.fontName?.family).toBe('sohne-var');
    expect(text?.derivedTextData?.glyphs).toHaveLength(2);
  });

  it('draws an uncaptured page web font with Inter outlines but keeps its name', async () => {
    const doc = capture();
    const label = doc.root.children[0]!;
    label.text = 'Hello';
    label.textRuns = [];
    label.typography!.fontFamily = 'Wonder';
    vi.stubGlobal('CSSFontFaceRule', class {});
    vi.stubGlobal('document', {
      styleSheets: [],
      fonts: Object.assign(new Set([{ family: 'Wonder', status: 'loaded' }]), { check: () => true }),
      createElement: () => ({ getContext: () => null }),
    });
    vi.stubGlobal('performance', { getEntriesByType: () => [] });
    try {
      await captureWebFonts(doc, new AbortController().signal);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(label.typography!.fontFaceId).toBe('inter-fallback');
    const copy = await figmaClipboard(doc);
    const text = decodeFigmaData(parseClipboardHtml(copy.html).fig).message.nodeChanges!.find(n => n.type === 'TEXT');
    expect(text?.fontName?.family).toBe('Wonder');
    expect(text?.derivedTextData?.glyphs).toHaveLength(5);
  });

  it('keeps cached glyphs for text with a word joiner the font subset lacks', async () => {
    const doc = capture();
    const label = doc.root.children[0]!;
    const value = 'tools\u2060—\u2060designed';
    label.text = value;
    label.textRuns = [];
    label.typography!.fontFamily = 'sohne-var';
    label.typography!.fontFaceId = 'face';
    doc.fontOutlines = { face: Object.fromEntries([...'tools—designed '].map(char =>
      [char, { path: 'AA==', advance: 0.5 }])) };
    const copy = await figmaClipboard(doc);
    const text = decodeFigmaData(parseClipboardHtml(copy.html).fig).message.nodeChanges!.find(n => n.type === 'TEXT');
    expect(text?.fontName?.family).toBe('sohne-var');
    expect(text?.textData?.characters).toBe(value);
    expect(text?.derivedTextData?.glyphs?.length).toBeGreaterThanOrEqual(value.length - 2);
  });

  it('keeps a custom font editable and visible with Inter outlines until Figma has the font', async () => {
    const doc = capture();
    const label = doc.root.children[0]!;
    label.text = 'Hello';
    label.typography!.fontFamily = 'Wonder';
    label.textRuns![0]!.typography.fontFamily = 'GT Planar';
    const copy = await figmaClipboard(doc);
    const text = decodeFigmaData(parseClipboardHtml(copy.html).fig).message.nodeChanges!.find(n => n.type === 'TEXT');
    expect(text?.fontName?.family).toBe('Wonder');
    expect(text?.textData?.styleOverrideTable?.[0]?.fontName?.family).toBe('GT Planar');
    // Figma Desktop left such text blank without cached glyphs (1.8.24).
    expect(text?.derivedTextData?.glyphs).toHaveLength(5);
  });

  it('prefers a named style and recognizes CSS aliases in the plugin font catalog', async () => {
    const fontName = { family: 'GT Standard', style: 'L Regular' };
    const listAvailableFontsAsync = vi.fn(async () => [
      { fontName: { ...fontName, style: 'Regular' } }, { fontName },
    ]);
    vi.stubGlobal('figma', { listAvailableFontsAsync, loadFontAsync: vi.fn() });
    try {
      const resolver = new FontResolver();
      const typo = { ...capture().root.children[0]!.typography!, fontFamily: '__GTStandard_abc123', fontStyleName: 'L Regular' };
      expect(await Promise.all([resolver.resolveAndLoad(typo), resolver.resolveAndLoad(typo)])).toEqual([fontName, fontName]);
      expect(listAvailableFontsAsync).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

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

  it('keeps the last line of a centered quote clear of the next inline span on paste', async () => {
    const doc = capture();
    const title = doc.root.children[0]!;
    title.text = 'Hello world';
    title.textRuns = [];
    title.typography!.textAlignHorizontal = 'CENTER';
    title.typography!.measuredLines = [{ start: 0, width: 50, x: 75 }, { start: 6, width: 55, x: 20 }];
    const paste = decodeFigmaData(parseClipboardHtml((await figmaClipboard(doc)).html).fig).message;
    const lines = paste.nodeChanges!.find(n => n.type === 'TEXT')?.derivedTextData?.baselines;
    expect(lines?.map(line => line.position?.x)).toEqual([75, 20]);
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
      for (const [nodes, blobs] of [
        [archive.nodeChanges, archive.blobs],
        [paste!.nodes, paste!.blobs],
      ] as const) {
        const vectors = nodes.filter((node) => node.type === 'VECTOR');
        expect(vectors).toHaveLength(3);
        const network = (i: number) => decodeVectorNetworkBlob(blobs[vectors[i]!.vectorData!.vectorNetworkBlob!]!);
        const shape = network(0);
        expect(shape.regions[0]?.windingRule).toBe('EVENODD');
        expect(shape.regions[0]?.loops).toHaveLength(2);
        expect(shape.vertices[1]?.x).toBe(48);
        expect(vectors[1]).toMatchObject({ strokeWeight: 4, strokeCap: 'ROUND' });
        const curve = network(2);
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
    // Only the heading's glyph outlines; media is in the archive's files.
    expect(archive.blobs.some(blob => Buffer.from(blob).equals(Buffer.from(thumbnail.png)))).toBe(false);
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
    expect(parsed?.blobs[0]).toEqual(thumbnail.png);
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
    expect(parsed?.nodes.find((n) => n.name === 'one')?.fillPaints).toEqual([]);
  });
});
