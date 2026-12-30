import { describe, expect, it } from 'vitest';
import { decodeFigmaData, parseClipboardHtml } from '@figit/fig-kiwi';
import type { TextStyleRange, TypographyStyle } from '@web2figma/shared-schema';
import { simplifyLoop, traceMask } from '../apps/chrome-extension/src/capture/traceOutline.js';
import { figmaClipboard } from '../apps/chrome-extension/src/export/figma.js';
import { scriptFontFamily } from '../apps/chrome-extension/src/utils/fontFallback.js';
import { textTokens, visualOrder } from '../apps/chrome-extension/src/utils/textTokens.js';
import { makeMinimalValidDoc } from './fixtures/design.js';

const tokens = (text: string, breaks?: number[]) => textTokens(text, breaks).map(t => t.text);
const outline = (advance: number) => ({ path: 'AQAAAAAAAAAAAA==', advance });

async function paste(text: string, drawn: Record<string, { path: string; advance: number }>, extra: Partial<TypographyStyle> = {},
  textRuns?: TextStyleRange[]) {
  const doc = makeMinimalValidDoc();
  const typography = { fontFamily: 'Inter', fontWeight: 400, fontSize: 10, fontStyle: 'NORMAL', fontFallbacks: [], letterSpacingPx: 0,
    textAlignHorizontal: 'LEFT', textDecoration: 'NONE', textTransform: 'ORIGINAL', color: { r: 0, g: 0, b: 0, a: 1 },
    drawnFaceId: 'drawn-0', ...extra } as TypographyStyle;
  doc.fontOutlines = { 'drawn-0': drawn };
  doc.root.children = [{ ...doc.root, layoutMode: 'NONE', id: 't', name: 'Text', type: 'TEXT', width: 300, height: 20, text,
    fills: [], children: [], typography, ...(textRuns && { textRuns }) }];
  const copy = await figmaClipboard(doc);
  const node = decodeFigmaData(parseClipboardHtml(copy.html).fig).message.nodeChanges!.find(n => n.type === 'TEXT')!;
  return { copy, node, glyphs: node.derivedTextData?.glyphs ?? [] };
}

describe('text drawn as the browser shapes it', () => {
  it('keeps joined words whole and splits other scripts per character', () => {
    expect(tokens('আমার সোনার বাংলা।')).toEqual(['আমার', ' ', 'সোনার', ' ', 'বাংলা।']);
    expect(tokens('مرحبا 12')).toEqual(['مرحبا', ' ', '1', '2']);
    expect(tokens('日本語')).toEqual(['日', '本', '語']);
    expect(tokens('Cafe\u0301 👩‍💻 🇧🇩')).toEqual(['C', 'a', 'f', 'e\u0301', ' ', '👩‍💻', ' ', '🇧🇩']);
    // A style change inside a word is kept.
    expect(tokens('বাংলা', [2])).toEqual(['বা', 'ংলা']);
  });

  it('orders mixed right-to-left lines as they are read', () => {
    const order = (text: string, rtl: boolean) => visualOrder(textTokens(text).map(t => ({ char: t.text })), rtl).map(o => o.item.char).join('');
    expect(order('שלום 12 עולם', true)).toBe('עולם 12 שלום');
    expect(order('Say שלום עולם now', false)).toBe('Say עולם שלום now');
    expect(order('plain', false)).toBe('plain');
  });

  it('traces a ring as an outline with a hole', () => {
    const ring = (x: number, y: number) => {
      const d = Math.hypot(x - 30, y - 30);
      return 255 * Math.max(0, Math.min(1, 20.5 - d)) * Math.max(0, Math.min(1, d - 9.5));
    };
    const loops = traceMask(ring, 61, 61).map(loop => simplifyLoop(loop, 0.12));
    expect(loops).toHaveLength(2);
    const area = (loop: Array<{ x: number; y: number }>) => loop.reduce((sum, p, i) => {
      const q = loop[(i + 1) % loop.length]!;
      return sum + (p.x * q.y - q.x * p.y) / 2;
    }, 0);
    const areas = loops.map(area).sort((a, b) => Math.abs(b) - Math.abs(a));
    // Opposite directions, so the hole stays open.
    expect(Math.sign(areas[0]!)).toBe(-Math.sign(areas[1]!));
    expect(Math.abs(areas[0]!)).toBeGreaterThan(Math.PI * 20 ** 2 * 0.98);
    expect(Math.abs(areas[1]!)).toBeLessThan(Math.PI * 10 ** 2 * 1.02);
    expect(loops.every(loop => loop.length < 60)).toBe(true);
  });

  it('pastes Bangla with outlines in the page font, so a second paste is not blank', async () => {
    const { copy, node, glyphs } = await paste('বাংলা ok', { বাংলা: outline(2) }, { scriptFontFamily: 'Hind Siliguri' });
    expect(copy.text).toMatchObject({ cached: 1, native: 0 });
    expect(glyphs.map(g => g.firstCharacter)).toEqual([0, 5, 6, 7]);
    expect(glyphs[1]!.position!.x).toBeCloseTo(20);
    const families = node.textData!.styleOverrideTable!.map(s => s.fontName?.family);
    expect(families).toEqual(['Hind Siliguri', 'Inter']);
    // Not drawn: Figma's own shaper and a font it has.
    expect((await paste('বাংলা', {})).node.derivedTextData).toBeUndefined();
  });

  it('keeps the browser line breaks of a Bangla paragraph with a bold word', async () => {
    const run = (start: number, end: number) => ({ start, end, typography: { fontFamily: 'Inter', fontWeight: end > 5 ? 700 : 400,
      fontSize: 10, fontStyle: 'NORMAL', fontFallbacks: [], letterSpacingPx: 0, textAlignHorizontal: 'LEFT', textDecoration: 'NONE',
      textTransform: 'ORIGINAL', color: { r: 0, g: 0, b: 0, a: 1 }, drawnFaceId: 'drawn-0', isSingleLine: true, expectedLineCount: 1 } as TypographyStyle });
    const { node } = await paste('বাংলা ok', { বাংলা: outline(2) }, { expectedLineCount: 2, isSingleLine: false,
      measuredLines: [{ start: 0, width: 20 }, { start: 6, width: 12 }] }, [run(0, 5), run(6, 8)]);
    expect(node.derivedTextData!.baselines!.map(b => [b.firstCharacter, b.lineY])).toEqual([[0, 0], [6, 12]]);
  });

  it('keeps the outlines of a custom font whose name becomes a Figma one', async () => {
    const { copy, node, glyphs } = await paste('日本', { 日: outline(1), 本: outline(1) }, { fontFamily: 'MyFont', fontFaceId: 'drawn-0', drawnFaceId: undefined });
    expect(node.fontName?.family).toBe('Noto Sans SC');
    expect(copy.text).toMatchObject({ cached: 1, missingGlyphs: [] });
    expect(glyphs).toHaveLength(2);
  });

  it('places right-to-left words from the right', async () => {
    const { glyphs } = await paste('שלום עולם', { שלום: outline(3), עולם: outline(2) });
    const x = (first: number) => glyphs.find(g => g.firstCharacter === first)!.position!.x;
    expect(x(5)).toBe(0);
    expect(x(0)).toBeGreaterThan(20);
  });

  it('draws borrowed symbols and lets Figma draw emoji inside a sentence', async () => {
    const { copy, glyphs } = await paste('Up ↕ 🚀', { '↕': outline(1), '🚀': { path: '', advance: 1.3 } });
    expect(copy.text.missingGlyphs).toEqual([]);
    expect(glyphs).toHaveLength(6);
    expect(glyphs[5]).toMatchObject({ emojiCodePoints: [0x1f680], firstCharacter: 5 });
  });

  it('knows which script fonts Figma serves', () => {
    expect(scriptFontFamily('HindSiliguri-Medium')).toBe('Hind Siliguri');
    expect(scriptFontFamily('__Noto_Sans_JP_a1b2c3')).toBe('Noto Sans JP');
    expect(scriptFontFamily('SolaimanLipi')).toBeUndefined();
  });
});

describe('images Chrome cannot decode', () => {
  it('copies a page whose lazy image still shows a cut-off 1x1 GIF', async () => {
    const doc = makeMinimalValidDoc();
    doc.assets.gif = { ...Object.values(doc.assets)[0], id: 'gif', mimeType: 'image/gif', status: 'embedded',
      dataUri: 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=' } as (typeof doc.assets)[string];
    doc.root.children = [{ ...doc.root, layoutMode: 'NONE', id: 'i', type: 'IMAGE', imageAssetId: 'gif', children: [],
      fills: [{ type: 'IMAGE', imageAssetId: 'gif', scaleMode: 'FILL', visible: true }] }];
    expect((await figmaClipboard(doc)).missing).toBe(0);
  });
});
