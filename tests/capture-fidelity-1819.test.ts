import { describe, expect, it } from 'vitest';
import { decodeFigmaData, parseClipboardHtml } from '@figit/fig-kiwi';
import { DEFAULT_CAPTURE_OPTIONS, type DesignNode, type RawElementNode } from '@web2figma/shared-schema';
import { convertCaptureToDesign, parseCssColor, revealCarousels } from '@web2figma/converter';
import { figmaClipboard } from '../apps/chrome-extension/src/export/figma.js';
import { withScriptFonts } from '../apps/chrome-extension/src/export/scriptFonts.js';
import { INTER_FALLBACK_FACE } from '../apps/chrome-extension/src/utils/fontFallback.js';
import { parsePseudoContent } from '../apps/chrome-extension/src/capture/styleExtractor.js';
import { measuredBreaks } from '../apps/figma-plugin/src/generators/nodeGenerator.js';
import { makeMinimalValidDoc } from './fixtures/design.js';

const typo = {
  fontFamily: 'Arial', fontWeight: 400, fontSize: 16, fontStyle: 'NORMAL',
  textAlignHorizontal: 'LEFT', textDecoration: 'NONE', textTransform: 'ORIGINAL',
  color: { r: 0, g: 0, b: 0, a: 1 }, letterSpacingPx: 0, fontFallbacks: [],
  fontFaceId: INTER_FALLBACK_FACE,
} as const;

function docWithText(text: string, typography: Record<string, unknown> = {}) {
  const doc = makeMinimalValidDoc();
  doc.root.children = [{
    ...doc.root, layoutMode: 'NONE', id: 'label', name: 'Label', type: 'TEXT', width: 260, height: 24,
    text, typography: { ...typo, ...typography }, fills: [], children: [],
  } as DesignNode];
  return doc;
}

async function pastedText(doc: ReturnType<typeof makeMinimalValidDoc>) {
  const copy = await figmaClipboard(doc);
  const message = decodeFigmaData(parseClipboardHtml(copy.html).fig).message;
  return { copy, node: message.nodeChanges!.find(n => n.type === 'TEXT')! };
}

describe('1.8.19 pasted text stays visible', () => {
  it('draws an Arial label from cached glyphs (Coralcase model labels and Shop Now)', async () => {
    const { node, copy } = await pastedText(docWithText('AirPods Pro 3rd Gen'));
    expect(node.fontName?.family).toBe('Arial');
    // One cached glyph per character, spaces included.
    expect(node.derivedTextData?.glyphs?.length).toBe('AirPods Pro 3rd Gen'.length);
    expect(copy.text).toMatchObject({ texts: 1, cached: 1, native: 0, missingGlyphs: [] });
  });

  it('keeps "Shop Now ➔" visible when only the arrow has no outline', async () => {
    const { node, copy } = await pastedText(docWithText('Shop Now \u2794'));
    expect(node.textData?.characters).toBe('Shop Now \u2794');
    // Every character, with an empty slot for the arrow.
    expect(node.derivedTextData?.glyphs?.length).toBe(10);
    expect(copy.text?.missingGlyphs).toEqual(['\u2794']);
  });

  it('gives Bangla a font Figma can shape and keeps the source text and offsets', async () => {
    const source = '\u09ac\u09be\u0982\u09b2\u09be\u09a6\u09c7\u09b6 (Bangladesh)';
    const { node, copy } = await pastedText(docWithText(source));
    expect(node.textData?.characters).toBe(source);
    expect(node.derivedTextData).toBeUndefined();
    expect(node.fontName?.family).toBe('Noto Sans Bengali');
    const families = node.textData?.styleOverrideTable?.map(s => s.fontName?.family);
    expect(families).toContain('Noto Sans Bengali');
    expect(families).toContain('Noto Sans');
    expect(copy.text).toMatchObject({ native: 1, scriptFonts: 1 });
  });

  it('never leaves a layer without cached glyphs in a font Figma may lack (lone danda, combining accent)', async () => {
    for (const value of ['\u0964', 'Cafe\u0301']) {
      const { node } = await pastedText(docWithText(value));
      expect(node.derivedTextData).toBeUndefined();
      expect(node.fontName?.family).toMatch(/^Noto Sans/);
      expect(node.textData?.characters).toBe(value);
    }
  });

  it('splits only the script run and leaves Figma-hosted Latin fonts alone', () => {
    const node = {
      ...makeMinimalValidDoc().root, type: 'TEXT', text: 'Roboto \u0939\u093f\u0928\u094d\u0926\u0940',
      typography: { ...typo, fontFamily: 'Roboto', fontFaceId: undefined },
    } as DesignNode;
    const runs = withScriptFonts(node).textRuns!;
    expect(runs.map(r => [r.start, r.end, r.typography.fontFamily])).toEqual([
      [0, 7, 'Roboto'], [7, 13, 'Noto Sans Devanagari'],
    ]);
    expect(withScriptFonts({ ...node, text: 'Latin only' })).toEqual({ ...node, text: 'Latin only' });
  });
});

describe('1.8.19 CSS Color 4 colours', () => {
  it('converts lab(), lch(), hwb() and wide-gamut color() to sRGB', () => {
    const hex = (value: string) => {
      const c = parseCssColor(value)!;
      return [c.r, c.g, c.b].map(v => Math.round(v * 255));
    };
    // shadcn/ui buttons: lab(0 0 0) fill, lab(98.26 0 0) text.
    expect(hex('lab(0 0 0)')).toEqual([0, 0, 0]);
    expect(hex('lab(98.26 0 0)')).toEqual([250, 250, 250]);
    expect(hex('lab(54.29 80.8 69.89)')).toEqual([255, 0, 0]);
    expect(hex('lch(54.29 106.84 40.85)')).toEqual([255, 0, 0]);
    expect(hex('hwb(120 10% 20%)')).toEqual([26, 204, 26]);
    expect(hex('color(display-p3 1 1 1)')).toEqual([255, 255, 255]);
    expect(parseCssColor('lab(50% 40% -20% / 50%)')?.a).toBe(0.5);
  });
});

describe('1.8.19 generated content', () => {
  it('draws native <q> marks with nesting and custom quotes', () => {
    expect(parsePseudoContent('open-quote', { depth: 0 })).toBe('\u201c');
    expect(parsePseudoContent('close-quote', { depth: 1 })).toBe('\u201d');
    expect(parsePseudoContent('open-quote', { depth: 1 })).toBe('\u2018');
    expect(parsePseudoContent('open-quote', { quotes: '"«" "»"' })).toBe('«');
    expect(parsePseudoContent('open-quote', { lang: 'de' })).toBe('\u201e');
    expect(parsePseudoContent('"(" attr(data-n) ")"', { attr: () => '3' })).toBe('(3)');
    expect(parsePseudoContent('counter(item)')).toBeNull();
  });
});

describe('1.8.19 measured line breaks', () => {
  it('lists Chrome line ranges with the next word for a greedy-wrap check', () => {
    const text = 'Can I use Cal.com for free forever?';
    // Line 2 starts at "for".
    expect(measuredBreaks([{ start: 0 }, { start: 18 }], text)).toEqual([
      { start: 0, visibleEnd: 17, nextWordEnd: 21 },
      { start: 18, visibleEnd: text.length },
    ]);
    expect(measuredBreaks([{ start: 0 }], text)).toBeUndefined();
    expect(measuredBreaks([{ start: 0 }, { start: 99 }], text)).toBeUndefined();
  });
});

function raw(id: string, overrides: Partial<RawElementNode>, geometry: Partial<RawElementNode['geometry']> = {}): RawElementNode {
  const base = makeRawBase(id);
  return { ...base, ...overrides, geometry: { ...base.geometry, ...geometry } };
}

function makeRawBase(id: string): RawElementNode {
  const none = { width: 0, style: 'none', color: 'transparent' };
  return {
    id, tag: 'div', classNames: [], children: [],
    geometry: {
      x: 0, y: 0, width: 100, height: 100, top: 0, right: 100, bottom: 100, left: 0,
      margin: { top: 0, right: 0, bottom: 0, left: 0 }, padding: { top: 0, right: 0, bottom: 0, left: 0 },
      boxSizing: 'border-box', position: 'static', zIndex: 'auto', transform: 'none',
    },
    typography: {
      fontFamily: 'Inter', fontSize: 16, fontWeight: '400', fontStyle: 'normal', lineHeight: '24px',
      letterSpacing: 'normal', textAlign: 'left', textTransform: 'none', textDecoration: 'none',
      color: 'rgb(0, 0, 0)', whiteSpace: 'normal', wordBreak: 'normal',
    },
    visual: {
      backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none', backgroundSize: 'auto',
      backgroundPosition: '0% 0%', backgroundRepeat: 'repeat', opacity: 1,
      borderTop: none, borderRight: none, borderBottom: none, borderLeft: none,
      borderRadius: { topLeft: 0, topRight: 0, bottomRight: 0, bottomLeft: 0 },
      boxShadow: 'none', outline: 'none', overflowX: 'visible', overflowY: 'visible', visibility: 'visible',
      mixBlendMode: 'normal', filter: 'none', backdropFilter: 'none', clipPath: 'none',
    },
    layout: {
      display: 'block', flexDirection: 'row', flexWrap: 'nowrap', justifyContent: 'normal', alignItems: 'normal',
      alignSelf: 'auto', flexGrow: 0, flexShrink: 1, rowGap: 0, columnGap: 0,
      gridTemplateColumns: 'none', gridTemplateRows: 'none', gridAutoFlow: 'row',
    },
  } as RawElementNode;
}

function convert(root: RawElementNode) {
  const doc = makeMinimalValidDoc();
  return convertCaptureToDesign({
    captureVersion: '1.0.0', capturedAt: new Date().toISOString(), url: 'https://example.com',
    domain: 'example.com', title: 'Fixture', mode: 'full-page',
    viewport: { preset: 'desktop', width: 390, height: 844, devicePixelRatio: 1, simulated: false },
    pageDimensions: { width: 390, height: 4000, originX: 0, originY: 0 },
    options: DEFAULT_CAPTURE_OPTIONS, root, assets: {}, fontsDetected: [], warnings: [],
    stats: { ...doc.stats, totalElements: 1, textNodes: 1, imageNodes: 0, svgNodes: 0, unsupportedElements: 0,
      missingAssets: 0, embeddedAssets: 0, durationMs: 1, truncated: false } as never,
  }).root;
}

const find = (node: DesignNode, id: string): DesignNode | undefined =>
  node.id === id ? node : node.children.map(c => find(c, id)).find(Boolean);

describe('1.8.19 converter geometry', () => {
  it('places a paragraph beside a float where its text starts (Bangla Wikipedia, 390px)', () => {
    const text = (id: string, y: number, value: string) => raw(id, { tag: '#text', isTextLeaf: true, text: value,
      layout: { ...makeRawBase(id).layout, display: 'inline' } }, { x: 16, y, width: 358, height: 24 });
    const link = raw('a', { tag: 'a', href: 'https://bn.wikipedia.org/', layout: { ...makeRawBase('a').layout, display: 'inline' },
      children: [text('a-t', 2638, '\u09ac\u09be\u0982\u09b2\u09be')] }, { x: 16, y: 2638, width: 60, height: 24 });
    const p = raw('p', { tag: 'p', children: [text('t1', 2638, 'Bangladesh'), link, text('t2', 2662, 'is a country.')] },
      { x: 16, y: 278, width: 358, height: 2408 });
    const root = raw('root', { tag: 'body', children: [p] }, { width: 390, height: 4000 });
    const out = find(convert(root), 'p')!;
    expect(out.type).toBe('TEXT');
    expect(out.y).toBe(2638);
    expect(out.height).toBe(48);
  });

  it('keeps an icon SVG background, radius and padding as a frame around the drawing', () => {
    const svg = raw('svg', {
      tag: 'svg', media: { kind: 'svg', svgMarkup: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg>' },
      visual: { ...makeRawBase('svg').visual, backgroundColor: 'rgb(255, 255, 255)',
        borderRadius: { topLeft: 18, topRight: 18, bottomRight: 18, bottomLeft: 18 } },
    }, { x: 300, y: 20, width: 36, height: 36, padding: { top: 9, right: 9, bottom: 9, left: 9 } });
    const root = raw('root', { tag: 'body', children: [svg] }, { width: 390, height: 100 });
    const box = find(convert(root), 'svg-box')!;
    expect(box.type).toBe('FRAME');
    expect(box.fills[0]).toMatchObject({ type: 'SOLID' });
    expect(box.cornerRadius.topLeft).toBe(18);
    expect(box.children[0]).toMatchObject({ type: 'VECTOR', x: 9, y: 9, width: 18, height: 18, fills: [] });
  });
});

describe('1.8.19 list markers', () => {
  it('writes bullets and numbers as browsers draw them', async () => {
    const { listMarkerText } = await import('../apps/chrome-extension/src/capture/domTraversal.js');
    expect(listMarkerText('disc', 1)).toBe('\u2022 ');
    expect(listMarkerText('decimal', 3)).toBe('3. ');
    expect(listMarkerText('decimal-leading-zero', 7)).toBe('07. ');
    expect(listMarkerText('lower-alpha', 28)).toBe('ab. ');
    expect(listMarkerText('upper-roman', 14)).toBe('XIV. ');
    expect(listMarkerText('"\u2713 "', 1)).toBe('\u2713 ');
    expect(listMarkerText('none', 1)).toBeUndefined();
  });
});

describe('1.8.20 form placeholders', () => {
  const field = (overrides: Partial<RawElementNode>) => raw('email', {
    tag: 'input', inputType: 'email', placeholder: 'Enter your email address',
    typography: { ...makeRawBase('email').typography, color: 'rgb(255, 255, 255)' }, ...overrides,
  }, { x: 20, y: 20, width: 300, height: 48, padding: { top: 12, right: 16, bottom: 12, left: 16 } });
  const label = (input: RawElementNode) =>
    find(convert(raw('root', { tag: 'body', children: [input] }, { width: 390, height: 100 })), 'email-label');

  it('draws a placeholder in its ::placeholder colour, not the typed-text colour (Coralcase newsletter)', () => {
    const text = label(field({ placeholderStyle: { color: 'rgb(117, 117, 117)', opacity: 0.5 } }))!;
    expect(text.text).toBe('Enter your email address');
    const fill = text.fills[0] as { color: { r: number; a: number } };
    expect(Math.round(fill.color.r * 255)).toBe(117);
    expect(fill.color.a).toBe(0.5);
  });

  it('leaves out a placeholder the capture found hidden behind a floating label', () => {
    // The capture drops a placeholder Chrome does not paint (::placeholder
    // opacity 0 or transparent, or a filled field), so none reaches the converter.
    expect(label(field({ placeholder: undefined }))).toBeUndefined();
    expect(label(field({ text: 'me@example.com' }))!.text).toBe('me@example.com');
  });
});

describe('1.8.20 hover pseudo-elements', () => {
  it('drops an underline kept at scaleX(0) until hover and applies a painted scale', async () => {
    const { pseudoPaint } = await import('../apps/chrome-extension/src/capture/domTraversal.js');
    const style = (transform: string, extra: Partial<CSSStyleDeclaration> = {}) =>
      ({ transform, transformOrigin: '0px 0.75px', scale: 'none', translate: 'none', ...extra }) as CSSStyleDeclaration;
    // Woof Island's nav links: ::after { transform: scaleX(0) } until :hover.
    expect(pseudoPaint(style('matrix(0, 0, 0, 1, 0, 0)')).hidden).toBe(true);
    expect(pseudoPaint(style('none', { scale: '0 1' })).hidden).toBe(true);
    expect(pseudoPaint(style('matrix3d(1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1)')).hidden).toBe(true);
    expect(pseudoPaint(style('none'))).toMatchObject({ hidden: false, sx: 1, sy: 1, tx: 0, ty: 0 });
    expect(pseudoPaint(style('matrix(0.5, 0, 0, 1, -4, 2)', { transformOrigin: '50px 1px' })))
      .toMatchObject({ hidden: false, sx: 0.5, sy: 1, tx: -4, ty: 2, ox: 50, turned: false });
    expect(pseudoPaint(style('none', { translate: '-50% -50%' }))).toMatchObject({ hidden: false, shareX: -0.5, shareY: -0.5 });
    expect(pseudoPaint(style('matrix(0.7071, 0.7071, -0.7071, 0.7071, 0, 0)'))).toMatchObject({ hidden: false, turned: true });
  });
});

describe('1.8.21 carousels show every card', () => {
  const box = (id: string, x: number, width: number, children: DesignNode[], extra: Partial<DesignNode> = {}): DesignNode => ({
    ...makeMinimalValidDoc().root, id, name: id, x, y: 0, width, height: 300, clipping: false, layoutMode: 'NONE',
    fills: [], children, ...extra,
  } as DesignNode);
  const card = (id: string, x: number, text = id, classes: string[] = []) =>
    box(id, x, 400, [{ ...box(`${id}-t`, 20, 200, []), type: 'TEXT', text, height: 40 } as DesignNode],
      { metadata: { sourceClasses: classes } });
  const slider = (cards: DesignNode[]) => {
    const track = box('track', 0, 1000, cards, { layoutMode: 'HORIZONTAL' });
    const viewport = box('viewport', 0, 1000, [track], { clipping: true });
    const section = box('section', 100, 1000, [viewport], { clipping: true });
    return { root: box('root', 0, 1200, [section]), section, viewport, track };
  };

  it('unclips a slider and every ancestor that would cut its row off (sauna site)', () => {
    const page = slider(['a', 'b', 'c', 'd'].map((id, n) => card(id, n * 420)));
    expect(revealCarousels(page.root)).toBe(1);
    expect([page.viewport.clipping, page.section.clipping]).toEqual([false, false]);
    expect(page.track.children.map(c => c.x)).toEqual([0, 420, 840, 1260]);
    expect(page.track.layoutMode).toBe('HORIZONTAL');
  });

  it('keeps a marquee that only repeats what already shows (Docker footer wordmark)', () => {
    const page = slider([-840, -420, 0, 420].map((x, n) => card(`m${n}`, x, 'docker')));
    expect(revealCarousels(page.root)).toBe(0);
    expect(page.viewport.clipping).toBe(true);
    expect(page.track.children).toHaveLength(4);
  });

  it('1.8.29 keeps a marquee whole, with its filled and outlined twins', () => {
    const outlined = (id: string, x: number, text: string) => {
      const item = card(id, x, text);
      item.children[0]!.strokes = [{ color: { r: 1, g: 0, b: 0, a: 1 }, weight: 1, align: 'CENTER' }];
      return item;
    };
    const twins = (from: number, classes: string[] = []) => ['a', 'b'].flatMap((text, n) => [
      card(`${text}${from}`, from + n * 840, text, classes), outlined(`${text}${from}-o`, from + n * 840 + 420, text)]);
    const marquee = slider([...twins(-420), ...twins(1260)]);
    expect(revealCarousels(marquee.root)).toBe(0);
    expect(marquee.track.children).toHaveLength(8);
    // A slider library's copy that shows stays as well, or the row has a hole.
    const looped = slider([card('copy', 0, 'c', ['slick-cloned']), card('a', 420, 'a'), card('b', 840, 'b'), card('c', 1260, 'c')]);
    expect(revealCarousels(looped.root)).toBe(1);
    expect(looped.track.children.map(c => c.id)).toEqual(['copy', 'a', 'b']);
  });

  it('drops loop copies and moves cards scrolled past on the left after the last one', () => {
    const page = slider([
      card('clone', -420, 'c', ['swiper-slide-duplicate']),
      card('seen', -420 * 2, 'z'),
      card('a', 0, 'a'), card('b', 420, 'b'), card('c', 840, 'c'),
    ]);
    expect(revealCarousels(page.root)).toBe(1);
    expect(page.track.children.map(c => [c.id, c.x])).toEqual([['seen', 1260], ['a', 0], ['b', 420], ['c', 840]]);
    expect(page.track.layoutMode).toBe('NONE');
  });

  it('leaves an ordinary cropped picture clipped', () => {
    const photo = box('photo', -200, 1400, []);
    const frame = box('frame', 0, 1000, [photo], { clipping: true });
    expect(revealCarousels(box('root', 0, 1200, [frame]))).toBe(0);
    expect(frame.clipping).toBe(true);
  });
});

describe('1.8.21 video frames', () => {
  it('captures a playing video from its own frame, not its thumbnail poster', async () => {
    const { showsFrames } = await import('../apps/chrome-extension/src/capture/videoFrames.js');
    const video = (props: Partial<HTMLVideoElement>) =>
      ({ poster: '', played: { length: 0 }, currentTime: 0, autoplay: false, ...props }) as HTMLVideoElement;
    // The sauna site's hero: 1080p, autoplaying, with a "_small" thumbnail poster.
    expect(showsFrames(video({ poster: 'thumb_small.jpg', autoplay: true }))).toBe(true);
    expect(showsFrames(video({ poster: 'thumb.jpg', currentTime: 8 }))).toBe(true);
    expect(showsFrames(video({ poster: 'thumb.jpg', played: { length: 1 } as TimeRanges }))).toBe(true);
    // Not started yet: the page shows the poster, and so does the capture.
    expect(showsFrames(video({ poster: 'thumb.jpg' }))).toBe(false);
    expect(showsFrames(video({}))).toBe(true);
  });
});
