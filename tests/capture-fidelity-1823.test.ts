// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import type { DesignNode } from '@web2figma/shared-schema';
import { convertCaptureToDesign, parseSingleCssGradient, revealCarousels } from '@web2figma/converter';
import { placeImageLayer } from '../packages/converter/src/backgroundLayers.js';
import { DEFAULT_CAPTURE_OPTIONS, type RawElementNode } from '@web2figma/shared-schema';
import { mapVisualStyles } from '../packages/converter/src/styleMapper.js';
import { blockPseudoOrigin } from '../apps/chrome-extension/src/capture/domTraversal.js';
import { recordScrollColors, settleScrollColors, type ScrollColors } from '../apps/chrome-extension/src/capture/scrollColors.js';
import { textOutlines } from '../apps/chrome-extension/scripts/textOutlines.mjs';
import { makeMinimalValidDoc } from './fixtures/design.js';

const none = { width: 0, style: 'none', color: 'transparent' };
const background = (visual: Record<string, string>, asset = { width: 160, height: 62 }) => mapVisualStyles({
  id: 'a', tag: 'div', classNames: [], children: [], backgroundAssetId: 'bg', backgroundAssetIds: ['bg', 'bg'],
  geometry: { width: 1905, height: 353, transform: 'none' }, typography: {}, layout: {},
  visual: { backgroundColor: 'rgb(243, 243, 242)', opacity: 1, boxShadow: 'none', filter: 'none', backdropFilter: 'none',
    clipPath: 'none', mixBlendMode: 'normal', overflowX: 'visible', overflowY: 'visible', outline: 'none',
    borderTop: none, borderRight: none, borderBottom: none, borderLeft: none,
    borderRadius: { topLeft: 0, topRight: 0, bottomRight: 0, bottomLeft: 0 },
    backgroundSize: 'auto', backgroundPosition: '0% 0%', backgroundRepeat: 'repeat', ...visual },
} as unknown as RawElementNode, DEFAULT_CAPTURE_OPTIONS, [], { bg: { id: 'bg', mimeType: 'image/png', ...asset } } as never);

describe('1.8.23 background images keep their CSS size and position', () => {
  it('draws two corner patterns, not one stretched over the banner (Terminix SAVE $50)', () => {
    const { fills, backgroundStrips } = background({
      backgroundImage: 'url("d.png"), url("d.png")', backgroundSize: '220px, 220px',
      backgroundPosition: '-80px -34px, 71% 100%', backgroundRepeat: 'no-repeat, no-repeat' });
    expect(fills.map(f => f.type)).toEqual(['SOLID']);
    expect(backgroundStrips).toHaveLength(2);
    expect(backgroundStrips![0]).toMatchObject({ width: 220, height: 85.25, x: 0.71 * (1905 - 220) });
    expect(backgroundStrips![0]!.clip).toBeUndefined();
    expect(backgroundStrips![1]).toMatchObject({ x: -80, y: -34, clip: { x: 0, y: 0, width: 1905, height: 353 } });
  });

  it('keeps an overlay gradient above a placed image', () => {
    const { fills, backgroundStrips } = background({
      backgroundImage: 'linear-gradient(rgba(0, 0, 0, 0.5), rgba(0, 0, 0, 0.5)), url("d.png")',
      backgroundSize: 'auto', backgroundPosition: '50% 50%', backgroundRepeat: 'no-repeat' });
    expect(fills.map(f => f.type)).toEqual(['SOLID']);
    expect(backgroundStrips!.map(s => s.paint.type)).toEqual(['IMAGE', 'GRADIENT_LINEAR']);
  });

  it('leaves cover alone, tiles at the CSS tile size, and shows a larger image once', () => {
    const cover = background({ backgroundImage: 'url("d.png")', backgroundSize: 'cover', backgroundRepeat: 'no-repeat' });
    expect(cover.fills[1]).toMatchObject({ type: 'IMAGE', scaleMode: 'FILL' });
    const tiled = background({ backgroundImage: 'url("d.png")', backgroundSize: '40px' });
    expect(tiled.fills[1]).toMatchObject({ scaleMode: 'TILE', scalingFactor: 0.25 });
    expect(placeImageLayer('auto', '50% 50%', 'repeat', 1000, 400, { width: 2000, height: 800 }))
      .toEqual({ x: -500, y: -200, width: 2000, height: 800 });
    expect(placeImageLayer('auto', '0% 0%', 'no-repeat', 1000, 400, undefined)).toBeUndefined();
  });
});

describe('1.8.23 gradient stops', () => {
  const stops = (css: string, box?: { width: number; height: number }) =>
    parseSingleCssGradient(css, box)!.gradientStops;

  it('keeps a hard edge when a stop is placed before the previous one (Terminix green band)', () => {
    const result = stops('linear-gradient(0deg, rgb(255, 255, 255) 30%, rgba(0, 0, 0, 0) 0px)', { width: 1905, height: 550 });
    expect(result.map(s => s.position)).toEqual([0.3, 0.3]);
    expect(result[1]!.color.a).toBe(0);
  });

  it('measures px and calc() stops along the gradient line', () => {
    expect(stops('linear-gradient(rgb(255, 0, 0) 50px, rgb(0, 0, 255) calc(100% - 20px))', { width: 10, height: 200 })
      .map(s => s.position)).toEqual([0.25, 0.9]);
  });

  it('cuts a gradient that runs past the box instead of squeezing it', () => {
    const result = stops('linear-gradient(90deg, rgb(255, 0, 0) 0%, rgb(0, 0, 255) 200%)');
    expect(result.map(s => s.position)).toEqual([0, 1]);
    expect(result[1]!.color).toMatchObject({ r: 0.5, b: 0.5 });
  });

  it('fades to transparent in the same colour, not through black', () => {
    expect(stops('linear-gradient(rgb(255, 255, 255), rgba(0, 0, 0, 0))')[1]!.color).toEqual({ r: 1, g: 1, b: 1, a: 0 });
  });
});

describe('1.8.23 sliders keep their height crop', () => {
  const box = (id: string, rect: number[], children: DesignNode[] = [], clipping = false) => ({
    ...makeMinimalValidDoc().root, id, name: id, x: rect[0], y: rect[1], width: rect[2], height: rect[3],
    layoutMode: 'NONE', fills: [], children, clipping,
  } as DesignNode);

  it('crops a tall photo to its slide when the slider is opened (Terminix seasons)', () => {
    const slides = [0, 1, 2].map(n => box(`s${n}`, [n * 1000, 0, 1000, 378],
      [{ ...box(`p${n}`, [0, n === 2 ? 0 : -215, 1000, n === 2 ? 300 : 594]), text: `${n}` } as DesignNode]));
    const viewport = box('viewport', [0, 0, 1000, 380], [box('track', [0, 0, 3000, 380], slides)], true);
    expect(revealCarousels(box('root', [0, 0, 1000, 900], [viewport]))).toBe(1);
    expect(viewport.clipping).toBe(false);
    expect(slides.map(s => s.clipping)).toEqual([true, true, false]);
  });
});

describe('1.8.23 symbols missing from the web font', () => {
  it('has an outline for rating stars, ticks and arrows', async () => {
    const plugin = textOutlines();
    const code = await plugin.load(plugin.resolveId('virtual:figmafy-outlines')!);
    const faces = JSON.parse(code!.replace('export default ', '')) as Record<string, Record<string, unknown>>;
    for (const char of '★☆✓✔✕✖→←●■▶◀▲▼') expect(faces['400']![char], char).toBeDefined();
  });
});

describe('1.8.23 block pseudo-elements beside text', () => {
  const css = (o: object) => ({ paddingTop: '0px', paddingBottom: '0px', paddingLeft: '0px', borderTopWidth: '0px',
    borderBottomWidth: '0px', borderLeftWidth: '0px', display: 'block', position: 'static', overflowY: 'visible',
    float: 'none', ...o }) as unknown as CSSStyleDeclaration;
  const bar = css({ marginTop: '20px', marginBottom: '20px', marginLeft: '144px' });
  const host = document.createElement('div');
  host.innerHTML = '<p>Text</p>';
  document.body.append(host);
  const p = host.firstElementChild!;

  it('puts a centred bar above the paragraph, not over its words (Terminix steps)', () => {
    host.style.display = 'grid';
    expect(blockPseudoOrigin(p, 'before', new DOMRect(110, 3939, 538, 123), css({ paddingLeft: '20px' }), bar, 11))
      .toEqual({ left: 274, top: 3959 });
  });

  it('puts a heading rule at the bottom and lets an edge margin collapse', () => {
    host.style.display = 'block';
    expect(blockPseudoOrigin(p, 'after', new DOMRect(0, 100, 500, 60), css({}), bar, 4)).toEqual({ left: 144, top: 156 });
    expect(blockPseudoOrigin(p, 'after', new DOMRect(0, 100, 500, 60), css({ paddingBottom: '8px' }), bar, 4).top).toBe(128);
  });
});

describe('1.8.23 padded text in Auto Layout', () => {
  it('keeps the left padding of a review date in a flex column (Terminix reviews)', () => {
    const visual = { backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none', backgroundSize: 'auto',
      backgroundPosition: '0% 0%', backgroundRepeat: 'repeat', opacity: 1, borderTop: none, borderRight: none,
      borderBottom: none, borderLeft: none, borderRadius: { topLeft: 0, topRight: 0, bottomRight: 0, bottomLeft: 0 },
      boxShadow: 'none', outline: 'none', overflowX: 'visible', overflowY: 'visible', visibility: 'visible',
      mixBlendMode: 'normal', filter: 'none', backdropFilter: 'none', clipPath: 'none' };
    const zero = { top: 0, right: 0, bottom: 0, left: 0 };
    const el = (id: string, y: number, height: number, padding: object, display: string, more: object) => ({
      id, tag: 'p', classNames: [], children: [], visual,
      geometry: { x: 0, y, width: 477, height, top: y, left: 0, right: 477, bottom: y + height, margin: zero,
        padding: { ...zero, ...padding }, boxSizing: 'border-box', position: 'static', zIndex: 'auto', transform: 'none' },
      typography: { fontFamily: 'Inter', fontSize: 14, fontWeight: '400', fontStyle: 'normal', lineHeight: '21px',
        letterSpacing: 'normal', textAlign: 'left', textTransform: 'none', textDecoration: 'none',
        color: 'rgb(0, 0, 0)', whiteSpace: 'normal', wordBreak: 'normal' },
      layout: { display, flexDirection: 'column', flexWrap: 'nowrap', justifyContent: 'normal', alignItems: 'normal',
        alignSelf: 'auto', flexGrow: 0, flexShrink: 1, rowGap: 0, columnGap: 0, gridTemplateColumns: 'none',
        gridTemplateRows: 'none', gridAutoFlow: 'row' }, ...more }) as unknown as RawElementNode;
    const root = el('root', 0, 81, {}, 'flex', { tag: 'body', children: [
      el('copy', 0, 40, {}, 'block', { text: 'Great service' }),
      el('date', 40, 41, { bottom: 20, left: 20 }, 'block', { text: '3 months ago' }),
    ] });
    const doc = makeMinimalValidDoc();
    const out = convertCaptureToDesign({ captureVersion: '1.0.0', capturedAt: '', url: 'https://example.com',
      domain: 'example.com', title: '', mode: 'full-page', viewport: doc.metadata.viewport,
      pageDimensions: { width: 477, height: 81, originX: 0, originY: 0 }, options: DEFAULT_CAPTURE_OPTIONS, root,
      assets: {}, fontsDetected: [], warnings: [], stats: { ...doc.stats } } as never).root;
    expect(out.layoutMode).toBe('VERTICAL');
    expect(out.children.map(c => c.type)).toEqual(['TEXT', 'FRAME']);
    expect(out.children[1]).toMatchObject({ y: 40, width: 477, height: 41 });
    expect(out.children[1]!.children[0]).toMatchObject({ text: '3 months ago', x: 20, y: 0, width: 457, height: 21 });
  });
});

describe('1.8.23 scroll-coloured text', () => {
  it('keeps letters that were already dark when a scroll step first met them (Mews)', () => {
    const letter = document.createElement('span');
    const menu = document.createElement('span');
    const header = document.createElement('header');
    header.style.position = 'fixed';
    header.append(menu);
    document.body.append(letter, header);
    const at = (el: Element, top: number) => { el.getBoundingClientRect = () => new DOMRect(0, top, 10, 20); };
    letter.style.color = menu.style.color = 'rgb(0, 0, 0)';
    at(letter, 300); at(menu, 10);
    const seen: ScrollColors = new Map();
    recordScrollColors(seen, 800);
    letter.style.color = menu.style.color = 'rgb(223, 223, 223)';
    const undo = settleScrollColors(seen)!;
    // jsdom does not rank !important over inline styles, so read the rule itself.
    expect(document.head.lastElementChild!.textContent).toBe('[data-web2figma-scroll-color="0"]{color:rgb(0, 0, 0) !important}');
    expect([letter, menu].map(el => el.hasAttribute('data-web2figma-scroll-color'))).toEqual([true, false]);
    undo();
    expect(letter.hasAttribute('data-web2figma-scroll-color')).toBe(false);
  });
});
