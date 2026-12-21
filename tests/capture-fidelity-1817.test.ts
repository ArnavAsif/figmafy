import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { entersFromBelow, settleScrollTransforms } from '../apps/chrome-extension/src/capture/captureState.js';
import { settledScrollPose, transformDeviation, type ScrollTransform } from '../apps/chrome-extension/src/capture/fullPageCapture.js';

// Node has no DOMMatrix. This reads the matrix() strings getComputedStyle returns.
class Matrix {
  a = 1; b = 0; c = 0; d = 1; e = 0; f = 0; is2D = true;
  constructor(value: string) {
    if (value === 'none') return;
    const m = /^matrix\(([^)]+)\)$/.exec(value);
    if (!m) throw new SyntaxError(value);
    [this.a, this.b, this.c, this.d, this.e, this.f] = m[1]!.split(',').map(Number) as [number, number, number, number, number, number];
  }
}

const pose = (value: string, more: Partial<ScrollTransform> = {}): ScrollTransform => ({
  value, deviation: transformDeviation(value) ?? Infinity, furthest: transformDeviation(value) ?? Infinity,
  vertical: true, belowFold: false, ...more,
});

describe('1.8.17 scroll-linked reveals', () => {
  beforeEach(() => vi.stubGlobal('DOMMatrixReadOnly', Matrix));
  afterEach(() => vi.unstubAllGlobals());

  it('measures only vertical translate and uniform scale', () => {
    expect(transformDeviation('none')).toBe(0);
    expect(transformDeviation('matrix(1, 0, 0, 1, 0, 120)')).toBe(120);
    expect(transformDeviation('matrix(0.96, 0, 0, 0.96, 0, 0)')).toBeCloseTo(8);
    // Sideways movement (carousels, marquees) and rotation are left alone.
    expect(transformDeviation('matrix(1, 0, 0, 1, -320, 0)')).toBeNull();
    expect(transformDeviation('matrix(0.7, 0.7, -0.7, 0.7, 0, 0)')).toBeNull();
  });

  it('recognises entrances that wait below or slightly smaller', () => {
    expect(entersFromBelow('matrix(1, 0, 0, 1, 0, 120)')).toBe(true);
    expect(entersFromBelow('matrix(0.96, 0, 0, 0.96, 0, 0)')).toBe(true);
    expect(entersFromBelow('none')).toBe(false);
    expect(entersFromBelow('matrix(1, 0, 0, 1, 0, -40)')).toBe(false);
    expect(entersFromBelow('matrix(1, 0, 0, 1, 0, 600)')).toBe(false);
    expect(entersFromBelow('matrix(1, 0, 0, 1, 30, 20)')).toBe(false);
  });

  it('captures a reveal at rest, even when the page scripts never ran', () => {
    // Docker: 120px eased to 18px while the sweep passed it.
    expect(settledScrollPose(pose('matrix(1, 0, 0, 1, 0, 18)', { furthest: 120 }))).toEqual({ value: 'none', deviation: 0 });
    // A covered window pauses the scripts: still 120px, but first seen below the fold.
    expect(settledScrollPose(pose('matrix(1, 0, 0, 1, 0, 120)', { belowFold: true }))).toEqual({ value: 'none', deviation: 0 });
    // A static offset at the top of the page is kept.
    expect(settledScrollPose(pose('matrix(1, 0, 0, 1, 0, 40)'))).toMatchObject({ value: 'matrix(1, 0, 0, 1, 0, 40)' });
  });

  it('puts scroll-linked sections back at rest and restores them afterwards', () => {
    const styles = new Map<string, [string, string]>([['transform', ['translateY(120px)', '']]]);
    const el = {
      isConnected: true,
      closest: () => null,
      style: {
        getPropertyValue: (k: string) => styles.get(k)?.[0] ?? '',
        getPropertyPriority: (k: string) => styles.get(k)?.[1] ?? '',
        setProperty: (k: string, v: string, p = '') => styles.set(k, [v, p]),
      },
    } as unknown as HTMLElement;
    vi.stubGlobal('getComputedStyle', () => ({ transform: styles.get('transform')![0] === 'none' ? 'none' : 'matrix(1, 0, 0, 1, 0, 120)' }));
    const restore = settleScrollTransforms(new Map([[el, pose('matrix(1, 0, 0, 1, 0, 120)', { belowFold: true })]]),
      transformDeviation, settledScrollPose);
    expect(styles.get('transform')).toEqual(['none', 'important']);
    restore();
    expect(styles.get('transform')).toEqual(['translateY(120px)', '']);
  });
});

describe('1.8.17 mask icons', () => {
  it('places the mask image like CSS mask-size and mask-position', async () => {
    const { placeMask } = await import('../apps/chrome-extension/src/capture/maskIcons.js');
    // Docker's search icon: a 24px SVG centered in a 36px button.
    expect(placeMask({ size: '24px 24px', position: 'center' }, 36, 36, 24, 24)).toEqual({ x: 6, y: 6, w: 24, h: 24 });
    expect(placeMask({ size: 'contain', position: '50% 50%' }, 40, 20, 10, 10)).toEqual({ x: 10, y: 0, w: 20, h: 20 });
    expect(placeMask({ size: '100%', position: '0% 0%' }, 30, 30, 12, 6)).toEqual({ x: 0, y: 0, w: 30, h: 15 });
    expect(placeMask({ size: 'auto', position: 'right bottom' }, 20, 20, 10, 10)).toEqual({ x: 10, y: 10, w: 10, h: 10 });
  });
});

describe('1.8.17 pseudo content', () => {
  it('draws only the part of content before the alt text slash', async () => {
    const { parsePseudoContent } = await import('../apps/chrome-extension/src/capture/styleExtractor.js');
    expect(parsePseudoContent('"\uf301" / ""')).toBe('\uf301');
    expect(parsePseudoContent('"→"')).toBe('→');
    expect(parsePseudoContent('"a" "b"')).toBe('ab');
    expect(parsePseudoContent('"say \\"hi\\""')).toBe('say "hi"');
    expect(parsePseudoContent('""')).toBe('');
    expect(parsePseudoContent('counter(item)')).toBeNull();
    expect(parsePseudoContent('none')).toBeNull();
  });
});

describe('1.8.17 mask icon parsing', () => {
  it('reads a data URI mask with quotes and commas inside', async () => {
    const { singleMaskUrl, svgSize } = await import('../apps/chrome-extension/src/capture/maskIcons.js');
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="m21 21-4.3-4.3"/></svg>';
    const computed = `url("data:image/svg+xml;utf8,${svg.replace(/"/g, '\\"')}")`;
    expect(singleMaskUrl(computed)).toBe(`data:image/svg+xml;utf8,${svg}`);
    expect(singleMaskUrl('url(icon.svg)')).toBe('icon.svg');
    expect(singleMaskUrl('url("a.svg"), linear-gradient(red, blue)')).toBeUndefined();
    expect(singleMaskUrl('linear-gradient(black, transparent)')).toBeUndefined();
    expect(svgSize(svg)).toEqual({ width: 24, height: 24 });
    expect(svgSize('<svg width="20" viewBox="0 0 10 5">')).toEqual({ width: 20, height: 10 });
  });
});
