import { describe, expect, it } from 'vitest';
import { mapTypography, sortByVisualStackingOrder } from '@web2figma/converter';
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
