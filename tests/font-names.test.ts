import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { woff2Decode } from 'woff-lib/woff2/decode';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeFigmaData, parseClipboardHtml } from '@figit/fig-kiwi';
import { figmaStyleName, parseStyleName, renderedWeight, splitFontName, type TypographyStyle } from '@web2figma/shared-schema';
import { captureWebFonts } from '../apps/chrome-extension/src/capture/webFonts.js';
import { figmaClipboard } from '../apps/chrome-extension/src/export/figma.js';
import { FontResolver } from '../apps/figma-plugin/src/assets/fontResolver.js';
import { makeMinimalValidDoc } from './fixtures/design.js';

afterEach(() => vi.unstubAllGlobals());

const require = createRequire(import.meta.url);
const inter = (weight: number) => readFileSync(require.resolve(`@fontsource/inter/files/inter-latin-${weight}-normal.woff2`));
const fixture = (name: string) => readFileSync(new URL(`./fixtures/fonts/${name}`, import.meta.url));

function style(fontFamily: string, fontWeight: number, extra: Partial<TypographyStyle> = {}): TypographyStyle {
  return {
    fontFamily, fontWeight, fontSize: 20, fontStyle: 'NORMAL', fontFallbacks: ['sans-serif'], letterSpacingPx: 0,
    textAlignHorizontal: 'LEFT', textDecoration: 'NONE', textTransform: 'ORIGINAL', color: { r: 0, g: 0, b: 0, a: 1 }, ...extra,
  } as TypographyStyle;
}

interface Face { family: string; weight?: string; file?: Buffer }

/** Runs the font step on one text layer per style, on a page that declares the given faces. */
async function capture(styles: TypographyStyle[], faces: Face[], readableRules = true) {
  const doc = makeMinimalValidDoc();
  doc.root.children = styles.map((typography, i) => ({
    ...doc.root, layoutMode: 'NONE' as const, id: 't' + i, name: 'Text', type: 'TEXT' as const, width: 200, height: 30,
    text: 'Hello', fills: [], children: [], typography,
  }));
  const files = new Map(faces.flatMap((face, i) => face.file ? [[`https://example.com/f${i}.woff2`, face.file]] : []));
  class Rule {
    constructor(readonly face: Face, readonly index: number) {}
    get style() {
      return { fontFamily: this.face.family, fontWeight: this.face.weight ?? '', fontStyle: 'normal',
        getPropertyValue: () => `url("https://example.com/f${this.index}.woff2")` };
    }
  }
  const sheet = readableRules ? { href: 'https://example.com/a.css', cssRules: faces.map((face, i) => new Rule(face, i)) }
    : { href: 'https://fonts.example.com/a.css', get cssRules(): never { throw new Error('SecurityError'); } };
  vi.stubGlobal('CSSFontFaceRule', Rule);
  vi.stubGlobal('document', {
    styleSheets: [sheet],
    fonts: new Set(faces.map(f => ({ family: f.family, weight: f.weight ?? 'normal', style: 'normal', status: 'loaded' }))),
    createElement: () => ({ getContext: () => null }),
  });
  vi.stubGlobal('performance', { getEntriesByType: () => [...files.keys()].map(name => ({ name })) });
  vi.stubGlobal('fetch', async (url: string) => new Response(new Uint8Array(files.get(url)!)));
  await captureWebFonts(doc, new AbortController().signal);
  vi.unstubAllGlobals();
  const copy = await figmaClipboard(doc);
  const nodes = decodeFigmaData(parseClipboardHtml(copy.html).fig).message.nodeChanges!;
  return { doc, names: nodes.filter(n => n.type === 'TEXT').map(n => `${n.fontName?.family} / ${n.fontName?.style}`) };
}

describe('font names', () => {
  it('splits the weight out of a family name', () => {
    const cases: Array<[string, string, number?]> = [
      ['Inter Bold', 'Inter', 700], ['Inter-SemiBold', 'Inter', 600], ['InterExtraBold', 'Inter', 800],
      ['Inter Extra Bold', 'Inter', 800], ['Poppins Medium', 'Poppins', 500], ['Figtree Light', 'Figtree', 300],
      ['Nunito ExtraLight SemiBold', 'Nunito', 600], ['__Inter_a1b2c3', 'Inter'], ['__Open_Sans_Fallback_a1b2c3', 'Open Sans'],
      ['Inter Variable', 'Inter'], ['Inter var', 'Inter'], ['DM Sans 9pt', 'DM Sans'], ['Segoe UI Semibold', 'Segoe UI', 600],
      // Families of their own.
      ['Arial Black', 'Arial Black'], ['Archivo Black', 'Archivo Black'], ['Zilla Slab Highlight', 'Zilla Slab Highlight'],
      ['Black Ops One', 'Black Ops One'], ['sohne-var', 'sohne-var'], ['Segoe UI Variable', 'Segoe UI Variable'], ['Inter', 'Inter'],
    ];
    for (const [name, family, weight] of cases) expect(splitFontName(name), name).toEqual({ family, ...(weight && { weight }) });
    expect(splitFontName('Inter Bold Italic')).toEqual({ family: 'Inter', weight: 700, italic: true });
    expect(parseStyleName('Semi Bold Italic')).toEqual({ weight: 600, italic: true });
    expect(parseStyleName('Condensed')).toBeUndefined();
  });

  it('spells styles as Figma lists them', () => {
    expect(figmaStyleName('Inter', 600, false)).toBe('Semi Bold');
    expect(figmaStyleName('Poppins', 600, false)).toBe('SemiBold');
    expect(figmaStyleName('Figtree', 800, true)).toBe('ExtraBold Italic');
    expect(figmaStyleName('Arial', 600, false)).toBe('Bold');
    expect(figmaStyleName('Segoe UI', 600, false)).toBe('Semibold');
    expect(figmaStyleName('Inter', 400, true)).toBe('Italic');
  });

  it('uses a style Figma has when its copy of the font lacks the weight', () => {
    // Read from Figma Desktop's own style lists.
    expect(figmaStyleName('Open Sans', 500, false)).toBe('Regular');
    expect(figmaStyleName('Open Sans', 500, true)).toBe('Italic');
    expect(figmaStyleName('Space Grotesk', 600, false)).toBe('Bold');
    expect(figmaStyleName('JetBrains Mono', 600, false)).toBe('Bold');
    expect(figmaStyleName('Sora', 500, false)).toBe('Regular');
    expect(figmaStyleName('Arimo', 600, false)).toBe('Bold');
    expect(figmaStyleName('Bebas Neue', 700, false)).toBe('Regular');
    expect(figmaStyleName('Oswald', 900, false)).toBe('Bold');
    expect(figmaStyleName('Open Sans', 600, false)).toBe('SemiBold');
  });

  it('picks the weight the browser draws', () => {
    const faces = [{ min: 400, max: 400 }, { min: 700, max: 700 }];
    expect([300, 400, 500, 600, 700, 900].map(w => renderedWeight(w, faces))).toEqual([400, 400, 400, 700, 700, 700]);
    expect(renderedWeight(700, [{ min: 400, max: 400 }])).toBe(700); // Emboldened by the browser.
    expect(renderedWeight(650, [{ min: 100, max: 900 }])).toBe(650);
    expect(renderedWeight(500, [])).toBe(500);
  });
});

/** The font with every name record overwritten by one control character, as Stripe serves Source Code Pro. */
async function nameless(file: Buffer): Promise<Buffer> {
  const font = Buffer.from(await woff2Decode(file));
  for (let t = 0; t < font.readUInt16BE(4); t++) {
    const entry = 12 + t * 16;
    if (font.toString('latin1', entry, entry + 4) !== 'name') continue;
    const table = font.readUInt32BE(entry + 8);
    const strings = table + font.readUInt16BE(table + 4);
    for (let r = 0; r < font.readUInt16BE(table + 2); r++) {
      const record = table + 6 + r * 12;
      const wide = font.readUInt16BE(record) !== 1;
      font.writeUInt16BE(wide ? 2 : 1, record + 8);
      const at = strings + font.readUInt16BE(record + 10);
      if (wide) font.writeUInt16BE(0x7f, at);
      else font.writeUInt8(0x7f, at);
    }
  }
  return font;
}

describe('captured fonts keep one family with real weights', () => {
  it('names static Inter files Inter with Figma styles', async () => {
    const weights = [400, 500, 600, 700, 800];
    const { names, doc } = await capture(weights.map(w => style('Inter', w)),
      weights.map(w => ({ family: 'Inter', weight: String(w), file: inter(w) })));
    expect(names).toEqual(['Inter / Regular', 'Inter / Medium', 'Inter / Semi Bold', 'Inter / Bold', 'Inter / Extra Bold']);
    expect(doc.metadata.fontsDetected).toEqual(['Inter']);
  });

  it('does not take "Poppins Medium" or "Figtree Light" from the font file as the family', async () => {
    const { names } = await capture(
      [style('Poppins', 500), style('Figtree', 400), style('Figtree', 700), style('Figtree', 900)],
      [{ family: 'Poppins', weight: '500', file: fixture('poppins-latin-500.woff2') },
        { family: 'Figtree', weight: '300 900', file: fixture('figtree-latin-variable.woff2') }]);
    expect(names).toEqual(['Poppins / Medium', 'Figtree / Regular', 'Figtree / Bold', 'Figtree / Black']);
  });

  it('also when the stylesheet is cross-origin', async () => {
    const { names, doc } = await capture([style('Poppins', 500)],
      [{ family: 'Poppins', weight: '500', file: fixture('poppins-latin-500.woff2') }], false);
    expect(names).toEqual(['Poppins / Medium']);
    expect(doc.root.children[0]!.typography!.fontFaceId).toBe('face-0');
  });

  it('reads one CSS family per weight (Inter-Bold at font-weight 400) as that weight', async () => {
    const { names } = await capture([style('Inter-Bold', 400), style('Brand Medium', 400), style('__Inter_a1b2c3', 600)],
      [{ family: 'Inter-Bold', file: inter(700) }, { family: 'Brand Medium' }, { family: '__Inter_a1b2c3', weight: '600', file: inter(600) }]);
    expect(names).toEqual(['Inter / Bold', 'Brand / Medium', 'Inter / Semi Bold']);
  });

  it('keeps bold text bold when only a regular face is loaded', async () => {
    const { names } = await capture([style('Inter', 700)], [{ family: 'Inter', weight: '400', file: inter(400) }]);
    expect(names).toEqual(['Inter / Bold']);
  });

  it('uses the CSS name when the font file has its names wiped', async () => {
    const file = await nameless(inter(500));
    for (const readable of [true, false]) {
      const { names, doc } = await capture([style('SourceCodePro', 500), style('Brand', 500)],
        [{ family: 'SourceCodePro', weight: '500', file }, { family: 'Brand', weight: '500', file }], readable);
      expect(names).toEqual(['Source Code Pro / Medium', 'Brand / Medium']);
      expect(JSON.stringify(doc)).not.toMatch(/\\u007f|\x7f/);
    }
  });

  it('writes joined names of Google fonts as Figma lists them', async () => {
    const { names } = await capture(['OpenSans-SemiBold', 'DMSans', 'IBMPlexMono', 'JetBrainsMono', 'BrandSans'].map(f => style(f, 400)), []);
    expect(names).toEqual(['Open Sans / SemiBold', 'DM Sans / Regular', 'IBM Plex Mono / Regular', 'JetBrains Mono / Regular', 'BrandSans / Regular']);
  });

  it('sends glyphs with all Latin text, since Figma leaves text in a font the file already uses blank', async () => {
    const doc = makeMinimalValidDoc();
    doc.root.children = [style('Inter', 800), style('Inter', 400, { fontStyle: 'ITALIC' }), style('Poppins', 600), style('Inter', 400)]
      .map((typography, i) => ({ ...doc.root, layoutMode: 'NONE' as const, id: 't' + i, name: 'Text', type: 'TEXT' as const,
        width: 200, height: 30, text: i === 3 ? 'Go \u2192 \u26a1' : 'Hello', fills: [], children: [], typography }));
    const copy = await figmaClipboard(doc);
    expect(copy.text).toMatchObject({ texts: 4, cached: 4, native: 0 });
    const nodes = decodeFigmaData(parseClipboardHtml(copy.html).fig).message.nodeChanges!.filter(n => n.type === 'TEXT');
    expect(nodes.map(n => `${n.fontName?.family} / ${n.fontName?.style}`))
      .toEqual(['Inter / Extra Bold', 'Inter / Italic', 'Poppins / SemiBold', 'Inter / Regular']);
  });

  it('sends an icon made of an emoji as a picture, since no font outline can draw it', async () => {
    const drawn: string[] = [];
    vi.stubGlobal('OffscreenCanvas', class {
      constructor(readonly width: number, readonly height: number) {}
      getContext() {
        return { scale() {}, measureText: () => ({ fontBoundingBoxAscent: 16, fontBoundingBoxDescent: 4 }),
          fillText: (text: string) => drawn.push(text) };
      }
      convertToBlob = async () => new Blob([new Uint8Array([137, 80, 78, 71])]);
    });
    const doc = makeMinimalValidDoc();
    doc.root.children = ['\u26a1', 'Go \u26a1', 'Go', '\u200b'].map((text, i) => ({ ...doc.root, layoutMode: 'NONE' as const, id: 't' + i,
      name: text, type: 'TEXT' as const, width: 24, height: 28, text, fills: [], children: [], typography: style('Roboto', 400) }));
    const copy = await figmaClipboard(doc);
    const nodes = decodeFigmaData(parseClipboardHtml(copy.html).fig).message.nodeChanges!;
    expect(drawn).toEqual(['\u26a1']);
    expect(copy.missing).toBe(0);
    expect(nodes.find(n => n.name === '\u26a1')).toMatchObject({ type: 'RECTANGLE', fillPaints: [{ type: 'IMAGE' }] });
    // Text with words in it stays editable.
    expect(nodes.filter(n => n.type === 'TEXT').map(n => n.name)).toEqual(['Go \u26a1', 'Go', '\u200b']);
  });

  it('finds the family in the plugin for captures that named the weight in it', async () => {
    const fonts = [{ family: 'Figtree', style: 'Regular' }, { family: 'Figtree', style: 'Bold' }, { family: 'Poppins', style: 'Medium' },
      { family: 'Inter', style: 'Bold' }];
    vi.stubGlobal('figma', { listAvailableFontsAsync: async () => fonts.map(fontName => ({ fontName })), loadFontAsync: vi.fn() });
    const resolver = new FontResolver();
    expect(await resolver.resolveAndLoad(style('Figtree Light', 700))).toEqual(fonts[1]);
    expect(await resolver.resolveAndLoad(style('Poppins Medium', 400))).toEqual(fonts[2]);
    expect(resolver.getFallbackReport()).toEqual([]);
  });
});

describe('fonts from another site (Google Fonts)', () => {
  it('reads the stylesheet the browser hides and takes the files of loaded faces', async () => {
    const doc = makeMinimalValidDoc();
    const typography = style('My Alias', 700);
    doc.root.children = [{ ...doc.root, layoutMode: 'NONE', id: 't', name: 'Text', type: 'TEXT', width: 200, height: 30,
      text: 'Hello', fills: [], children: [], typography }];
    const asked: string[] = [];
    vi.stubGlobal('CSSFontFaceRule', class {});
    vi.stubGlobal('document', {
      styleSheets: [{ href: 'https://fonts.example.com/css2', get cssRules(): never { throw new Error('SecurityError'); } }],
      fonts: new Set([{ family: '"My Alias"', weight: '700', style: 'normal', status: 'loaded', unicodeRange: 'U+0-FF' },
        { family: '"My Alias"', weight: '400', style: 'normal', status: 'unloaded', unicodeRange: 'U+0-FF' }]),
      createElement: () => ({ getContext: () => null }),
    });
    // Chrome lists neither the stylesheet's rules nor its font requests.
    vi.stubGlobal('performance', { getEntriesByType: () => [] });
    vi.stubGlobal('fetch', async (url: string) => {
      asked.push(url);
      return url.endsWith('css2') ? new Response(`/* latin */ @font-face { font-family: 'My Alias'; font-style: normal; font-weight: 400;
        src: url(./regular.woff2) format('woff2'); unicode-range: U+0000-00FF; }
        @font-face{font-family:'My Alias';font-style:normal;font-weight:700;src:local("x"),url(./bold.woff2) format('woff2');unicode-range:U+0000-00FF}`)
        : new Response(new Uint8Array(inter(700)));
    });
    await captureWebFonts(doc, new AbortController().signal);
    expect(asked).toEqual(['https://fonts.example.com/css2', 'https://fonts.example.com/bold.woff2']);
    expect(Object.keys(doc.fontOutlines![typography.fontFaceId!]!).sort()).toEqual(['H', 'e', 'l', 'o']);
  });
});

describe('1.8.29 italics without an italic font', () => {
  it('leans the letters as the browser does', async () => {
    const poppins = [{ family: 'Poppins', weight: '500', file: fixture('poppins-latin-500.woff2') }];
    const { doc } = await capture([style('Poppins', 500), style('Poppins', 500, { fontStyle: 'ITALIC' })], poppins);
    const [upright, leaning] = doc.root.children.map(c => doc.fontOutlines![c.typography!.fontFaceId!]!.l!);
    expect(leaning!.advance).toBe(upright!.advance);
    // The first point of the stem: a byte for the command, then x and y (upwards) as floats.
    const point = (path: string) => { const bytes = Buffer.from(path, 'base64'); return [bytes.readFloatLE(1), bytes.readFloatLE(5)]; };
    const [x, y] = point(upright!.path), [leanX, leanY] = point(leaning!.path);
    expect(leanY).toBeCloseTo(y!);
    expect(leanX).toBeCloseTo(x! + 0.25 * y!);
  });
});
