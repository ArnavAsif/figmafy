// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DesignNode, GradientPaint } from '@web2figma/shared-schema';
import { clipFromShapes, filterLayerColors, filterSvgColors, mapTypography, parseColorFilter, parseCssClipPath, placeOverlays, sortByVisualStackingOrder, revealCarousels } from '@web2figma/converter';
import { casedText, textTokens } from '../apps/chrome-extension/src/utils/textTokens.js';
import { parseSingleCssGradient } from '../packages/converter/src/colorParser.js';
import { peakOpacity, recoverScrollPoses } from '../apps/chrome-extension/src/capture/captureState.js';
import { recordArrived, waitingStops, watchHidden } from '../apps/chrome-extension/src/capture/fullPageCapture.js';
import { extractTypography, inheritedDecoration } from '../apps/chrome-extension/src/capture/styleExtractor.js';
import { clipShapesOf, passRingOn, readGradientMask } from '../apps/chrome-extension/src/capture/cssMask.js';
import { unlockScroll } from '../apps/chrome-extension/src/capture/fullPageCapture.js';
import { flexPseudoOrigin } from '../apps/chrome-extension/src/capture/domTraversal.js';
import { deepQuery, pageElement } from '../apps/chrome-extension/src/utils/deepQuery.js';
import { readMaskIcon } from '../apps/chrome-extension/src/capture/maskIcons.js';
import { createGlyphWriter } from '../apps/chrome-extension/src/export/textGlyphs.js';

const size = { width: 400, height: 200 };
const parse = (css: string, box = size) => parseSingleCssGradient(css, box) as GradientPaint;

/** Where a point of the box falls in Figma's gradient space. */
function inGradient({ gradientTransform: [a, b] }: GradientPaint, x: number, y: number, box = size): [number, number] {
  const u = x / box.width, v = y / box.height;
  return [a[0] * u + a[1] * v + a[2], b[0] * u + b[1] * v + b[2]];
}
const along = (paint: GradientPaint, x: number, y: number) => inGradient(paint, x, y)[0];
const reach = (paint: GradientPaint, x: number, y: number) => {
  const [gx, gy] = inGradient(paint, x, y);
  return 2 * Math.hypot(gx - 0.5, gy - 0.5);
};

afterEach(() => { document.body.innerHTML = ''; vi.restoreAllMocks(); });

describe('gradient geometry', () => {
  it('puts a radial gradient where CSS says', () => {
    const paint = parse('radial-gradient(circle at 25% 50%, red, blue)');
    expect(reach(paint, 100, 100)).toBeCloseTo(0, 3);
    // farthest-corner: the far corners get the last colour.
    expect(reach(paint, 400, 0)).toBeCloseTo(1, 3);
  });

  it('reads sizes, sides and keyword order', () => {
    expect(reach(parse('radial-gradient(100px 50px at 100px 60px, red, blue)'), 200, 60)).toBeCloseTo(1, 3);
    expect(reach(parse('radial-gradient(100px 50px at 100px 60px, red, blue)'), 100, 110)).toBeCloseTo(1, 3);
    expect(reach(parse('radial-gradient(circle closest-side, red, blue)'), 200, 0)).toBeCloseTo(1, 3);
    expect(reach(parse('radial-gradient(at top left, red, blue)'), 0, 0)).toBeCloseTo(0, 3);
    expect(reach(parse('radial-gradient(red, blue)'), 400, 200)).toBeCloseTo(1, 3);
  });

  it('keeps an rgb() first colour and px stops', () => {
    const plain = parse('radial-gradient(rgb(255, 0, 0), rgba(0, 0, 0, 0))');
    expect(plain.gradientStops[0]!.color).toMatchObject({ r: 1, g: 0, b: 0, a: 1 });
    expect(parse('radial-gradient(circle 100px at center, red 0px, blue 50px)').gradientStops[1]!.position).toBeCloseTo(0.5, 3);
  });

  it('runs a slanted linear gradient from corner to corner', () => {
    const paint = parse('linear-gradient(135deg, red, blue)');
    expect(along(paint, 0, 0)).toBeCloseTo(0, 3);
    expect(along(paint, 400, 200)).toBeCloseTo(1, 3);
    // 135deg crosses the middle colour at a right angle, also in a wide box.
    expect(along(paint, 250, 50)).toBeCloseTo(0.5, 3);
    const corner = parse('linear-gradient(to bottom right, red, blue)');
    expect(along(corner, 400, 0)).toBeCloseTo(0.5, 3);
    expect(along(corner, 0, 200)).toBeCloseTo(0.5, 3);
  });

  it('ignores the colour space Tailwind 4 writes', () => {
    const up = parse('linear-gradient(to top in oklab, rgb(0, 10, 30) 0%, rgba(0, 0, 0, 0) 100%)');
    expect(along(up, 200, 200)).toBeCloseTo(0, 3);
    expect(along(up, 200, 0)).toBeCloseTo(1, 3);
    expect(parse('linear-gradient(in oklch longer hue, red, blue)').gradientStops).toHaveLength(2);
    expect(reach(parse('radial-gradient(circle at 0px 0px in oklab, red, blue)'), 0, 0)).toBeCloseTo(0, 3);
    expect(parse('linear-gradient(to right in oklab, oklch(0.7 0.1 200) 0%, oklab(0.5 0.1 0.1 / 0.5) 100%)').gradientStops).toHaveLength(2);
  });

  it('turns a conic gradient around its own centre', () => {
    const paint = parse('conic-gradient(from 0deg at 100px 50px, red, blue)');
    const [x, y] = inGradient(paint, 100, 50);
    expect([x, y]).toEqual([expect.closeTo(0.5, 3), expect.closeTo(0.5, 3)]);
    // CSS starts at 12 o'clock and turns clockwise; Figma starts at 3 o'clock.
    const up = inGradient(paint, 100, 0);
    expect(up[0]).toBeGreaterThan(0.5);
    expect(up[1]).toBeCloseTo(0.5, 3);
    expect(inGradient(paint, 150, 50)[1]).toBeGreaterThan(0.5);
  });
});

function place(el: Element, left: number, top: number, width: number, height: number): void {
  const rect = { x: left, y: top, left, top, width, height, right: left + width, bottom: top + height };
  Object.defineProperty(el, 'getBoundingClientRect', { configurable: true, value: () => rect });
}

describe('content that waits for the scroll', () => {
  it('remembers what appears by a class or attribute, but not the slides of a crossfade', () => {
    document.body.innerHTML = '<div><img id="photo" style="opacity:0"></div><div><p id="a" style="opacity:0"></p><p id="b" style="opacity:0"></p></div>';
    const [photo, a, b] = ['photo', 'a', 'b'].map(id => document.getElementById(id)!) as [HTMLElement, HTMLElement, HTMLElement];
    place(photo, 0, 100, 200, 200);
    place(a, 0, 400, 200, 50);
    place(b, 0, 400, 200, 50);
    const waiting = new Set<HTMLElement>(), revealed = new Set<HTMLElement>();
    watchHidden(waiting);
    expect(waiting.size).toBe(3);
    photo.style.opacity = a.style.opacity = '1';
    recordArrived(waiting, revealed, 800);
    expect([...revealed]).toEqual([photo]);
    expect(waiting.has(b)).toBe(true);
  });

  it('goes back for a card that shows only when all of it is on screen (Shopify)', () => {
    document.body.innerHTML = '<div><div id="card" style="opacity:0"><i id="in" style="opacity:0"></i></div></div><div><div id="menu" role="menu" style="opacity:0"></div></div>';
    place(document.getElementById('card')!, 0, 2000, 300, 400);
    place(document.getElementById('in')!, 0, 2000, 300, 400);
    place(document.getElementById('menu')!, 0, 5000, 300, 400);
    const waiting = new Set<HTMLElement>();
    watchHidden(waiting);
    expect(waitingStops(waiting, 800)).toEqual([1800]);
  });

  it('brings back a section whose fade follows the scroll (Framer)', () => {
    document.body.innerHTML = '<div><div id="card" style="opacity:0.2;transform:translateX(-20px)"></div></div><div><div id="chart" style="opacity:0.6"></div></div>';
    const card = document.getElementById('card')!, chart = document.getElementById('chart')!;
    peakOpacity.set(card, 0.6);
    peakOpacity.set(chart, 0.6);
    const undo = recoverScrollPoses(new Map([[card, 'none'], [chart, 'none']]));
    expect([card.style.opacity, card.style.transform, chart.style.opacity]).toEqual(['1', 'none', '0.6']);
    undo();
    expect([card.style.opacity, card.style.transform]).toEqual(['0.2', 'translateX(-20px)']);
  });
});

describe('icons and links', () => {
  it('reads a mask icon that has an empty second layer', () => {
    const values: Record<string, string> = {
      'mask-image': 'url("data:image/svg+xml,<svg/>"), none', 'mask-size': 'auto, auto', 'mask-position': '50% 50%, 0% 0%',
    };
    const style = { backgroundColor: 'rgb(255, 255, 255)', backgroundImage: 'none', getPropertyValue: (name: string) => values[name] ?? '' };
    expect(readMaskIcon(style as unknown as CSSStyleDeclaration, 18, 18)).toMatchObject({ size: 'auto', position: '50% 50%' });
    values['mask-image'] = 'url("a.svg"), linear-gradient(red, blue)';
    expect(readMaskIcon(style as unknown as CSSStyleDeclaration, 18, 18)).toBeUndefined();
  });

  it('draws the line under a linked word', () => {
    const typography = { fontFamily: 'Inter', fontWeight: 400, fontSize: 16, lineHeightPx: 24, isSingleLine: true };
    const node = { type: 'TEXT', text: 'See apps now', width: 200, height: 24, children: [], fills: [], typography,
      textRuns: [{ start: 4, end: 8, typography: { ...typography, textDecoration: 'UNDERLINE' } }] } as unknown as DesignNode;
    const drawn = createGlyphWriter([])(node, () => ({ fontName: { family: 'Inter', style: 'Regular', postscript: '' } }) as never)!;
    expect(drawn.decorations).toHaveLength(1);
    const { rects: [rule], styleID } = drawn.decorations![0]!;
    const starts = drawn.glyphs.filter(g => g.firstCharacter === 4 || g.firstCharacter === 8).map(g => g.position.x);
    expect(styleID).toBe(1);
    expect(rule!.x).toBeCloseTo(starts[0]!, 3);
    expect(rule!.x + rule!.w).toBeCloseTo(starts[1]!, 3);
    expect(rule!.y).toBeGreaterThan(drawn.baselines[0]!.position.y);
  });
});

describe('text as the page shows it', () => {
  const letters = (text: string, extra = {}) => {
    const typography = { fontFamily: 'Inter', fontWeight: 400, fontSize: 16, lineHeightPx: 24, isSingleLine: true, ...extra };
    const node = { type: 'TEXT', text, width: 300, height: 24, children: [], fills: [], typography } as unknown as DesignNode;
    return (outlines?: Parameters<typeof createGlyphWriter>[1], n = node) =>
      createGlyphWriter([], outlines)(n, () => ({ fontName: { family: 'Inter', style: 'Regular', postscript: '' } }) as never)!;
  };

  it('capitalises words, not the letters after an accent or apostrophe', () => {
    expect(casedText("view all l'été d\u2019or", 'TITLE')).toBe("View All L'été D\u2019or");
    expect(casedText('l', 'TITLE', ' ') + casedText('l', 'TITLE', 'L')).toBe('Ll');
  });

  it('draws a Bangla word with a joiner in it', () => {
    const word = 'র\u200d্যাঙ্কিং';
    expect(textTokens(word)).toHaveLength(1);
    const face = { ' ': { path: 'AA==', advance: 0.3 } };
    const outlines = { f: face, d: { [word]: { path: 'AQ==', advance: 2.2 } } };
    const drawn = letters(word, { fontFaceId: 'f', drawnFaceId: 'd' })(outlines as never);
    expect(drawn.glyphs).toHaveLength(1);
    expect(drawn.glyphs[0]!.advance).toBeCloseTo(2.2, 3);
  });

  it('puts the baseline where the font has it, and raises a footnote mark', () => {
    const at = (extra: object) => letters('a', extra)().glyphs[0]!.position.y;
    expect(at({})).toBeCloseTo(12 + 16 * 0.36, 3);
    expect(at({ baselineRatio: 0.25 })).toBeCloseTo(16, 3);
    const typography = { fontFamily: 'Inter', fontWeight: 400, fontSize: 16, lineHeightPx: 24, isSingleLine: true };
    const node = { type: 'TEXT', text: 'it3', width: 90, height: 24, children: [], fills: [], typography,
      textRuns: [{ start: 0, end: 2, typography }, { start: 2, end: 3, raisePx: 6, typography: { ...typography, fontSize: 10 } }] } as unknown as DesignNode;
    const [first, , mark] = letters('')(undefined, node).glyphs;
    expect(first!.position.y - mark!.position.y).toBeCloseTo(6, 3);
  });

  it('takes the underline of a parent link, but not into a box of its own', () => {
    document.body.innerHTML = '<a style="text-decoration-line:underline"><h3 id="in">Title</h3><b id="own" style="display:inline-block">Tag</b></a>';
    const of = (id: string) => inheritedDecoration(document.getElementById(id)!, el => getComputedStyle(el));
    expect(of('in')?.textDecoration).toContain('underline');
    expect(of('own')).toBeUndefined();
  });

  it('keeps the colour of an underline and drops a see-through one', () => {
    const raw = { ...extractTypography(getComputedStyle(document.body), new Set()), color: 'rgb(0, 0, 0)', textDecoration: 'underline' };
    expect(mapTypography({ ...raw, textDecorationColor: 'rgb(255, 120, 24)', textDecorationThickness: '3px' }))
      .toMatchObject({ textDecoration: 'UNDERLINE', decorationColor: { r: 1 }, decorationThicknessPx: 3 });
    expect(mapTypography({ ...raw, textDecorationColor: 'rgb(0, 0, 0)' })).not.toHaveProperty('decorationColor');
    expect(mapTypography({ ...raw, textDecorationColor: 'rgba(0, 0, 0, 0)' }).textDecoration).toBe('NONE');
  });
});

describe('clip shapes', () => {
  it('reads calc() corners and CSS shape()', () => {
    expect(parseCssClipPath('polygon(0px 0px, 100% 0px, 100% calc(100% - 112px), calc(100% - 112px) 100%, 0px 100%)', 668, 580)?.maskSvg)
      .toContain('points="0,0 668,0 668,468 556,580 0,580"');
    const svg = parseCssClipPath('shape(from 50% 0%, line to 100% 50%, curve to 50% 100% with 100% 100%, smooth by -50% -50%, hline by 10px, arc to 0px 0px of 20px cw large, close)', 200, 100)?.maskSvg;
    expect(svg).toContain('d="M100 0L200 50Q200 100 100 100t-100 -50h10A20 20 0 1 1 0 0Z"');
    expect(parseCssClipPath('shape(from 0px 0px, wiggle to 1px 1px)', 10, 10)).toBeNull();
  });
});

describe('sliders beside other content', () => {
  let next = 0;
  const layer = (x: number, y: number, width: number, height: number, extra = {}): DesignNode => ({
    id: `l${next++}`, type: 'FRAME', name: 'l', x, y, width, height, opacity: 1, fills: [], strokes: [], effects: [],
    clipping: false, layoutMode: 'NONE', children: [], ...extra }) as unknown as DesignNode;
  const slide = (x: number, id: string, naturalWidth = 800) => layer(x, 0, 760, 500, {
    fills: [{ type: 'IMAGE', imageAssetId: id, scaleMode: 'FILL', visible: true, naturalWidth }] });
  const page = (neighbours: DesignNode[], slides: DesignNode[]) => {
    const track = layer(0, 0, 760, 500, { children: slides });
    const box = layer(80, 100, 760, 500, { clipping: true, children: [track] });
    return { root: layer(0, 0, 1440, 900, { children: [box, ...neighbours] }), box, track };
  };

  it('stays closed when its slides would cover the next column (Prothom Alo)', () => {
    const column = layer(870, 100, 450, 500, { children: [layer(0, 0, 450, 400, { type: 'IMAGE' })] });
    const closed = page([column], [slide(0, 'a'), slide(760, 'b'), slide(1520, 'c')]);
    revealCarousels(closed.root);
    expect(closed.box.clipping).toBe(true);
    const open = page([layer(850, 300, 40, 40, { type: 'VECTOR' })], [slide(0, 'a'), slide(760, 'b')]);
    revealCarousels(open.root);
    expect(open.box.clipping).toBe(false);
  });

  it('shows a loaded slide in place of one whose picture never loaded', () => {
    const { root, track } = page([], [slide(-760, 'a'), slide(0, 'gif', 1), slide(760, 'gif', 1)]);
    revealCarousels(root);
    expect(track.children.map(c => [(c.fills[0] as { imageAssetId: string }).imageAssetId, c.x])).toEqual([['a', 0]]);
  });
});

describe('CSS colour filters', () => {
  it('turns a black SVG logo white, with and without a paint of its own (Webflow)', () => {
    const white = parseColorFilter('brightness(0) invert(1)')!;
    expect(filterSvgColors('<svg viewBox="0 0 9 9"><path d="M0 0h9"/><path fill="#f0c" style="stroke:red;fill:none"/></svg>', white))
      .toBe('<svg fill="rgb(255,255,255)" viewBox="0 0 9 9"><path d="M0 0h9"/><path fill="rgb(255,255,255)" style="stroke:rgb(255,255,255);fill:none"/></svg>');
    expect(parseColorFilter('blur(4px) drop-shadow(rgba(0, 0, 0, 0.5) 0px 1px 2px)')).toBeUndefined();
    const grey = parseColorFilter('grayscale(100%)')!({ r: 1, g: 0, b: 0, a: 0.5 });
    expect(grey.r).toBeCloseTo(0.2126, 4);
    expect(grey).toMatchObject({ r: grey.g, g: grey.b, a: 0.5 });
  });

  it('repaints a layer with all inside it', () => {
    const child = { type: 'TEXT', typography: { color: { r: 0, g: 0, b: 0, a: 1 } }, children: [], svgAssetId: 'a', svgMarkup: '<svg fill="#000"/>' };
    const node = { type: 'FRAME', x: 4, fills: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1, a: 1 }, opacity: 0.5 }], children: [child] };
    const out = filterLayerColors(node as unknown as DesignNode, parseColorFilter('invert(1)')!);
    expect(out).toMatchObject({ x: 4, fills: [{ color: { r: 0, g: 0, b: 0, a: 1 }, opacity: 0.5 }],
      children: [{ typography: { color: { r: 1, g: 1, b: 1 } }, svgMarkup: '<svg fill="rgb(255,255,255)"/>' }] });
    expect(out.children[0]).not.toHaveProperty('svgAssetId');
    expect(child.typography.color.r).toBe(0);
  });
});

describe('parts kept elsewhere in the page', () => {
  it('reads the shapes of clip-path: url(#id)', () => {
    document.body.innerHTML = '<svg><clipPath id="logo" clipPathUnits="objectBoundingBox"><path class="x" d="M0 0L1 0L0 1Z" clip-rule="evenodd"/></clipPath></svg><div></div>';
    const div = document.querySelector('div')!;
    const shapes = clipShapesOf(div, { clipPath: 'url("#logo")' } as CSSStyleDeclaration)!;
    expect(shapes).toEqual({ markup: '<path d="M0 0L1 0L0 1Z" fill-rule="evenodd"/>', perBox: true });
    expect(clipFromShapes(shapes, 672, 418).maskSvg).toContain('transform="scale(672 418)"');
    expect(clipShapesOf(div, { clipPath: 'url("#gone")' } as CSSStyleDeclaration)).toBeUndefined();
  });

  it('gives a ring mask to the ::before that holds its gradient (Shopify)', () => {
    const radius = { topLeft: 8, topRight: 8, bottomRight: 8, bottomLeft: 8 }, none = { topLeft: 0, topRight: 0, bottomRight: 0, bottomLeft: 0 };
    const ring = { top: 1, right: 1, bottom: 1, left: 1 }, geometry = { x: 5, y: 5, width: 200, height: 60 };
    const make = (isPseudo?: string) => ({ geometry, visual: { backgroundImage: 'none', maskRing: ring, borderRadius: radius },
      children: [{ isPseudo, geometry, visual: { borderRadius: none }, children: [] }] }) as never as Parameters<typeof passRingOn>[0];
    const card = make('before'), other = make();
    passRingOn(card);
    passRingOn(other);
    expect(card.children[0]!.visual).toMatchObject({ maskRing: ring, borderRadius: radius });
    expect(card.visual.maskRing).toBeUndefined();
    expect(other.visual.maskRing).toBe(ring);
  });

  it('reads a transparent layer intersected with a solid one as a ring', () => {
    const mask = (first: string) => readGradientMask({ getPropertyValue: (name: string) => ({
      'mask-image': `linear-gradient(${first}), linear-gradient(rgb(255, 255, 255), rgb(255, 255, 255))`,
      'mask-composite': 'intersect', 'mask-clip': 'padding-box, border-box',
      'border-top-width': '1px', 'border-right-width': '1px', 'border-bottom-width': '1px', 'border-left-width': '1px',
    })[name] ?? '' } as never);
    expect(mask('rgba(0, 0, 0, 0), rgba(0, 0, 0, 0)').maskRing).toEqual({ top: 1, right: 1, bottom: 1, left: 1 });
    expect(mask('rgba(0, 0, 0, 0), rgb(0, 0, 0)').maskRing).toBeUndefined();
  });

  it('finds players inside web components', () => {
    document.body.innerHTML = '<video></video><div id="host"></div>';
    const host = document.getElementById('host')!;
    host.attachShadow({ mode: 'open' }).innerHTML = '<p><video></video></p>';
    const found = deepQuery('video');
    expect(found).toHaveLength(2);
    expect(found.map(pageElement)).toEqual([found[0], host]);
  });
});

describe('pages behind an open popup', () => {
  const box = (id: string, y: number, height: number, position: string, zIndex: string, children: unknown[] = []) => ({ id, tag: 'div', children,
    layout: { display: 'block' }, visual: { backgroundImage: 'none', backgroundColor: 'rgba(0, 0, 0, 0)' },
    geometry: { x: 0, y, width: 1440, height, position, zIndex, isStackingContext: position !== 'static' && zIndex !== 'auto' } }) as never;
  const order = (children: never[]) => sortByVisualStackingOrder(children).map(node => (node as { id: string }).id);

  it('keeps the popup on top of a page with one high button in it (Nike)', () => {
    const popup = box('popup', 0, 900, 'fixed', '100');
    expect(order([popup, box('page', 0, 9000, 'static', 'auto', [box('chat', 800, 60, 'absolute', '999')])])).toEqual(['page', 'popup']);
    expect(order([popup, box('page', 0, 9000, 'static', 'auto', [box('over', 0, 900, 'absolute', '999')])])).toEqual(['popup', 'page']);
  });

  it('finds a popup inside wrappers without a size', () => {
    const popup = box('popup-root', 0, 0, 'static', 'auto', [box('wrap', 0, 0, 'static', 'auto', [box('popup', 0, 900, 'fixed', '100')])]);
    const app = box('app', 0, 9000, 'static', 'auto', [box('card', 100, 500, 'relative', '3')]);
    expect(order([popup, app])).toEqual(['app', 'popup-root']);
    expect(order([popup, box('header', 0, 96, 'relative', '20'), app])).toEqual(['app', 'header', 'popup-root']);
  });

  it('keeps a backdrop under a demo whose wrapper has no height (Stripe)', () => {
    const picture = { ...box('picture', 0, 532, 'absolute', 'auto') as object, visual: { backgroundImage: 'none', backgroundColor: 'rgb(255, 0, 0)' } } as never;
    const browser = { ...box('browser', 50, 400, 'relative', 'auto') as object, text: 'Zenflow' } as never;
    const demo = box('demo', 0, 0, 'static', 'auto', [browser]);
    expect(placeOverlays([picture, demo], 'flex').map(node => node.id)).toEqual(['picture', 'demo']);
  });

  it('puts cards over the demo they follow, whatever is below inside a card (Stripe)', () => {
    const text = (id: string, zIndex: string) => ({ ...box(id, 10, 20, zIndex === 'auto' ? 'static' : 'absolute', zIndex) as object, text: 'Payouts' }) as never;
    const card = box('card', 0, 90, 'absolute', '1', [box('shadow', 0, 90, 'absolute', 'auto'), box('wrap', 0, 90, 'static', 'auto', [text('glow', '-1'), text('title', 'auto')])]);
    const cards = box('cards', 0, 0, 'static', 'auto', [box('list', 0, 90, 'absolute', 'auto', [card])]);
    expect(order([box('demo', 0, 600, 'absolute', 'auto'), cards, box('replay', 500, 40, 'absolute', 'auto')])).toEqual(['demo', 'cards', 'replay']);
  });

  it('lets go of a body the popup has pinned', () => {
    document.body.innerHTML = '';
    expect(unlockScroll()).toBe(false);
    document.body.style.position = 'fixed';
    expect(unlockScroll()).toBe(true);
    expect(unlockScroll()).toBe(false);
    document.body.removeAttribute('style');
    document.documentElement.removeAttribute('data-figmafy-unlocked');
  });
});

describe('pseudo-elements of a flex box', () => {
  const style = (extra: object) => ({ display: 'flex', flexDirection: 'column', alignItems: 'center', rowGap: '4px', columnGap: '4px', ...extra }) as CSSStyleDeclaration;
  const own = (extra = {}) => ({ display: 'block', alignSelf: 'auto', ...extra }) as CSSStyleDeclaration;
  const setup = (child: DOMRect) => {
    document.body.innerHTML = '<label><i></i></label>';
    vi.spyOn(document.querySelector('i')!, 'getBoundingClientRect').mockReturnValue(child);
    return document.querySelector('label')!;
  };

  it('stacks the three bars of a menu button (Shopify on a phone)', () => {
    const label = setup(new DOMRect(356, 35, 18, 2)), rect = new DOMRect(340, 0, 50, 72);
    expect(flexPseudoOrigin(label, 'before', rect, style({}), own(), 18, 2)).toEqual({ left: 356, top: 29 });
    expect(flexPseudoOrigin(label, 'after', rect, style({}), own(), 18, 2)).toEqual({ left: 356, top: 41 });
  });

  it('puts an arrow right after a label at the start of a wide row', () => {
    const label = setup(new DOMRect(20, 10, 60, 20)), rect = new DOMRect(10, 0, 400, 40);
    const row = { flexDirection: 'row' };
    expect(flexPseudoOrigin(label, 'after', rect, style(row), own({ marginLeft: '6px' }), 12, 12)).toEqual({ left: 90, top: 14 });
    expect(flexPseudoOrigin(label, 'before', rect, style({ ...row, direction: 'rtl' }), own(), 12, 12)).toEqual({ left: 84, top: 14 });
    document.body.innerHTML = '<label></label>';
    expect(flexPseudoOrigin(document.querySelector('label')!, 'before', rect, style(row), own(), 12, 12)).toBeUndefined();
  });
});
