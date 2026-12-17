import { describe, expect, it } from 'vitest';
import {
  convertCaptureToDesign,
  mapLayout,
  mapTypography,
  parseBoxShadows,
  parseCssColor,
  parseCssGradient,
} from '@web2figma/converter';
import {
  DEFAULT_CAPTURE_OPTIONS,
  type RawCaptureDocument,
  type RawElementNode,
} from '@web2figma/shared-schema';

function makeRawNode(overrides: Partial<RawElementNode> = {}): RawElementNode {
  return {
    id: 'n-1',
    tag: 'div',
    classNames: [],
    geometry: {
      x: 0,
      y: 0,
      width: 200,
      height: 100,
      top: 0,
      right: 200,
      bottom: 100,
      left: 0,
      margin: { top: 0, right: 0, bottom: 0, left: 0 },
      padding: { top: 0, right: 0, bottom: 0, left: 0 },
      boxSizing: 'border-box',
      position: 'static',
      zIndex: 'auto',
      transform: 'none',
    },
    typography: {
      fontFamily: 'Inter, sans-serif',
      fontSize: 16,
      fontWeight: '400',
      fontStyle: 'normal',
      lineHeight: '24px',
      letterSpacing: 'normal',
      textAlign: 'left',
      textTransform: 'none',
      textDecoration: 'none',
      color: 'rgb(15, 23, 42)',
      whiteSpace: 'normal',
      wordBreak: 'normal',
    },
    visual: {
      backgroundColor: 'rgba(0, 0, 0, 0)',
      backgroundImage: 'none',
      backgroundSize: 'auto',
      backgroundPosition: '0% 0%',
      backgroundRepeat: 'repeat',
      opacity: 1,
      borderTop: { width: 0, style: 'none', color: 'transparent' },
      borderRight: { width: 0, style: 'none', color: 'transparent' },
      borderBottom: { width: 0, style: 'none', color: 'transparent' },
      borderLeft: { width: 0, style: 'none', color: 'transparent' },
      borderRadius: { topLeft: 0, topRight: 0, bottomRight: 0, bottomLeft: 0 },
      boxShadow: 'none',
      outline: 'none',
      overflowX: 'visible',
      overflowY: 'visible',
      visibility: 'visible',
      mixBlendMode: 'normal',
      filter: 'none',
      backdropFilter: 'none',
      clipPath: 'none',
    },
    layout: {
      display: 'block',
      flexDirection: 'row',
      flexWrap: 'nowrap',
      justifyContent: 'normal',
      alignItems: 'normal',
      alignSelf: 'auto',
      flexGrow: 0,
      flexShrink: 1,
      rowGap: 0,
      columnGap: 0,
      gridTemplateColumns: 'none',
      gridTemplateRows: 'none',
      gridAutoFlow: 'row',
    },
    children: [],
    ...overrides,
  };
}

describe('converter CSS-to-Figma engine', () => {
  it('preserves centered grid badges and offset wrapping navigation at their browser coordinates', () => {
    const badge = makeRawNode();
    Object.assign(badge.geometry, { x: 30, y: 65, width: 50, height: 30 });
    const parent = makeRawNode({ children: [badge] });
    Object.assign(parent.layout, { display: 'grid', gridTemplateColumns: '200px' });
    expect(mapLayout(parent, DEFAULT_CAPTURE_OPTIONS).layoutMode).toBe('NONE');
    const link = makeRawNode();
    Object.assign(link.geometry, { x: 90, y: 65, width: 50, height: 30 });
    parent.children.push(link);
    Object.assign(parent.layout, { display: 'flex', flexWrap: 'wrap' });
    expect(mapLayout(parent, DEFAULT_CAPTURE_OPTIONS).layoutMode).toBe('NONE');
  });

  it('keeps a single arrow at the end of a wrapping button row', () => {
    const arrow = makeRawNode({ id: 'arrow' });
    Object.assign(arrow.geometry, { x: 352.66, width: 50, height: 50 });
    const row = makeRawNode({ children: [arrow] });
    Object.assign(row.geometry, { width: 402.66, height: 50 });
    Object.assign(row.layout, { display: 'flex', flexWrap: 'wrap', justifyContent: 'flow-end' });
    expect(mapLayout(row, DEFAULT_CAPTURE_OPTIONS)).toMatchObject({
      layoutMode: 'HORIZONTAL', primaryAxisAlignItems: 'MAX', layoutWrap: 'NO_WRAP',
    });
    row.layout.justifyContent = 'normal';
    expect(mapLayout(row, DEFAULT_CAPTURE_OPTIONS).layoutMode).toBe('NONE');
  });

  it('parses CSS color formats accurately', () => {
    expect(parseCssColor('#2563eb')).toEqual({
      r: 37 / 255,
      g: 99 / 255,
      b: 235 / 255,
      a: 1,
    });
    expect(parseCssColor('rgba(255, 0, 0, 0.5)')).toEqual({ r: 1, g: 0, b: 0, a: 0.5 });
    expect(parseCssColor('rgb(0 128 255 / 50%)')).toEqual({
      r: 0,
      g: 128 / 255,
      b: 1,
      a: 0.5,
    });
    expect(parseCssColor('hsl(120, 100%, 50%)')?.g).toBeCloseTo(1, 3);
    expect(parseCssColor('transparent')?.a).toBe(0);
  });

  it('parses CSS linear and radial gradients', () => {
    const linear = parseCssGradient('linear-gradient(135deg, #2563eb 0%, #7c3aed 100%)');
    expect(linear?.type).toBe('GRADIENT_LINEAR');
    expect(linear?.gradientStops).toHaveLength(2);
    expect(linear?.gradientStops[0]?.position).toBe(0);
    expect(linear?.gradientStops[1]?.position).toBe(1);

    const radial = parseCssGradient('radial-gradient(circle, #ffffff, #000000)');
    expect(radial?.type).toBe('GRADIENT_RADIAL');
    expect(radial?.gradientStops).toHaveLength(2);
  });

  it('parses multiple CSS box-shadows including inset', () => {
    const effects = parseBoxShadows(
      '0px 4px 12px -2px rgba(15, 23, 42, 0.12), inset 0px 1px 0px rgba(255, 255, 255, 0.5)',
    );
    expect(effects).toHaveLength(2);
    expect(effects[0]?.type).toBe('DROP_SHADOW');
    expect(effects[0]?.radius).toBe(12);
    expect(effects[0]?.spread).toBe(-2);
    expect(effects[1]?.type).toBe('INNER_SHADOW');
  });

  it('maps typography including system font stacks, weights, line-height, and spacing', () => {
    const mapped = mapTypography({
      fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
      fontSize: 24,
      fontWeight: 'bold',
      fontStyle: 'italic',
      lineHeight: '32px',
      letterSpacing: '-0.02em',
      textAlign: 'center',
      textTransform: 'uppercase',
      textDecoration: 'underline',
      color: '#0f172a',
      whiteSpace: 'normal',
      wordBreak: 'normal',
    });
    expect(mapped.fontFamily).toBe('Segoe UI');
    expect(mapped.fontWeight).toBe(700);
    expect(mapped.fontStyle).toBe('ITALIC');
    expect(mapped.lineHeightPx).toBe(32);
    expect(mapped.letterSpacingPx).toBeCloseTo(-0.48, 2);
    expect(mapped.textAlignHorizontal).toBe('CENTER');
    expect(mapped.textTransform).toBe('UPPER');
    expect(mapped.textDecoration).toBe('UNDERLINE');
  });

  it('keeps commas inside quoted font names and preserves CSS fallback order', () => {
    const mapped = mapTypography({
      ...makeRawNode().typography,
      fontFamily: '"Site, Sans", "Brand Text", Arial, sans-serif',
    });
    expect(mapped.fontFamily).toBe('Site, Sans');
    expect(mapped.fontFallbacks).toEqual(['Brand Text', 'Arial', 'sans-serif']);
  });

  it('maps clean Flexbox rows to HORIZONTAL Auto Layout and protects overlapping children', () => {
    const childA = makeRawNode({
      id: 'c1',
      geometry: { ...makeRawNode().geometry, x: 16, y: 12, width: 80, height: 40 },
    });
    const childB = makeRawNode({
      id: 'c2',
      geometry: { ...makeRawNode().geometry, x: 112, y: 12, width: 80, height: 40 },
    });

    const flexParent = makeRawNode({
      geometry: {
        ...makeRawNode().geometry,
        width: 208,
        height: 64,
        padding: { top: 12, right: 16, bottom: 12, left: 16 },
      },
      layout: {
        ...makeRawNode().layout,
        display: 'flex',
        flexDirection: 'row',
        justifyContent: 'space-between',
        alignItems: 'center',
        columnGap: 16,
      },
      children: [childA, childB],
    });

    const mapped = mapLayout(flexParent, DEFAULT_CAPTURE_OPTIONS);
    expect(mapped.layoutMode).toBe('HORIZONTAL');
    expect(mapped.primaryAxisAlignItems).toBe('SPACE_BETWEEN');
    expect(mapped.counterAxisAlignItems).toBe('CENTER');
    expect(mapped.itemSpacing).toBe(16);
    expect(mapped.padding).toEqual({ top: 12, right: 16, bottom: 12, left: 16 });
  });

  it('preserves 2D CSS Grid coordinates inside Frame with gridInfo metadata', () => {
    const gridNode = makeRawNode({
      layout: {
        ...makeRawNode().layout,
        display: 'grid',
        gridTemplateColumns: '300px 300px 300px',
        gridTemplateRows: '200px 200px',
        columnGap: 24,
        rowGap: 24,
      },
      children: [makeRawNode({ id: 'g1' }), makeRawNode({ id: 'g2' })],
    });

    const mapped = mapLayout(gridNode, DEFAULT_CAPTURE_OPTIONS);
    expect(mapped.layoutMode).toBe('NONE');
    expect(mapped.autoLayoutHint.detected).toBe(true);
    expect(mapped.gridInfo?.columnGap).toBe(24);
  });

  it('collapses redundant unstyled wrapper divs while preserving coordinates', () => {
    const leafText = makeRawNode({
      id: 'leaf-h1',
      tag: 'h1',
      text: 'Hello World',
      geometry: { ...makeRawNode().geometry, x: 50, y: 40, width: 300, height: 44 },
    });
    const unstyledWrapper = makeRawNode({
      id: 'wrap-1',
      tag: 'div',
      geometry: { ...makeRawNode().geometry, x: 20, y: 20, width: 400, height: 100 },
      children: [leafText],
    });
    const root = makeRawNode({
      id: 'root',
      tag: 'body',
      geometry: { ...makeRawNode().geometry, x: 0, y: 0, width: 1440, height: 900 },
      children: [unstyledWrapper],
    });

    const capture: RawCaptureDocument = {
      captureVersion: '1.0.0',
      capturedAt: new Date().toISOString(),
      url: 'https://example.com',
      domain: 'example.com',
      title: 'Optimize Test',
      mode: 'full-page',
      viewport: {
        preset: 'desktop',
        width: 1440,
        height: 900,
        devicePixelRatio: 1,
        simulated: false,
      },
      pageDimensions: { width: 1440, height: 900, originX: 0, originY: 0 },
      options: DEFAULT_CAPTURE_OPTIONS,
      root,
      assets: {},
      fontsDetected: ['Inter'],
      warnings: [],
      stats: {
        totalElements: 3,
        textNodes: 1,
        imageNodes: 0,
        svgNodes: 0,
        unsupportedElements: 0,
        missingAssets: 0,
        embeddedAssets: 0,
        durationMs: 5,
        truncated: false,
      },
    };

    const design = convertCaptureToDesign(capture);
    // Unstyled wrapper collapsed; leaf heading promoted directly under root with exact coordinates (50, 40)
    expect(design.root.children).toHaveLength(1);
    expect(design.root.children[0]?.type).toBe('TEXT');
    expect(design.root.children[0]?.x).toBe(50);
    expect(design.root.children[0]?.y).toBe(40);
  });
});
