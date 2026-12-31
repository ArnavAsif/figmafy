// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { AssetRegistry } from '@web2figma/asset-manager';
import { DEFAULT_CAPTURE_OPTIONS, type DesignNode } from '@web2figma/shared-schema';
import { extractInlineSvg } from '../apps/chrome-extension/src/assets/mediaExtractor.js';
import { loadSpriteFiles, symbolTransform } from '../apps/chrome-extension/src/assets/svgReferences.js';
import { executeWebsiteCapture } from '../apps/chrome-extension/src/capture/captureOrchestrator.js';
import { ellipsisCut, sidewaysTurn } from '../apps/chrome-extension/src/capture/domTraversal.js';
import { clearestTime } from '../apps/chrome-extension/src/capture/captureState.js';
import { legacyClip, readGradientMask } from '../apps/chrome-extension/src/capture/cssMask.js';
import { rotationOf, splitRotation, uprightRotations } from '../apps/chrome-extension/src/capture/rotations.js';
import { CaptureStateMachine } from '../apps/chrome-extension/src/capture/stateMachine.js';
import { svgNeedsPixels } from '../apps/chrome-extension/src/capture/svgPixels.js';
import { figmaLayers } from '../apps/chrome-extension/src/export/figmaLayers.js';
import { editableShapes } from '../apps/chrome-extension/src/export/figmaVectors.js';
import { applyRotation } from '../apps/figma-plugin/src/generators/paintApplier.js';
import { isTiledGradient } from '../packages/converter/src/backgroundLayers.js';

const box = (x: number, y: number, width: number, height: number) =>
  ({ x, y, left: x, top: y, right: x + width, bottom: y + height, width, height, toJSON() { return {}; } }) as DOMRect;

function assignRect(selector: string, ...sides: [number, number, number, number]): void {
  Object.defineProperty(document.querySelector(selector)!, 'getBoundingClientRect', { configurable: true, value: () => box(...sides) });
}

function find(node: DesignNode, test: (n: DesignNode) => boolean): DesignNode | undefined {
  if (test(node)) return node;
  for (const child of node.children) {
    const hit = find(child, test);
    if (hit) return hit;
  }
  return undefined;
}

const byId = (id: string) => (n: DesignNode) => n.metadata?.sourceId === id;
const holding = (node?: DesignNode) => (n: DesignNode) => n.children.some(c => c.id === node?.id);

/** jsdom drops the CSS it does not know, so computed values are filled in per element. */
function withStyles(styles: Record<string, Record<string, string>>): () => void {
  const real = window.getComputedStyle.bind(window);
  const spy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
    const style = real(el, pseudo ?? undefined);
    const extra = !pseudo && styles[el.id];
    if (!extra) return style;
    return new Proxy(style, {
      get(target, key) {
        if (key === 'getPropertyValue') return (name: string) => extra[name] ?? target.getPropertyValue(name);
        const css = String(key).replace(/[A-Z]/g, c => '-' + c.toLowerCase());
        const value = extra[css] ?? Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  });
  return () => spy.mockRestore();
}

const capture = () => executeWebsiteCapture({
  options: { ...DEFAULT_CAPTURE_OPTIONS, scrollStepDelayMs: 1 }, machine: new CaptureStateMachine(),
});

function inline(selector: string, width = 16, height = 16): string {
  const svg = document.querySelector<SVGSVGElement>(selector)!;
  return extractInlineSvg(svg, box(0, 0, width, height), getComputedStyle(svg), new AssetRegistry()).svgMarkup!;
}

describe('icons borrowed from a sprite', () => {
  it('copies a <symbol> of another SVG in the page into the icon (Linear)', () => {
    document.body.innerHTML = `
      <svg style="display:none"><defs><linearGradient id="shine"><stop offset="0" style="stop-color:red"/></linearGradient>
        <symbol id="Page" viewBox="0 0 32 32"><path d="M1 1h30v30z" fill="url(#shine)"/></symbol></defs></svg>
      <svg id="icon" viewBox="0 0 16 16"><use href="#Page" x="2"/></svg>
      <svg id="dead"><use href="#nowhere"/></svg>`;
    const markup = inline('#icon');
    expect(markup).not.toContain('<use');
    expect(markup).toContain('d="M1 1h30v30z"');
    expect(markup).toMatch(/transform="translate\(2 0\) translate\(0 0\) scale\(0\.5 0\.5\)"/);
    // The gradient the symbol is painted with comes along, with its colours.
    expect(markup).toMatch(/<defs><linearGradient id="shine">.*stop-color="(red|rgb\(255, 0, 0\))"/);
    expect(inline('#dead')).not.toContain('<use');
  });

  it('loads icons of an external sprite file', async () => {
    document.body.innerHTML = '<svg id="cart" viewBox="0 0 24 24"><use xlink:href="/icons.svg#cart"></use></svg>';
    const fetched = vi.fn(async () => new Response(
      '<svg xmlns="http://www.w3.org/2000/svg"><symbol id="cart" viewBox="0 0 24 24"><path d="M3 3h18"/></symbol></svg>'));
    vi.stubGlobal('fetch', fetched);
    await loadSpriteFiles(new AbortController().signal);
    vi.unstubAllGlobals();
    expect(fetched).toHaveBeenCalledTimes(1);
    expect(inline('#cart', 24, 24)).toContain('d="M3 3h18"');
  });

  it('fits a viewBox the way preserveAspectRatio says', () => {
    expect(symbolTransform('0 0 10 20', null, 40, 40)).toBe('translate(10 0) scale(2 2)');
    expect(symbolTransform('0 0 10 20', 'xMinYMin slice', 40, 40)).toBe('translate(0 0) scale(4 4)');
    expect(symbolTransform('5 5 10 20', 'none', 40, 40)).toBe('translate(-20 -10) scale(4 2)');
    expect(symbolTransform(null, null, 40, 40)).toBe('');
  });
});

describe('gradient masks', () => {
  const fade = 'linear-gradient(to right, rgba(0, 0, 0, 0) 0%, rgb(0, 0, 0) 20%, rgb(0, 0, 0) 80%, rgba(0, 0, 0, 0) 100%)';

  it('fades a logo strip at its edges with an alpha mask', async () => {
    document.body.innerHTML = '<div id="strip" style="background-color:rgb(9, 9, 9);opacity:0.5"><p id="logo">Logo</p></div>';
    assignRect('#strip', 20, 10, 400, 60);
    assignRect('#logo', 30, 20, 60, 20);
    const restore = withStyles({ strip: { 'mask-image': fade } });
    const design = await capture();
    restore();
    const strip = find(design.root, byId('strip'));
    const group = find(design.root, holding(strip))!;
    expect(group).toMatchObject({ x: 20, y: 10, width: 400, height: 60, opacity: 0.5, clipping: true, fills: [] });
    expect(group.children[0]).toMatchObject({ isMask: true, width: 400, height: 60, fills: [{ type: 'GRADIENT_LINEAR' }] });
    expect(strip).toMatchObject({ x: 0, y: 0, opacity: 1 });
    const layers = figmaLayers(design.root, new Map());
    expect(layers.find(l => l.mask)).toMatchObject({ mask: true, maskType: 'ALPHA' });
  });

  it('turns a box with its middle masked out into a gradient border', async () => {
    document.body.innerHTML = '<div id="rim" style="background-image:linear-gradient(rgb(255, 0, 0), rgb(0, 0, 255));padding:2px"></div>';
    assignRect('#rim', 0, 0, 200, 100);
    const restore = withStyles({ rim: {
      'mask-image': 'linear-gradient(rgb(0, 0, 0) 0px, rgb(0, 0, 0) 0px), linear-gradient(rgb(0, 0, 0) 0px, rgb(0, 0, 0) 0px)',
      'mask-clip': 'content-box, border-box', 'mask-composite': 'exclude',
    } });
    const design = await capture();
    restore();
    const rim = find(design.root, byId('rim'))!;
    expect(rim.fills).toEqual([]);
    expect(rim.strokes).toMatchObject([{ weight: 2, align: 'INSIDE', paint: { type: 'GRADIENT_LINEAR' } }]);
    const layer = figmaLayers(design.root, new Map()).find(l => (l.strokePaints as unknown[] | undefined)?.length);
    expect(layer).toMatchObject({ strokeWeight: 2, strokePaints: [{ type: 'GRADIENT_LINEAR' }] });
  });

  it('leaves an element alone when its mask hides nothing, or everything', () => {
    const style = (values: Record<string, string>) => ({ getPropertyValue: (name: string) => values[name] ?? '' }) as CSSStyleDeclaration;
    expect(readGradientMask(style({ 'mask-image': 'none' }))).toEqual({});
    expect(readGradientMask(style({ 'mask-image': 'url("a.svg")' }))).toEqual({});
    expect(readGradientMask(style({ '-webkit-mask-image': fade })).mask?.image).toBe(fade);
  });
});

describe('turned elements', () => {
  it('splits a rotation from the scale around it', () => {
    const turned = splitRotation([0, 2, -2, 0])!;
    expect(turned.angle).toBeCloseTo(90);
    [2, 0, 0, 2].forEach((v, i) => expect(turned.rest[i]).toBeCloseTo(v));
    expect(splitRotation([1, 0, 0, 0])).toBeUndefined();
    expect(rotationOf({ transform: 'none', rotate: '-90deg' } as CSSStyleDeclaration)?.angle).toBe(-90);
    expect(rotationOf({ transform: 'matrix(1, 0, 0, 1, 5, 5)', rotate: 'none' } as CSSStyleDeclaration)?.angle).toBe(0);
  });

  it('reads a turned wrapper upright and gives its style back afterwards', async () => {
    document.body.innerHTML = '<div id="turned" style="color: red;"><p id="label">Label</p></div>';
    const el = document.querySelector<HTMLElement>('#turned')!;
    // 100×20 upright; the box around it is 20×100 with the same centre.
    el.getBoundingClientRect = () => {
      const own = /^matrix\(.*, (-?[\d.]+), (-?[\d.]+)\)$/.exec(el.style.transform);
      return own ? box(10 + Number(own[1]), 50 + Number(own[2]), 100, 20) : box(100, 100, 20, 100);
    };
    assignRect('#label', 60, 140, 100, 20);
    const restore = withStyles({ turned: { rotate: '-90deg' } });
    const page = uprightRotations(document.body);
    expect(page.angles.get(el)).toBe(-90);
    expect(el.getBoundingClientRect()).toMatchObject({ x: 60, y: 140, width: 100, height: 20 });
    page.restore();
    expect(el.getAttribute('style')).toBe('color: red;');
    const design = await capture();
    restore();
    expect(find(design.root, byId('turned')) ?? find(design.root, byId('label')))
      .toMatchObject({ x: 60, y: 140, width: 100, height: 20, rotation: -90 });
    expect(find(design.root, n => n.text === 'Label')).toMatchObject({ width: 100, height: 20 });
  });
});

describe('1.8.26 mirrored elements', () => {
  const read = (style: object) => rotationOf({ transform: 'none', rotate: 'none', scale: 'none', ...style } as CSSStyleDeclaration);

  it.each([
    ['scaleY(-1)', { transform: 'matrix(1, 0, 0, -1, 0, 0)' }, 0],
    ['scaleX(-1)', { transform: 'matrix(-1, 0, 0, 1, 0, 0)' }, 180],
    ['rotateX(180deg)', { transform: 'matrix3d(1, 0, 0, 0, 0, -1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1)' }, 0],
    ['rotateY(180deg)', { transform: 'matrix3d(-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1)' }, 180],
    ['scale: -1 1', { scale: '-1 1' }, 180],
  ])('reads %s as a flip', (_name, style, angle) => {
    const turned = read(style)!;
    expect(turned.mirrored).toBe(true);
    expect(turned.angle).toBeCloseTo(angle);
    [1, 0, 0, 1].forEach((v, i) => expect(turned.rest[i]).toBeCloseTo(v));
  });

  it('leaves half turns, tilted 3D layers and plain scales as they were', () => {
    expect(read({ transform: 'matrix(-1, 0, 0, -1, 0, 0)' })).toMatchObject({ angle: 180, mirrored: false });
    expect(read({ transform: 'matrix3d(0.5, 0, -0.87, 0, 0, 1, 0, 0, 0.87, 0, 0.5, 0, 0, 0, 0, 1)' })).toBeUndefined();
    // rotateY(170deg): past the edge, so seen from behind.
    expect(read({ transform: 'matrix3d(-0.985, 0, -0.174, 0, 0, 1, 0, 0, 0.174, 0, -0.985, 0, 0, 0, 0, 1)' })).toMatchObject({ angle: 180, mirrored: true });
    expect(read({ scale: '1.1' })).toBeUndefined();
  });

  it('flips the layer around the centre of its element, in the paste as well', async () => {
    document.body.innerHTML = '<div id="drip" style="transform:matrix(1, 0, 0, -1, 0, 0);background-color:rgb(9, 0, 0);border-top-left-radius:12px;border-top-right-radius:12px;border-bottom-right-radius:0px;border-bottom-left-radius:0px"></div>';
    assignRect('#drip', 0, 40, 200, 60);
    const design = await capture();
    const drip = find(design.root, byId('drip'))!;
    expect(drip).toMatchObject({ x: 0, y: 40, width: 200, height: 60, mirrored: true,
      cornerRadius: { topLeft: 12, topRight: 12, bottomRight: 0, bottomLeft: 0 } });
    const nodeChanges = figmaLayers(design.root, new Map() as never);
    expect(nodeChanges.map(n => n.transform)).toContainEqual({ m00: 1, m01: 0, m02: 0, m10: 0, m11: -1, m12: 100 });
    const layer = {} as LayoutMixin;
    applyRotation(layer, drip);
    expect(layer.relativeTransform).toEqual([[1, 0, 0], [0, -1, 0]]);
  });
});

describe('1.8.29 outlined text', () => {
  it('keeps clear letters with an outline as text with a stroke, apart from the words beside it', async () => {
    document.body.innerHTML = '<p id="line">Forest <span id="outlined">honey</span></p>';
    assignRect('#line', 0, 0, 300, 40);
    assignRect('#outlined', 120, 0, 100, 40);
    const restore = withStyles({ outlined: { color: 'rgb(255, 102, 0)', '-webkit-text-fill-color': 'rgba(0, 0, 0, 0)',
      '-webkit-text-stroke-width': '1px', '-webkit-text-stroke-color': 'rgb(255, 102, 0)' } });
    const design = await capture();
    restore();
    const text = find(design.root, n => n.text === 'honey')!;
    expect(text.strokes).toMatchObject([{ weight: 1, align: 'CENTER', color: { r: 1, g: 0.4, b: 0, a: 1 } }]);
    expect(text.typography!.color.a).toBe(0);
    expect(find(design.root, n => n.text === 'Forest')!.strokes).toEqual([]);
    expect(figmaLayers(design.root, new Map() as never).find(n => n.name === text.name && n.type === 'TEXT'))
      .toMatchObject({ strokeWeight: 1, strokeAlign: 'CENTER', strokePaints: [{ type: 'SOLID' }] });
  });
});

describe('1.8.28 text in SVGs and 3D turns', () => {
  it('turns an element upright that a 3D transform turns within the page', () => {
    const turned = (transform: string) => rotationOf({ transform, rotate: 'none', scale: 'none' } as CSSStyleDeclaration);
    expect(turned('matrix3d(0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 1, 1)')).toMatchObject({ mirrored: false });
    expect(turned('matrix3d(0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 1, 1)')!.angle).toBeCloseTo(-90);
    expect(turned('matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 4, 0, 1)')?.angle ?? 0).toBeCloseTo(0);
  });

  it('keeps the colour CSS gives to SVG text, and text on a path as a picture when it has no shapes', () => {
    document.body.innerHTML = '<svg id="badge" viewBox="0 0 90 90"><text id="round"><textPath href="#p">Raw Honey</textPath></text></svg>';
    const restore = withStyles({ round: { fill: 'rgb(102, 102, 102)', 'text-anchor': 'middle' } });
    const markup = inline('#badge', 90, 90);
    restore();
    expect(markup).toMatch(/<text[^>]* fill="rgb\(102, 102, 102\)"[^>]* text-anchor="middle"/);
    expect(svgNeedsPixels(document.querySelector('#badge')!, markup)).toBe(true);
    expect(svgNeedsPixels(document.querySelector('#badge')!, '<svg><path d="M0 0"/></svg>')).toBe(false);
  });

  it('keeps shapes editable beside definitions and harmless CSS on the root', () => {
    const shapes = (style: string) => editableShapes(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" style="${style}"><defs><linearGradient id="g"/></defs><path d="M0 0H9V9Z"/></svg>`,
      { width: 10, height: 10 } as DesignNode);
    expect(shapes('animation: 9s linear spin; font-family: Arial')).toHaveLength(1);
    expect(shapes('opacity: 0.5')).toBeNull();
  });
});

describe('1.8.27 vertical text and endless fades', () => {
  it('turns the letters of vertical writing, not those that stand upright', () => {
    const turn = (writingMode: string, text = 'Follow Us', textOrientation = 'mixed') =>
      sidewaysTurn({ writingMode, textOrientation } as CSSStyleDeclaration, text);
    expect(['horizontal-tb', 'vertical-rl', 'vertical-lr', 'sideways-lr'].map(mode => turn(mode))).toEqual([undefined, 90, 90, -90]);
    expect(turn('vertical-rl', '蜂蜜の店')).toBeUndefined();
    expect(turn('vertical-rl', 'UP', 'upright')).toBeUndefined();
  });

  it('lays vertical text on its side around the same centre', async () => {
    document.body.innerHTML = '<div id="follow" style="writing-mode:vertical-rl;line-height:20px">Follow Us</div>';
    assignRect('#follow', 30, 100, 20, 80);
    const range = { setStart() {}, setEnd() {}, getBoundingClientRect: () => box(32, 100, 16, 80), getClientRects: () => [box(32, 100, 16, 80)] };
    const spy = vi.spyOn(document, 'createRange').mockReturnValue(range as unknown as Range);
    const restore = withStyles({ follow: { 'writing-mode': 'vertical-rl' } });
    const design = await capture();
    restore();
    spy.mockRestore();
    const follow = find(design.root, byId('follow'));
    const text = find(design.root, n => n.text === 'Follow Us')!;
    expect(text).toMatchObject({ width: 80, height: 20, rotation: 90 });
    const parent = follow && follow !== text ? follow : { x: 0, y: 0 };
    expect([parent.x + text.x, parent.y + text.y]).toEqual([0, 130]);
  });

  it('stops an endless fade at its clearest, but not a ring that grows away', () => {
    const effect = (frames: object[], timing: object = {}) =>
      ({ getKeyframes: () => frames, getTiming: () => ({ delay: 0, duration: 2000, direction: 'normal', ...timing }) }) as unknown as KeyframeEffect;
    const dot = [{ computedOffset: 0, opacity: '1' }, { computedOffset: 1, opacity: '0' }];
    expect(clearestTime(effect(dot))).toBe(0);
    expect(clearestTime(effect(dot, { direction: 'reverse', delay: 300 }))).toBe(2299);
    expect(clearestTime(effect([{ computedOffset: 0, opacity: '0' }, { computedOffset: 0.4, opacity: '1' }, { computedOffset: 1, opacity: '0' }]))).toBe(800);
    expect(clearestTime(effect(dot.map((f, i) => ({ ...f, transform: `scale(${1 + i})` }))))).toBeUndefined();
    expect(clearestTime(effect([{ computedOffset: 0, transform: 'none' }, { computedOffset: 1, transform: 'rotate(9deg)' }]))).toBeUndefined();
  });
});

describe('clips and patterns', () => {
  it('rounds and crops a picture with inset()', async () => {
    document.body.innerHTML = '<div id="card" style="background-color:rgb(1, 2, 3);clip-path:inset(10px 20px round 12px)"><p id="in">Text</p></div>';
    assignRect('#card', 0, 0, 200, 100);
    assignRect('#in', 40, 40, 60, 20);
    const design = await capture();
    const card = find(design.root, byId('card'));
    expect(find(design.root, holding(card))).toMatchObject({
      x: 20, y: 10, width: 160, height: 80, clipping: true, cornerRadius: { topLeft: 12, bottomRight: 12 },
    });
    expect(card).toMatchObject({ x: -20, y: -10, width: 200, height: 100 });
  });

  it('reads the old clip: rect() of a positioned element (Tailwind dark mode card)', () => {
    const style = (clip: string, position = 'absolute') => ({ position, getPropertyValue: () => clip }) as unknown as CSSStyleDeclaration;
    const size = { width: 375, height: 621 };
    expect(legacyClip(style('rect(0px, 187px, 621px, 0px)'), size)).toBe('inset(0px 188px 0px 0px)');
    expect(legacyClip(style('rect(auto, auto, auto, auto)'), size)).toBeUndefined();
    expect(legacyClip(style('rect(0px, 187px, 621px, 0px)', 'static'), size)).toBeUndefined();
  });

  it('tells a repeating pattern from a gradient that fills its box', () => {
    const dots = 'radial-gradient(rgba(0, 0, 0, 0.1) 1px, rgba(0, 0, 0, 0) 0px)';
    expect(isTiledGradient(dots, '10px 10px', 'repeat', 600, 400)).toBe(true);
    expect(isTiledGradient(dots, '10px 10px', 'no-repeat', 600, 400)).toBe(false);
    expect(isTiledGradient(dots, 'auto', 'repeat', 600, 400)).toBe(false);
    expect(isTiledGradient('linear-gradient(rgb(1, 1, 1), rgb(1, 1, 1))', '10px 10px', 'repeat', 600, 400)).toBe(false);
    // Hatching repeats inside its own gradient; in a hairline it is a dashed rule.
    const hatch = 'repeating-linear-gradient(315deg, rgb(0, 0, 0) 0px, rgb(0, 0, 0) 1px, rgba(0, 0, 0, 0) 0px, rgba(0, 0, 0, 0) 50%)';
    expect(isTiledGradient(hatch, 'auto', 'repeat', 600, 400)).toBe(true);
    expect(isTiledGradient(hatch, '100% 1px', 'repeat', 600, 400)).toBe(false);
  });
});

describe('text the browser cuts short', () => {
  /** Every character is 10px wide; lines hold `perLine` characters and are 20px high. */
  function layout(css: string, perLine: number, size: { client: [number, number]; scroll: [number, number] }) {
    document.body.innerHTML = `<p id="cut" style="${css}">abcdefghijklmnopqrst</p>`;
    const el = document.querySelector('#cut')!;
    assignRect('#cut', 0, 0, ...size.client);
    for (const [key, value] of Object.entries({ clientWidth: size.client[0], clientHeight: size.client[1],
      scrollWidth: size.scroll[0], scrollHeight: size.scroll[1] })) Object.defineProperty(el, key, { value });
    const text = el.firstChild as Text;
    let at = 0;
    const spy = vi.spyOn(document, 'createRange').mockReturnValue({
      getClientRects: () => [box((at % perLine) * 10, Math.floor(at / perLine) * 20, 10, 20)],
    } as unknown as Range);
    const cut = ellipsisCut({ data: text.data, length: text.length, select: (_, start) => { at = start; } }, el);
    spy.mockRestore();
    return cut?.text;
  }

  it('keeps the drawn part of a one-line ellipsis (GitHub)', () => {
    const css = 'overflow:hidden;white-space:nowrap;text-overflow:ellipsis';
    expect(layout(css, 100, { client: [85, 20], scroll: [200, 20] })).toBe('abcdefgh');
    expect(layout(css, 100, { client: [200, 20], scroll: [200, 20] })).toBeUndefined();
    expect(layout('overflow:hidden;white-space:nowrap', 100, { client: [85, 20], scroll: [200, 20] })).toBeUndefined();
  });

  it('keeps the lines a clamp shows', () => {
    const restore = withStyles({ cut: { 'webkit-line-clamp': '2', '-webkit-line-clamp': '2', 'line-height': '20px' } });
    const shown = layout('overflow:hidden;line-height:20px', 5, { client: [50, 40], scroll: [50, 80] });
    restore();
    expect(shown).toBe('abcdefghij');
  });
});

describe('text placed by its own box', () => {
  it('centres the label of a tall flex link (Shopify menu)', async () => {
    document.body.innerHTML = '<nav id="nav"><a id="link" href="/pricing" style="display:flex;align-items:center;line-height:24px">Pricing</a></nav>';
    assignRect('#nav', 0, 0, 200, 72);
    assignRect('#link', 10, 0, 60, 72);
    const own = document.createRange.bind(document);
    const spy = vi.spyOn(document, 'createRange').mockImplementation(() => Object.assign(own(), {
      getBoundingClientRect: () => box(10, 27, 60, 18), getClientRects: () => [box(10, 27, 60, 18)] as unknown as DOMRectList,
    }));
    const design = await capture();
    spy.mockRestore();
    expect(find(design.root, n => n.text === 'Pricing')).toMatchObject({ height: 72, typography: { textAlignVertical: 'CENTER' } });
  });
});
