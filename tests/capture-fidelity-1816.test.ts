import { describe, expect, it } from 'vitest';
import { mapTypography, placeOverlays, sortByVisualStackingOrder } from '@web2figma/converter';
import type { RawElementNode } from '@web2figma/shared-schema';
import { unionGeometry } from '../apps/chrome-extension/src/capture/domTraversal.js';

const noBorder = { width: 0, style: 'none', color: 'transparent' };

function raw(id: string, extra: {
  position?: string; zIndex?: string; display?: string; bg?: string;
  x?: number; y?: number; width?: number; height?: number; children?: RawElementNode[];
} = {}): RawElementNode {
  const { x = 0, y = 0, width = 10, height = 10 } = extra;
  return {
    id, tag: 'div', classNames: [],
    geometry: { x, y, width, height, left: x, top: y, right: x + width, bottom: y + height,
      position: extra.position ?? 'static', zIndex: extra.zIndex ?? 'auto', transform: 'none',
      margin: { top: 0, right: 0, bottom: 0, left: 0 }, padding: { top: 0, right: 0, bottom: 0, left: 0 },
      boxSizing: 'border-box' },
    visual: { backgroundColor: extra.bg ?? 'rgba(0, 0, 0, 0)', backgroundImage: 'none', boxShadow: 'none',
      borderTop: noBorder, borderRight: noBorder, borderBottom: noBorder, borderLeft: noBorder },
    layout: { display: extra.display ?? 'block' },
    children: extra.children ?? [],
  } as unknown as RawElementNode;
}

describe('1.8.16 capture fidelity', () => {
  it('gives a display:contents box the union of its children', () => {
    const box = unionGeometry([
      raw('a', { x: 48, y: 200, width: 700, height: 75 }),
      raw('b', { x: 48, y: 280, width: 500, height: 60 }),
      raw('empty', { x: 0, y: 0, width: 0, height: 0 }),
    ]);
    expect(box).toMatchObject({ x: 48, y: 200, width: 700, height: 140 });
  });

  it('lifts an unpainted wrapper above a sibling layer that its item beats', () => {
    const wave = raw('wave', { position: 'absolute', zIndex: '1' });
    const layout = raw('layout', { display: 'grid', children: [
      raw('grid', { display: 'grid', children: [
        raw('title-back', { position: 'relative' }),
        raw('title-front', { position: 'relative', zIndex: '2' }),
      ] }),
    ] });
    expect(sortByVisualStackingOrder([wave, layout]).map((n) => n.id)).toEqual(['wave', 'layout']);
    // A painted wrapper stays in flow, so its background is not lifted over the layer.
    const painted = raw('painted', { bg: 'rgb(255, 255, 255)', children: layout.children });
    expect(sortByVisualStackingOrder([wave, painted]).map((n) => n.id)).toEqual(['painted', 'wave']);
  });

  it('keeps a header above a hero whose raised label lies further down (Stripe, 1.8.24)', () => {
    const header = raw('header', { position: 'relative', zIndex: '2', width: 1440, height: 76 });
    const hero = raw('hero', { y: 76, width: 1440, height: 685, children: [
      raw('wave', { position: 'absolute', zIndex: '1', width: 1440, height: 761 }),
      raw('label', { position: 'relative', zIndex: '2', y: 197, width: 1024, height: 21 }),
    ] });
    expect(sortByVisualStackingOrder([header, hero]).map((n) => n.id)).toEqual(['hero', 'header']);
  });

  it('keeps tab links above the highlight placed before their list (Al Jazeera, 1.8.24)', () => {
    const highlight = raw('highlight', { position: 'absolute' });
    const word = (id: string) => ({ ...raw(id), text: id }) as RawElementNode;
    const list = raw('list', { display: 'flex', children: [raw('item', { children: [raw('link', { position: 'relative', children: [word('label')] })] })] });
    expect(sortByVisualStackingOrder([highlight, list]).map((n) => n.id)).toEqual(['highlight', 'list']);
    // Text of its own stays under the positioned sibling, and so does the wrapper.
    const plain = raw('plain', { children: [word('text'), ...list.children] });
    expect(sortByVisualStackingOrder([highlight, plain]).map((n) => n.id)).toEqual(['plain', 'highlight']);
  });

  it('paints a positioned picture over the plain one in the same grid cell (Tailwind, 1.8.24)', () => {
    const picture = (id: string, geometry = {}) => ({ ...raw(id, geometry), media: { tagName: 'IMG' } }) as unknown as RawElementNode;
    const light = raw('light', { children: [picture('light-img', { position: 'absolute' })] });
    const dark = raw('dark', { children: [picture('dark-img')] });
    const badge = raw('badge', { children: [picture('badge-img', { position: 'absolute' })] });
    expect(sortByVisualStackingOrder([light, dark, badge], 'grid').map((n) => n.id)).toEqual(['dark', 'light', 'badge']);
    expect(sortByVisualStackingOrder([badge, light], 'grid').map((n) => n.id)).toEqual(['badge', 'light']);
  });

  it('keeps a tile\'s raised words above the picture behind them, also in Auto Layout (Apple, 1.8.24)', () => {
    const word = (id: string) => ({ ...raw(id), text: id }) as RawElementNode;
    const link = raw('link', { position: 'absolute', zIndex: '3' });
    const copy = raw('copy', { position: 'relative', display: 'flex', children: [
      raw('title', { position: 'relative', zIndex: '2', children: [word('HomeView')] }), raw('buttons', { zIndex: '3', children: [word('Buy')] }),
    ] });
    const picture = raw('picture', { position: 'absolute', bg: 'rgb(0, 0, 0)' });
    const order = ['picture', 'copy', 'link'];
    expect(sortByVisualStackingOrder([link, copy, picture], 'flex').map((n) => n.id)).toEqual(order);
    expect(placeOverlays([link, copy, picture], 'flex').map((n) => n.id)).toEqual(order);
    // Flowing children keep their layout order whatever their z-index.
    const front = raw('front', { position: 'relative', zIndex: '5' });
    expect(placeOverlays([front, picture, copy], 'flex').map((n) => n.id)).toEqual(['picture', 'front', 'copy']);
    // Words that are not raised stay under the picture.
    const plain = raw('plain', { children: [word('text'), ...copy.children] });
    expect(sortByVisualStackingOrder([plain, picture]).map((n) => n.id)).toEqual(['plain', 'picture']);
  });

  it('keeps the first-line offset of inline text that starts mid-line', () => {
    const t = mapTypography({
      fontFamily: 'sohne-var', fontSize: 32, fontWeight: '300', fontStyle: 'normal', lineHeight: '35.2px',
      letterSpacing: 'normal', textAlign: 'start', textTransform: 'none', textDecoration: 'none',
      color: '#64748d', whiteSpace: 'normal', wordBreak: 'normal',
      measuredLines: [{ start: 0, width: 139, x: 593 }, { start: 10, width: 705, x: 0 }],
    });
    expect(t.paragraphIndentPx).toBe(593);
  });
});
