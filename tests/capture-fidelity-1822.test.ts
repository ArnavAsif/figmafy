// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { DEFAULT_CAPTURE_OPTIONS, type DesignNode, type RawElementNode } from '@web2figma/shared-schema';
import { convertCaptureToDesign } from '@web2figma/converter';
import { makeMinimalValidDoc } from './fixtures/design.js';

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

function convert(root: RawElementNode, assets = {}) {
  const doc = makeMinimalValidDoc();
  return convertCaptureToDesign({
    captureVersion: '1.0.0', capturedAt: new Date().toISOString(), url: 'https://example.com',
    domain: 'example.com', title: 'Fixture', mode: 'full-page',
    viewport: { preset: 'desktop', width: 390, height: 844, devicePixelRatio: 1, simulated: false },
    pageDimensions: { width: 390, height: 4000, originX: 0, originY: 0 },
    options: DEFAULT_CAPTURE_OPTIONS, root, assets, fontsDetected: [], warnings: [],
    stats: { ...doc.stats, totalElements: 1, textNodes: 1, imageNodes: 0, svgNodes: 0, unsupportedElements: 0,
      missingAssets: 0, embeddedAssets: 0, durationMs: 1, truncated: false } as never,
  }).root;
}

const find = (node: DesignNode, id: string): DesignNode | undefined =>
  node.id === id ? node : node.children.map(c => find(c, id)).find(Boolean);

const inline = (id: string) => ({ ...makeRawBase(id).layout, display: 'inline' });
const leaf = (id: string, value: string, x: number, y = 0, width = 100) =>
  raw(id, { tag: '#text', isTextLeaf: true, text: value, layout: inline(id) }, { x, y, width, height: 32 });

const order = (node: DesignNode, ids: string[] = []): string[] => {
  ids.push(node.id);
  node.children.forEach(child => order(child, ids));
  return ids;
};

describe('1.8.22 inline text stays one layer', () => {
  it('merges a div sentence with a bold phrase and a padded footnote link (Terminix)', () => {
    const strong = raw('strong', { tag: 'strong', layout: inline('strong'),
      typography: { ...makeRawBase('strong').typography, fontWeight: '700' },
      children: [{ ...leaf('s-t', 'Terminix It Guarantee', 40, 0, 216),
        typography: { ...makeRawBase('s-t').typography, fontWeight: '700' } }] }, { x: 40, width: 216, height: 32 });
    const link = raw('a', { tag: 'a', href: '#note', layout: { ...inline('a'), display: 'inline-block' },
      children: [leaf('a-t', '2', 395, 74, 9)] }, { x: 380, y: 62, width: 39, height: 30,
      padding: { top: 12, right: 15, bottom: 12, left: 15 } });
    const sup = raw('sup', { tag: 'sup', layout: inline('sup'), children: [link] }, { x: 380, y: 62, width: 39, height: 30 });
    const div = raw('div', { tag: 'div', children: [
      leaf('t1', 'The', 0, 0, 35), strong, leaf('t2', 'means that if pests come back, so do we.', 0, 0, 793), sup,
    ] }, { x: 208, y: 16, width: 793, height: 96 });
    const root = raw('root', { tag: 'body', children: [div] }, { width: 1440, height: 400 });
    const out = find(convert(root), 'div')!;
    expect(out.type).toBe('TEXT');
    expect(out.text).toBe('The Terminix It Guarantee means that if pests come back, so do we. 2');
    expect(out.textRuns?.find(r => out.text!.slice(r.start, r.end) === 'Terminix It Guarantee')?.typography.fontWeight).toBe(700);
  });

  it('keeps an icon after the last word as its own layer beside the merged text (Mews)', () => {
    const svg = raw('svg', { tag: 'svg', layout: inline('svg'),
      media: { kind: 'svg', svgMarkup: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M0 0h24v24H0z"/></svg>' } },
      { x: 422, y: 18, width: 25, height: 19 });
    const word = raw('word', { tag: 'span', layout: inline('word'), children: [leaf('w-t', 'partnership.', 200, 10, 214)] },
      { x: 200, y: 10, width: 214, height: 44 });
    const nowrap = raw('nowrap', { tag: 'span', layout: inline('nowrap'),
      typography: { ...makeRawBase('nowrap').typography, whiteSpace: 'nowrap' }, children: [word, svg] },
      { x: 200, y: 0, width: 247, height: 64 });
    const p = raw('p', { tag: 'p', children: [leaf('t1', 'They feel like a real', 0, 0, 190), nowrap] },
      { x: 0, y: 0, width: 600, height: 64 });
    const root = raw('root', { tag: 'body', children: [p] }, { width: 1440, height: 400 });
    const tree = convert(root);
    const text = find(tree, 'p')!;
    expect(text.type).toBe('TEXT');
    expect(text.text).toBe('They feel like a real partnership.');
    const frame = find(tree, 'p-rich')!;
    expect(frame.type).toBe('FRAME');
    expect(frame.children[0]).toBe(text);
    const icon = order(frame).filter(id => id.startsWith('svg'));
    expect(icon.length).toBeGreaterThan(0);
  });
});

describe('1.8.22 display:contents paint order', () => {
  it('paints an absolute card inside a contents wrapper above the earlier hero image (Terminix)', () => {
    const abs = (id: string, children: RawElementNode[] = [], g: Partial<RawElementNode['geometry']> = {}) =>
      raw(id, { tag: 'div', children }, { position: 'absolute', width: 1425, height: 680, ...g });
    const image = abs('image', [], { width: 1425, height: 785 });
    const overlay = abs('overlay');
    const promo = abs('promo', [raw('promo-fill', { visual: { ...makeRawBase('promo-fill').visual,
      backgroundColor: 'rgb(255, 255, 255)' } }, { x: 885, y: 170, width: 500, height: 340 })],
    { x: 885, y: 170, width: 500, height: 340 });
    promo.visual = { ...promo.visual, backgroundColor: 'rgb(255, 255, 255)' };
    image.visual = { ...image.visual, backgroundColor: 'rgb(10, 10, 10)' };
    const contents = raw('contents', { tag: 'div', layout: { ...makeRawBase('contents').layout, display: 'contents' },
      children: [promo] }, { x: 885, y: 170, width: 500, height: 340 });
    const hero = raw('hero', { tag: 'div', children: [image, overlay, contents] }, { position: 'relative', width: 1425, height: 680 });
    const root = raw('root', { tag: 'body', children: [hero] }, { width: 1440, height: 900 });
    const ids = order(convert(root));
    expect(ids.indexOf('promo')).toBeGreaterThan(ids.indexOf('image'));
  });
});

describe('1.8.22 loaded images under skeletons', () => {
  it('shows a loaded logo kept hidden under its shimmer box, and puts it back afterwards (LED)', async () => {
    const { revealSkeletonImages } = await import('../apps/chrome-extension/src/capture/fullPageCapture.js');
    document.body.innerHTML = `
      <div class="slide"><span class="led-customers__skel"></span>
        <img id="logo" src="https://example.com/pcl.svg" style="opacity:0"></div>
      <div class="card"><span class="card-skeleton"></span><img id="visible" src="https://example.com/a.svg"></div>`;
    const logo = document.getElementById('logo') as HTMLImageElement;
    const skel = document.querySelector<HTMLElement>('.led-customers__skel')!;
    for (const img of document.images) Object.defineProperty(img, 'complete', { value: true });
    const restore = revealSkeletonImages();
    expect(getComputedStyle(logo).opacity).toBe('1');
    expect(getComputedStyle(skel).display).toBe('none');
    expect(getComputedStyle(document.querySelector('.card-skeleton')!).display).not.toBe('none');
    restore();
    expect(logo.style.opacity).toBe('0');
    expect(skel.style.display).toBe('');
  });
});

describe('pictures and shapes in a box', () => {
  const box = { width: 200, height: 50, right: 200, bottom: 50 };

  it.each(['fill', 'contain'])('keeps the proportions of an SVG logo in a wider <img>, object-fit %s (Webflow)', (objectFit) => {
    const svgMarkup = '<svg width="100" height="50" viewBox="0 0 100 50"><path d="M0 0h100v50z"/></svg>';
    const img = raw('logo', { tag: 'img', media: { kind: 'img', assetId: 'a', objectFit } as never }, box);
    const root = convert(raw('root', { tag: 'body', children: [img] }, { width: 390, height: 400 }),
      { a: { id: 'a', kind: 'svg', status: 'inline-svg', mimeType: 'image/svg+xml', svgMarkup } });
    const logo = find(root, 'logo')!;
    expect(logo).toMatchObject({ type: 'VECTOR', width: 200, height: 50 });
    expect(logo.svgMarkup).toContain('viewBox="-50 0 200 50" width="200" height="50"');
    expect(logo.svgAssetId).toBeUndefined();
  });

  it('makes a border of a ring shadow round an empty button (Mailchimp)', () => {
    const boxShadow = 'rgb(35, 30, 21) 0px 0px 0px 1px';
    const button = (backgroundColor: string) => find(convert(raw('root', { tag: 'body', children: [
      raw('b', { visual: { ...makeRawBase('b').visual, boxShadow, backgroundColor }, children: [leaf('t', 'No thank you', 0)] }, box)] }, { width: 390, height: 400 })), 'b')!;
    expect(button('rgba(0, 0, 0, 0)')).toMatchObject({ effects: [], strokes: [{ weight: 1, align: 'OUTSIDE' }] });
    expect(button('rgb(255, 255, 255)')).toMatchObject({ effects: [{ type: 'DROP_SHADOW', spread: 1 }], strokes: [] });
  });

  it('draws nothing for a clipped box without a paint', () => {
    const shape = (backgroundColor: string) => {
      const visual = { ...makeRawBase('x').visual, clipPath: 'polygon(0px 0px, 100% 0px, 50% 100%)', backgroundColor };
      return JSON.stringify(convert(raw('root', { tag: 'body', children: [raw('x', { visual }, box)] }, { width: 390, height: 400 })));
    };
    expect(shape('rgba(0, 0, 0, 0)')).not.toContain('Shape');
    expect(shape('rgb(255, 0, 0)')).toContain('rgb(255,0,0)');
  });
});
