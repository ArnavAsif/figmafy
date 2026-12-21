import { describe, expect, it } from 'vitest';
import { cssLength, placeGradientLayer } from '../packages/converter/src/backgroundLayers.js';

describe('1.8.18 gradient background layers', () => {
  it('evaluates computed CSS lengths', () => {
    expect(cssLength('12px', 100)).toBe(12);
    expect(cssLength('50%', 80)).toBe(40);
    expect(cssLength('calc(100% - 4px)', 50)).toBe(46);
    expect(cssLength('min(100%, 18.9px)', 13)).toBe(13);
    expect(cssLength('max(10px, 2em)', 10)).toBeUndefined();
  });

  it('skips a hover underline that has no width yet (Shopify reversed-link)', () => {
    expect(placeGradientLayer('0px 1px', '100% min(100%, 18.9px)', 'no-repeat', 74, 14, true)).toEqual({ kind: 'skip' });
  });

  it('draws a visible underline as a strip at the bottom of the box', () => {
    expect(placeGradientLayer('100% 1px', '0% 100%', 'no-repeat', 74, 14, true))
      .toEqual({ kind: 'strip', x: 0, y: 13, width: 74, height: 1 });
  });

  it('keeps a full-size gradient as a fill and drops fine tiled patterns', () => {
    expect(placeGradientLayer('auto', '0% 0%', 'repeat', 300, 200, false)).toEqual({ kind: 'full' });
    expect(placeGradientLayer('cover', '50% 50%', 'no-repeat', 300, 200, false)).toEqual({ kind: 'full' });
    expect(placeGradientLayer('20px 20px', '0% 0%', 'repeat', 300, 200, false)).toEqual({ kind: 'skip' });
    // A solid colour tiled across one axis is a band.
    expect(placeGradientLayer('20px 2px', '0% 50%', 'repeat-x', 300, 20, true))
      .toEqual({ kind: 'strip', x: 0, y: 9, width: 300, height: 2 });
  });
});

describe('1.8.18 fallback outlines', () => {
  it('caches Inter outlines for fonts Figma may lack, not for fonts it ships', { timeout: 30_000 }, async () => {
    const { needsFallbackOutlines } = await import('../apps/chrome-extension/src/capture/webFonts.js');
    const web = new Set(['gtstandard-m']);
    expect(needsFallbackOutlines('Segoe UI', web)).toBe(true);
    expect(needsFallbackOutlines('"Avenir"', web)).toBe(true);
    expect(needsFallbackOutlines('GTStandard-M', web)).toBe(true);
    expect(needsFallbackOutlines('Roboto', web)).toBe(false);
    // 1.8.19: Arial is an operating system font, not one Figma serves. A
    // Figma without it showed Coralcase's Arial labels as blank text.
    expect(needsFallbackOutlines('Arial', web)).toBe(true);
    expect(needsFallbackOutlines('sans-serif', web)).toBe(false);
  });
});

describe('1.8.18 scroll-driven CSS variables', () => {
  it('keeps the values seen when an element was most fully on screen', async () => {
    const { mergeScrollVarSample, visibleShare } = await import('../apps/chrome-extension/src/capture/scrollVars.js');
    expect(visibleShare(900, 1758, 900)).toBe(0);
    expect(visibleShare(450, 1308, 900)).toBeCloseTo(450 / 858);
    expect(visibleShare(-100, 3000, 900)).toBe(1);
    // Docker's footer: --footer-p is 0 at the top of the page and 1 at the end.
    let pose = mergeScrollVarSample(undefined, { '--footer-p': '0.0000' }, 0);
    pose = mergeScrollVarSample(pose, { '--footer-p': '0.4' }, 0.5);
    pose = mergeScrollVarSample(pose, { '--footer-p': '1' }, 1);
    pose = mergeScrollVarSample(pose, { '--footer-p': '1' }, 1);
    expect(pose).toEqual({ values: { '--footer-p': '1' }, visible: 1, changed: true });
    // A hero seen whole at the top keeps its first values.
    let hero = mergeScrollVarSample(undefined, { '--y': '0px' }, 1);
    hero = mergeScrollVarSample(hero, { '--y': '-40px' }, 0.6);
    expect(hero.values).toEqual({ '--y': '0px' });
  });
});

describe('1.8.18 one-line flex rows', () => {
  it('does not let Figma re-wrap a flex-wrap row the browser drew on one line', async () => {
    const { mapLayout } = await import('@web2figma/converter');
    const { DEFAULT_CAPTURE_OPTIONS } = await import('@web2figma/shared-schema');
    const child = (x: number, y: number) => ({
      geometry: { x, y, width: 100, height: 40, position: 'static', margin: { top: 0, right: 0, bottom: 0, left: 0 } },
      layout: { display: 'block', flexGrow: 0 }, visual: { visibility: 'visible' },
      typography: {}, children: [], tag: 'div',
    });
    const row = {
      tag: 'div', children: [child(0, 0), child(120, 0)],
      geometry: { x: 0, y: 0, width: 240, height: 40, position: 'static', margin: { top: 0, right: 0, bottom: 0, left: 0 }, padding: { top: 0, right: 0, bottom: 0, left: 0 } },
      layout: { display: 'flex', flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'normal', alignItems: 'normal', rowGap: 0, columnGap: 20 },
      visual: { visibility: 'visible' }, typography: {},
    };
    expect(mapLayout(row as unknown as Parameters<typeof mapLayout>[0], DEFAULT_CAPTURE_OPTIONS).layoutWrap).not.toBe('WRAP');
  });
});
