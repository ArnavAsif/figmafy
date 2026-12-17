// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { captureVisibleSurfaces } from '../apps/chrome-extension/src/capture/captureEmbeds.js';
import { collectImages } from '../apps/chrome-extension/src/export/figmaImages.js';
import { figmaLayers } from '../apps/chrome-extension/src/export/figmaLayers.js';
import {
  extractTransformRotation,
  mapBlendMode,
  parseCssBackgroundLayers,
  parseTextShadows,
  sortByVisualStackingOrder,
} from '@web2figma/converter';
import {
  DEFAULT_CAPTURE_OPTIONS,
  validateWeb2FigmaDocument,
  type DesignNode,
  type RawElementNode,
} from '@web2figma/shared-schema';
import { executeWebsiteCapture } from '../apps/chrome-extension/src/capture/captureOrchestrator.js';
import { CaptureStateMachine } from '../apps/chrome-extension/src/capture/stateMachine.js';
import { FigmaDesignImporter } from '../apps/figma-plugin/src/importer/importOrchestrator.js';
import { DEFAULT_FIGMA_IMPORT_OPTIONS } from '../apps/figma-plugin/src/messages.js';

function assignRect(el: Element, x: number, y: number, width: number, height: number): void {
  Object.defineProperty(el, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      x,
      y,
      left: x,
      top: y,
      right: x + width,
      bottom: y + height,
      width,
      height,
      toJSON: () => ({}),
    }),
  });
}

function findNode(root: DesignNode, predicate: (n: DesignNode) => boolean): DesignNode | undefined {
  if (predicate(root)) return root;
  for (const child of root.children) {
    const found = findNode(child, predicate);
    if (found) return found;
  }
  return undefined;
}

function installAdvancedMockFigma() {
  const createdNodes: Array<Record<string, unknown>> = [];
  const rangeCalls: Array<{ method: string; start: number; end: number; value: unknown }> = [];

  const makeBase = (type: string) => {
    const children: Array<Record<string, unknown>> = [];
    const pluginData: Record<string, string> = {};
    const node: Record<string, unknown> = {
      type,
      id: String(createdNodes.length),
      name: '',
      x: 0,
      y: 0,
      width: 100,
      height: 100,
      opacity: 1,
      rotation: 0,
      blendMode: 'PASS_THROUGH',
      fills: [],
      strokes: [],
      effects: [],
      children,
      removed: false,
      resize(w: number, h: number) {
        this.width = w;
        this.height = h;
      },
      appendChild(child: Record<string, unknown>) {
        children.push(child);
      },
      setPluginData(k: string, v: string) {
        pluginData[k] = v;
      },
      remove() {
        this.removed = true;
      },
    };
    createdNodes.push(node);
    return node;
  };

  const page = makeBase('PAGE');
  page.selection = [];
  page.flowStartingPoints = [{ nodeId: 'existing', name: 'Original flow' }];

  const mockFigma = {
    currentPage: page,
    viewport: { scrollAndZoomIntoView: () => {} },
    createFrame: () => makeBase('FRAME'),
    createRectangle: () => makeBase('RECTANGLE'),
    createEllipse: () => makeBase('ELLIPSE'),
    createLine: () => makeBase('LINE'),
    createText: () => {
      const t = makeBase('TEXT');
      t.characters = '';
      t.setRangeFontName = (s: number, e: number, v: unknown) =>
        rangeCalls.push({ method: 'fontName', start: s, end: e, value: v });
      t.setRangeFontSize = (s: number, e: number, v: unknown) =>
        rangeCalls.push({ method: 'fontSize', start: s, end: e, value: v });
      t.setRangeFills = (s: number, e: number, v: unknown) =>
        rangeCalls.push({ method: 'fills', start: s, end: e, value: v });
      t.setRangeTextDecoration = (s: number, e: number, v: unknown) =>
        rangeCalls.push({ method: 'decoration', start: s, end: e, value: v });
      t.setRangeLetterSpacing = (s: number, e: number, v: unknown) =>
        rangeCalls.push({ method: 'letterSpacing', start: s, end: e, value: v });
      t.setRangeHyperlink = (s: number, e: number, v: unknown) =>
        rangeCalls.push({ method: 'hyperlink', start: s, end: e, value: v });
      return t;
    },
    createNodeFromSvg: (svg: string) => {
      const f = makeBase('FRAME');
      f.svgSource = svg;
      return f;
    },
    createImage: (bytes: Uint8Array) => ({ hash: `hash-${bytes.byteLength}` }),
    group: (nodes: Array<Record<string, unknown>>, parent: Record<string, unknown>) => {
      const g = makeBase('GROUP');
      g.children = nodes;
      (parent.children as Array<Record<string, unknown>>).push(g);
      return g;
    },
    loadFontAsync: async (font: { family: string; style: string }) => {
      const allowed = new Set(['Inter::Regular', 'Inter::Bold', 'Inter::Italic', 'Inter::Medium']);
      if (!allowed.has(`${font.family}::${font.style}`)) {
        throw new Error(`Unavailable font ${font.family} ${font.style}`);
      }
    },
  };

  (globalThis as Record<string, unknown>).figma = mockFigma;
  return { createdNodes, rangeCalls, page };
}

beforeEach(() => {
  document.body.innerHTML = '';
  document.title = 'Advanced Upgrade Test';
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 });
  window.scrollTo = (() => {}) as typeof window.scrollTo;
  const origGetComputedStyle = window.getComputedStyle.bind(window);
  window.getComputedStyle = ((el: Element, pseudo?: string | null) => {
    if (pseudo) return { content: 'none' } as CSSStyleDeclaration;
    const computed = origGetComputedStyle(el);
    // jsdom's cssstyle parser strips modern CSS properties like backdrop-filter & clip-path;
    // expose them faithfully from inline style attributes to match real Chrome CSSOM behavior.
    const rawStyleAttr = el.getAttribute('style') ?? '';
    const backdropMatch = /backdrop-filter\s*:\s*([^;]+)/i.exec(rawStyleAttr);
    const clipMatch = /clip-path\s*:\s*([^;]+)/i.exec(rawStyleAttr);
    if (!backdropMatch && !clipMatch) return computed;

    return new Proxy(computed, {
      get(target, prop, receiver) {
        if (prop === 'clipPath' && clipMatch?.[1]) return clipMatch[1].trim();
        if (prop === 'getPropertyValue') {
          return (name: string) => {
            if (name === 'backdrop-filter' && backdropMatch?.[1]) return backdropMatch[1].trim();
            if (name === 'clip-path' && clipMatch?.[1]) return clipMatch[1].trim();
            return target.getPropertyValue(name);
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });
  }) as typeof window.getComputedStyle;
  assignRect(document.body, 0, 0, 1440, 1200);
});

describe('Advanced v1.1.0 Web2Figma Engine Upgrades', () => {
  it('crops only the exposed canvas from a 2x compositor frame and rejects a moving target', async () => {
    const el = document.body.appendChild(document.createElement('canvas'));
    assignRect(el, 130, 80, 440, 167);
    const bitmap = { width: 2880, height: 1800, close: vi.fn() };
    const drawImage = vi.fn(), save = vi.fn();
    const sendMessage = vi.fn(async () => ({ frame: 'data:image/png;base64,AQIDBA==' }));
    vi.stubGlobal('chrome', { runtime: { sendMessage } });
    vi.stubGlobal('createImageBitmap', async () => bitmap);
    const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
    const original = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
    Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => el });
    try {
      await captureVisibleSurfaces([el], save);
      expect(drawImage).toHaveBeenCalledWith(bitmap, 260, 160, 880, 334, 0, 0, 880, 334);
      expect(save).toHaveBeenCalledWith(el, expect.objectContaining({ width: 880, height: 334 }));
      sendMessage.mockImplementationOnce(async () => {
        assignRect(el, 130, 100, 440, 167);
        return { frame: 'data:image/png;base64,AQIDBA==' };
      });
      await captureVisibleSurfaces([el], save);
      expect(save).toHaveBeenCalledTimes(1);
      expect(bitmap.close).toHaveBeenCalledTimes(2);
    } finally {
      if (original) Object.defineProperty(document, 'elementFromPoint', original);
      else Reflect.deleteProperty(document, 'elementFromPoint');
      context.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('centers both wrapped lines of a mobile product button without applying the range offset twice', async () => {
    document.body.innerHTML = `<span style="display:flex;justify-content:center;align-items:center;
      background:green;padding:0 24px;text-align:center;font:700 16px/24px Inter">View Product</span>`;
    assignRect(document.querySelector('span')!, 25, 100, 149.5, 49);
    const lines = [new DOMRect(80.14, 102.5, 39.2, 20), new DOMRect(68.94, 126.5, 61.63, 20)];
    const createRange = document.createRange.bind(document);
    const ranges = vi.spyOn(document, 'createRange').mockImplementation(() => {
      const range = createRange();
      range.getClientRects = () => lines as unknown as DOMRectList;
      range.getBoundingClientRect = () => range.endOffset - range.startOffset === 1
        ? lines[range.startOffset < 5 ? 0 : 1]! : new DOMRect(68.94, 102.5, 61.63, 44);
      return range;
    });
    try {
      const design = await executeWebsiteCapture({
        options: { ...DEFAULT_CAPTURE_OPTIONS, scrollStepDelayMs: 1 },
        machine: new CaptureStateMachine(),
      });
      const label = findNode(design.root, n => n.text === 'View Product')!;
      expect(label).toMatchObject({ x: 24, width: 101.5, typography: {
        textAlignHorizontal: 'CENTER', expectedLineCount: 2,
      } });
      const images = await collectImages(design, true);
      const layers = figmaLayers(design.root, images.refs, images.blobs, images.vectors);
      const text = layers.find(n => n.type === 'TEXT' && n.name === label.name);
      expect(text).toMatchObject({ derivedTextData: { baselines: [
        { firstCharacter: 0, position: { x: expect.closeTo(31.15, 2) } },
        { firstCharacter: 5, position: { x: expect.closeTo(19.935, 2) } },
      ] } });
    } finally {
      ranges.mockRestore();
    }
  });

  it('clips rotated CSS end caps and centers a padded flex label on native paste', async () => {
    document.body.innerHTML = `
      <div id="cap" style="background-color:black;rotate:180deg;clip-path:circle(100% at 0% 0%)"></div>
      <div id="pill" style="display:flex;justify-content:center;align-items:center">
        <span style="display:block;padding:14px 24px;line-height:13px;font-size:13px;text-align:center;white-space:nowrap">Hotel</span>
      </div>`;
    assignRect(document.getElementById('cap')!, 176, 120, 123, 67);
    assignRect(document.getElementById('pill')!, 0, 200, 144, 41);
    assignRect(document.querySelector('span')!, 0, 200, 144, 41);
    const design = await executeWebsiteCapture({
      options: { ...DEFAULT_CAPTURE_OPTIONS, generateAutoLayoutHints: true, scrollStepDelayMs: 1 },
      machine: new CaptureStateMachine(),
    });
    const cap = findNode(design.root, n => n.metadata?.sourceId === 'cap');
    expect(cap).toMatchObject({ type: 'VECTOR', rotation: 180, clipping: true });
    const label = findNode(design.root, n => n.text === 'Hotel');
    expect(label).toMatchObject({ height: 41, typography: { textAlignVertical: 'CENTER' } });
    const images = await collectImages(design, true);
    const layers = figmaLayers(design.root, images.refs, images.blobs, images.vectors);
    const frame = layers.find(n => n.name === cap!.name);
    expect(frame).toMatchObject({ type: 'FRAME', frameMaskDisabled: false, size: { x: 123, y: 67 },
      transform: { m00: -1, m11: -1, m02: 299, m12: 187 } });
    expect(layers.find(n => n.type === 'TEXT' && n.name === label!.name))
      .toMatchObject({ textAlignVertical: 'CENTER', textAlignHorizontal: 'CENTER' });
    const { createdNodes } = installAdvancedMockFigma();
    await new FigmaDesignImporter().importDocument(design, {}, {}, DEFAULT_FIGMA_IMPORT_OPTIONS, () => {});
    expect(createdNodes.find(n => n.name === cap!.name))
      .toMatchObject({ clipsContent: true, rotation: -180, x: 299, y: 187 });
  });

  it('keeps only painted FAQ answers and scales text with its ancestors', async () => {
    document.body.innerHTML = `
      <details open><summary>First</summary><p>Visible answer</p></details>
      <details><summary>Second</summary><p>Hidden answer</p></details>
      <div style="height:0;overflow:hidden">Collapsed text</div>
      <div style="transform:matrix(0.67,0,0,0.67,0,0)">
        <span style="font-size:72px;line-height:57.6px;letter-spacing:1px">100%</span>
      </div>`;
    for (const el of document.body.querySelectorAll('*')) {
      assignRect(el, 0, 0, 360, el.textContent === 'Collapsed text' ? 0 : 50);
    }
    const design = await executeWebsiteCapture({
      options: { ...DEFAULT_CAPTURE_OPTIONS, scrollStepDelayMs: 1 },
      machine: new CaptureStateMachine(),
    });
    const text = (value: string) => findNode(design.root, n => n.text === value);
    expect(text('Visible answer')).toBeDefined();
    expect(text('Second')).toBeDefined();
    expect(text('Hidden answer')).toBeUndefined();
    expect(text('Collapsed text')).toBeUndefined();
    expect(text('100%')?.typography).toMatchObject({ fontSize: 48.24, letterSpacingPx: 0.67 });
    expect(text('100%')?.typography?.lineHeightPx).toBeCloseTo(38.59, 2);
  });

  it('keeps the grid navigation above its background, restores widgets and joins animated letters', async () => {
    document.body.innerHTML = `
      <header id="hdr" style="position:sticky;top:0">
        <div style="display:grid">
          <a style="z-index:2">Logo</a><nav style="z-index:2">Store</nav>
        </div>
        <div id="back" style="position:absolute;z-index:1;background-color:white"></div>
      </header>
      <p id="reveal"><span aria-hidden="true"><span>H</span><span>i</span> <span>A</span><span>B</span></span>!</p>
      <div id="onetrust-consent-sdk">Cookie settings</div>`;
    for (const element of document.body.querySelectorAll('*')) {
      assignRect(element, 0, 0, 540, 60);
      if (element.tagName === 'SPAN') (element as HTMLElement).style.display = 'inline';
    }
    const design = await executeWebsiteCapture({
      options: { ...DEFAULT_CAPTURE_OPTIONS, hideWidgets: true, scrollStepDelayMs: 1 },
      machine: new CaptureStateMachine(),
    });
    const header = findNode(design.root, n => n.metadata?.sourceId === 'hdr');
    expect(header?.children[0]?.metadata?.sourceId).toBe('back');
    expect(findNode(header!.children[1]!, n => n.text === 'Store')).toBeDefined();
    const text = findNode(design.root, n => n.metadata?.sourceId === 'reveal');
    expect(text?.text).toBe('Hi AB!');
    expect(text?.textRuns?.map(r => r.start)).toEqual([0, 1, 3, 4, 5]);
    expect(findNode(design.root, n => n.text === 'Cookie settings')).toBeUndefined();
    expect(getComputedStyle(document.getElementById('onetrust-consent-sdk')!).display).toBe('block');
  });

  it('maintains 100% backwards compatibility with v1.0.0 Web2Figma JSON documents', () => {
    const legacyV100 = {
      schemaVersion: '1.0.0',
      metadata: {
        schemaVersion: '1.0.0',
        generator: 'Web2Figma Chrome Extension 1.0.0',
        capturedAt: '2026-01-01T00:00:00.000Z',
        url: 'https://legacy.example.com',
        domain: 'legacy.example.com',
        title: 'Legacy Capture',
        mode: 'full-page',
        viewport: { preset: 'desktop', width: 1440, height: 900, devicePixelRatio: 1, simulated: false },
        pageWidth: 1440,
        pageHeight: 900,
        fontsDetected: ['Inter'],
      },
      root: {
        id: 'root',
        type: 'FRAME',
        name: 'Legacy (1440px)',
        x: 0,
        y: 0,
        width: 1440,
        height: 900,
        fills: [],
        strokes: [],
        effects: [],
        opacity: 1,
        cornerRadius: { topLeft: 0, topRight: 0, bottomRight: 0, bottomLeft: 0 },
        clipping: true,
        layoutMode: 'NONE',
        primaryAxisSizingMode: 'FIXED',
        counterAxisSizingMode: 'FIXED',
        padding: { top: 0, right: 0, bottom: 0, left: 0 },
        itemSpacing: 0,
        constraints: { horizontal: 'MIN', vertical: 'MIN' },
        children: [],
      },
      assets: {},
      stats: {
        totalNodes: 1,
        frameNodes: 1,
        textNodes: 0,
        imageNodes: 0,
        vectorNodes: 0,
        shapeNodes: 0,
        autoLayoutFrames: 0,
        unsupportedElements: 0,
        missingAssets: 0,
        embeddedAssets: 0,
      },
      warnings: [],
    };

    const result = validateWeb2FigmaDocument(legacyV100);
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
    expect(result.warnings.some((w) => w.path === '$.schemaVersion')).toBe(true);
  });

  it('parses multi-layer CSS backgrounds in bottom-to-top Figma paint order, blend modes, text shadows, and 2D rotations', () => {
    const layers = parseCssBackgroundLayers(
      'linear-gradient(180deg, rgba(0,0,0,0.4), rgba(0,0,0,0.8)), url("https://cdn.example.com/bg.jpg")',
    );
    expect(layers).toHaveLength(2);
    // CSS lists gradient on top, url on bottom -> Figma order reverses so url is index 0, gradient is index 1
    expect(layers[0]?.kind).toBe('url');
    expect(layers[1]?.kind).toBe('gradient');

    expect(mapBlendMode('multiply')).toBe('MULTIPLY');
    expect(mapBlendMode('overlay')).toBe('OVERLAY');
    expect(mapBlendMode('normal')).toBe('PASS_THROUGH');

    const textShadows = parseTextShadows('0px 2px 4px rgba(0, 0, 0, 0.35)');
    expect(textShadows).toHaveLength(1);
    expect(textShadows[0]?.type).toBe('DROP_SHADOW');
    expect(textShadows[0]?.radius).toBe(4);

    // 45-degree clockwise CSS matrix(cos45, sin45, -sin45, cos45, 0, 0)
    const rot = extractTransformRotation('matrix(0.707107, 0.707107, -0.707107, 0.707107, 0, 0)');
    expect(rot.rotationDeg).toBeCloseTo(45, 0);
    expect(rot.unsupported).toBeUndefined();

    // True 3D tilt (rotateX(45deg)) cannot be represented in 2D Figma and must report unsupported CSS
    const mat3d = extractTransformRotation(
      'matrix3d(1,0,0,0,0,0.7071,0.7071,0,0,-0.7071,0.7071,0,0,0,0,1)',
    );
    expect(mat3d.unsupported).toBeDefined();
  });

  it('sorts children into accurate CSS z-index stacking order', () => {
    const makeStub = (id: string, position: string, zIndex: string): RawElementNode =>
      ({
        id,
        tag: 'div',
        classNames: [],
        geometry: { position, zIndex },
      }) as unknown as RawElementNode;

    const sorted = sortByVisualStackingOrder([
      makeStub('modal', 'fixed', '50'),
      makeStub('bg-glow', 'absolute', '-1'),
      makeStub('main-flow', 'static', 'auto'),
      makeStub('sticky-nav', 'sticky', '10'),
      makeStub('rel-zero', 'relative', 'auto'),
    ]);

    expect(sorted.map((n) => n.id)).toEqual([
      'bg-glow',
      'main-flow',
      'rel-zero',
      'sticky-nav',
      'modal',
    ]);
  });

  it('consolidates rich inline text, detects ellipses, numbers repeated cards, captures Shadow DOM + video posters + backdrop blur, and imports into Figma', async () => {
    const pngDataUri =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

    document.body.innerHTML = `
      <header id="glass-nav" style="position:sticky;top:0;z-index:20;background-color:rgba(255,255,255,0.8);backdrop-filter:blur(12px);mix-blend-mode:multiply;">
        <div class="status-dot" style="width:20px;height:20px;border-radius:999px;background-color:#22c55e;"></div>
      </header>

      <section id="rich-hero">
        <p id="rich-para" style="font-size:16px;color:#0f172a;text-shadow:0px 1px 2px rgba(0,0,0,0.2);">
          Ship <strong style="font-weight:700;color:#2563eb;">faster</strong> with <a href="https://web2figma.dev" style="text-decoration:underline;color:#2563eb;">Web2Figma</a>
        </p>
        <div id="rotated-badge" style="transform:rotate(15deg);background-color:#2563eb;width:80px;height:32px;clip-path:url(#external-clip);"></div>
        <video id="demo-vid" poster="${pngDataUri}" style="width:480px;height:270px;object-fit:cover;"></video>
      </section>

      <section id="cards-grid">
        <article class="product-card" style="background-color:#ffffff;border:1px solid #e2e8f0;padding:16px;"><h3>Alpha</h3></article>
        <article class="product-card" style="background-color:#ffffff;border:1px solid #e2e8f0;padding:16px;"><h3>Beta</h3></article>
      </section>

      <div id="shadow-host"></div>
    `;

    // Attach real Open Shadow DOM web component
    const host = document.getElementById('shadow-host')!;
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `<div class="shadow-banner" style="background-color:#eff6ff;padding:12px;"><span>Inside Shadow DOM</span></div>`;

    // Assign deterministic bounding rects
    const set = (el: Element | null, x: number, y: number, w: number, h: number) => {
      if (el) assignRect(el, x, y, w, h);
    };
    set(document.getElementById('glass-nav'), 0, 0, 1440, 64);
    set(document.querySelector('.status-dot'), 20, 22, 20, 20);
    set(document.getElementById('rich-hero'), 0, 64, 1440, 420);
    set(document.getElementById('rich-para'), 32, 80, 500, 28);
    set(document.querySelector('#rich-para strong'), 70, 80, 50, 20);
    set(document.querySelector('#rich-para a'), 155, 80, 85, 20);
    set(document.getElementById('rotated-badge'), 32, 120, 80, 32);
    set(document.getElementById('demo-vid'), 32, 170, 480, 270);
    set(document.getElementById('cards-grid'), 0, 500, 1440, 220);
    const cards = document.querySelectorAll('.product-card');
    set(cards[0] ?? null, 32, 520, 300, 180);
    set(cards[1] ?? null, 356, 520, 300, 180);
    document.querySelectorAll('.product-card h3').forEach((h, i) => set(h, 48 + i * 324, 536, 120, 24));
    set(host, 0, 740, 1440, 80);
    set(shadow.querySelector('.shadow-banner'), 32, 750, 400, 50);
    set(shadow.querySelector('.shadow-banner span'), 44, 762, 160, 20);

    // Patch jsdom Range.getBoundingClientRect for mixed text nodes inside #rich-para
    const origCreateRange = document.createRange.bind(document);
    document.createRange = () => {
      const r = origCreateRange();
      r.getBoundingClientRect = () =>
        ({ x: 32, y: 80, left: 32, top: 80, right: 240, bottom: 100, width: 208, height: 20, toJSON: () => ({}) }) as DOMRect;
      return r;
    };

    const design = await executeWebsiteCapture({
      options: {
        ...DEFAULT_CAPTURE_OPTIONS,
        pauseAnimations: true,
        waitForFontsAndImages: true,
        includeShadowDom: true,
        captureVideoPosters: true,
        scrollStepDelayMs: 1,
      },
      machine: new CaptureStateMachine(),
    });

    // Animation pause style must have been cleaned up in finally
    expect(document.getElementById('web2figma-pause-animations')).toBeNull();

    // 1. Ellipse detected for circular status dot
    const dot = findNode(design.root, (n) => n.type === 'ELLIPSE');
    expect(dot).toBeDefined();

    // 2. Backdrop blur & multiply blendMode preserved on glass nav
    const nav = findNode(design.root, (n) => n.metadata?.sourceId === 'glass-nav');
    expect(nav?.blendMode).toBe('MULTIPLY');
    expect(nav?.effects.some((e) => e.type === 'BACKGROUND_BLUR' && e.radius === 12)).toBe(true);

    // 3. Rich inline text consolidated into single TEXT node with textRuns
    const richText = findNode(design.root, (n) => n.metadata?.sourceId === 'rich-para');
    expect(richText?.type).toBe('TEXT');
    expect(richText?.text).toContain('Ship');
    expect(richText?.text).toContain('faster');
    expect(richText?.text).toContain('Web2Figma');
    expect(richText?.textRuns?.length).toBeGreaterThanOrEqual(3);
    expect(richText?.textRuns?.some((r) => r.href?.startsWith('https://web2figma.dev'))).toBe(true);

    // 4. Video poster converted to IMAGE node with embedded asset
    const vid = findNode(design.root, (n) => n.metadata?.sourceId === 'demo-vid');
    expect(vid?.type).toBe('IMAGE');
    expect(vid?.imageAssetId).toBeDefined();

    // 5. Repeated sibling cards numbered cleanly ("01", "02")
    const card01 = findNode(design.root, (n) => n.name.endsWith('01'));
    const card02 = findNode(design.root, (n) => n.name.endsWith('02'));
    expect(card01).toBeDefined();
    expect(card02).toBeDefined();

    // 6. Shadow DOM content captured
    const shadowText = findNode(design.root, (n) => n.type === 'TEXT' && n.text === 'Inside Shadow DOM');
    expect(shadowText).toBeDefined();

    // 7. Visual Fidelity QualityReport accurately reflects unsupported clip-path (never fakes 100%)
    expect(design.qualityReport).toBeDefined();
    expect(design.qualityReport!.estimatedScore).toBeLessThan(100);
    expect(design.qualityReport!.unsupportedCssProperties).toContain('clipPath');

    // 8. Import into Mock Figma Plugin & verify ELLIPSE, rich text range APIs, rotation, and side-by-side multi-viewport placement!
    const { createdNodes, rangeCalls, page } = installAdvancedMockFigma();
    const importer = new FigmaDesignImporter();
    const reportDesktop = await importer.importDocument(
      design,
      {},
      {},
      DEFAULT_FIGMA_IMPORT_OPTIONS,
      () => {},
    );

    expect(reportDesktop).not.toBeNull();
    expect(reportDesktop!.failedCount).toBe(0);
    expect(reportDesktop!.prototypeReady).toBe(true);
    expect(createdNodes.some((n) => n.type === 'ELLIPSE')).toBe(true);
    expect(rangeCalls.some((c) => c.method === 'fontName')).toBe(true);
    expect(rangeCalls.some((c) => c.method === 'hyperlink')).toBe(true);

    // Second import (e.g. Mobile viewport) should be placed cleanly to the right with 120px gap!
    const mobileClone = structuredClone(design);
    mobileClone.root.width = 390;
    mobileClone.root.name = 'Mobile (390px)';
    await importer.importDocument(mobileClone, {}, {}, DEFAULT_FIGMA_IMPORT_OPTIONS, () => {});
    const pageChildren = page.children as Array<{ id: string; x: number; width: number }>;
    expect(pageChildren).toHaveLength(2);
    expect(page.flowStartingPoints).toEqual([
      { nodeId: 'existing', name: 'Original flow' },
      { nodeId: pageChildren[0]!.id, name: design.root.name },
      { nodeId: pageChildren[1]!.id, name: mobileClone.root.name },
    ]);
    expect(pageChildren[1]!.x).toBe(pageChildren[0]!.x + pageChildren[0]!.width + 120);
  });

  it('captures multiple selected sections into one organized vertical document', async () => {
    document.body.innerHTML = `
      <section id="sec-a" style="background-color:#ffffff;"><p>Section Alpha</p></section>
      <section id="sec-b" style="background-color:#f8fafc;"><p>Section Beta</p></section>
    `;
    const secA = document.getElementById('sec-a')!;
    const secB = document.getElementById('sec-b')!;
    assignRect(secA, 0, 100, 1000, 200);
    assignRect(secA.querySelector('p')!, 20, 120, 200, 24);
    assignRect(secB, 0, 600, 800, 180);
    assignRect(secB.querySelector('p')!, 20, 620, 200, 24);

    const multiDesign = await executeWebsiteCapture({
      options: { ...DEFAULT_CAPTURE_OPTIONS, mode: 'multi-section' },
      targetElements: [secA, secB],
      machine: new CaptureStateMachine(),
    });

    expect(multiDesign.metadata.mode).toBe('multi-section');
    expect(multiDesign.metadata.pageWidth).toBe(1000);
    // 200 + 48 gap + 180 = 428
    expect(multiDesign.metadata.pageHeight).toBe(428);
    expect(multiDesign.root.children).toHaveLength(2);
    expect(multiDesign.root.children[0]?.y).toBe(0);
    expect(multiDesign.root.children[1]?.y).toBe(248);
  });
});
