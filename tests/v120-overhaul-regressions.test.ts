// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  AssetRegistry,
  exportDesignToZip,
  importDesignFromZip,
  parseDataUri,
} from '@web2figma/asset-manager';
import {
  convertCaptureToDesign,
  extractTransformRotation,
  parseCssClipPath,
  parseCssColor,
  parseRepeatingGradientDashedBorder,
  parseSingleCssGradient,
} from '@web2figma/converter';
import {
  APP_VERSION,
  DEFAULT_CAPTURE_OPTIONS,
  SCHEMA_VERSION,
  validateWeb2FigmaDocument,
  type DesignNode,
  type RawCaptureDocument,
} from '@web2figma/shared-schema';
import {
  lockScrollRevealedElements,
  pausePageAnimations,
  recoverScrollPoses,
} from '../apps/chrome-extension/src/capture/captureState.js';
import {
  extractCanvasImageFilter,
  extractImageElement,
  isPlaceholderImageUrl,
  readImageDimensionsFromBytes,
  resolveBestImageSource,
  resolvePendingAssets,
  svgContainsRasterImage,
  unwrapProxiedImageUrl,
} from '../apps/chrome-extension/src/assets/mediaExtractor.js';
import { executeWebsiteCapture } from '../apps/chrome-extension/src/capture/captureOrchestrator.js';
import { editableCaptureOptions, restoreCaptureOptions } from '../apps/chrome-extension/src/popup/captureOptions.js';
import { CaptureStateMachine } from '../apps/chrome-extension/src/capture/stateMachine.js';
import { FigmaDesignImporter } from '../apps/figma-plugin/src/importer/importOrchestrator.js';
import { DEFAULT_FIGMA_IMPORT_OPTIONS } from '../apps/figma-plugin/src/messages.js';

const PNG_DATA_URI =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAADklEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const SVG_DATA_URI =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='24' height='24'%3E%3Crect width='24' height='24' rx='6' fill='%232563eb'/%3E%3C/svg%3E";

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

function collectSubtreeText(node: DesignNode): string {
  const parts: string[] = [];
  const walk = (n: DesignNode): void => {
    if (n.type === 'TEXT' && n.text && !n.metadata?.isPseudo) parts.push(n.text.trim());
    for (const c of n.children) walk(c);
  };
  walk(node);
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

function installV120MockFigma(availableFonts: Array<{ family: string; style: string }>) {
  const createdNodes: Array<Record<string, unknown>> = [];

  const makeBase = (type: string) => {
    const children: Array<Record<string, unknown>> = [];
    const node: Record<string, unknown> = {
      type,
      name: '',
      x: 0,
      y: 0,
      width: 100,
      height: 20,
      opacity: 1,
      rotation: 0,
      blendMode: 'PASS_THROUGH',
      fills: [],
      strokes: [],
      effects: [],
      isMask: false,
      children,
      removed: false,
      resize(w: number, h: number) {
        this.width = w;
        this.height = h;
      },
      appendChild(child: Record<string, unknown>) {
        children.push(child);
      },
      setPluginData() {},
      remove() {
        this.removed = true;
      },
    };
    createdNodes.push(node);
    return node;
  };

  const page = makeBase('PAGE');
  page.selection = [];

  const mockFigma = {
    currentPage: page,
    viewport: { scrollAndZoomIntoView: () => {} },
    listAvailableFontsAsync: async () => availableFonts.map((fontName) => ({ fontName })),
    createFrame: () => makeBase('FRAME'),
    createRectangle: () => makeBase('RECTANGLE'),
    createEllipse: () => makeBase('ELLIPSE'),
    createLine: () => makeBase('LINE'),
    createText: () => {
      const t = makeBase('TEXT');
      t.characters = '';
      t.textAutoResize = 'NONE';
      t.setRangeFontName = () => {};
      t.setRangeFontSize = () => {};
      t.setRangeFills = () => {};
      t.setRangeTextDecoration = () => {};
      t.setRangeLetterSpacing = () => {};
      t.setRangeHyperlink = () => {};
      return t;
    },
    createNodeFromSvg: (svg: string) => {
      const f = makeBase('FRAME');
      f.svgSource = svg;
      return f;
    },
    createImage: (bytes: Uint8Array) => ({ hash: `figma-img-${bytes.byteLength}` }),
    group: (nodes: Array<Record<string, unknown>>, parent: Record<string, unknown>) => {
      const g = makeBase('GROUP');
      g.children = nodes;
      (parent.children as Array<Record<string, unknown>>).push(g);
      return g;
    },
    loadFontAsync: async (font: { family: string; style: string }) => {
      const exists = availableFonts.some(
        (f) => f.family === font.family && f.style === font.style,
      );
      if (!exists) throw new Error(`Font unavailable: ${font.family} ${font.style}`);
    },
  };

  (globalThis as Record<string, unknown>).figma = mockFigma;
  return { createdNodes, page };
}

beforeEach(() => {
  document.body.innerHTML = '';
  document.title = 'v1.2.0 Regression Test';
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 });
  window.scrollTo = (() => {}) as typeof window.scrollTo;
  const origGetComputedStyle = window.getComputedStyle.bind(window);
  window.getComputedStyle = ((el: Element, pseudo?: string | null) => {
    if (pseudo === '::before' && el.id === 'btn-with-pseudo') {
      return {
        content: '""',
        width: '140px',
        height: '40px',
        left: '0px',
        top: '0px',
        backgroundColor: 'rgba(255, 255, 255, 0.08)',
        backgroundImage: 'none',
        fontFamily: 'Inter',
        fontSize: '14px',
        fontWeight: '600',
        fontStyle: 'normal',
        lineHeight: '20px',
        letterSpacing: 'normal',
        textAlign: 'center',
        textTransform: 'none',
        textDecoration: 'none',
        color: 'rgb(255, 255, 255)',
        opacity: '1',
        position: 'absolute',
        zIndex: 'auto',
        transform: 'none',
        display: 'block',
        getPropertyValue: () => '',
      } as unknown as CSSStyleDeclaration;
    }
    if (pseudo) return { content: 'none' } as CSSStyleDeclaration;
    return origGetComputedStyle(el);
  }) as typeof window.getComputedStyle;
  assignRect(document.body, 0, 0, 1440, 1200);
});

describe('Web2Figma v1.2.0 P0/P1/P2 Root-Cause Regression Tests', () => {
  it('captures slotted cards once and skips replaced fallback content and unassigned children', async () => {
    document.body.innerHTML = '<x-slider><x-card slot="cards"><form><input name="id"><h2>Holiday offers</h2></form></x-card><p>Unused</p></x-slider>';
    const slider = document.querySelector('x-slider')!;
    const card = document.querySelector('x-card')!;
    slider.attachShadow({ mode: 'open' }).innerHTML = '<slot style="display:contents" name="cards"><p>Fallback</p></slot>';
    card.attachShadow({ mode: 'open' }).innerHTML = '<slot style="display:contents"></slot>';
    for (const el of document.body.querySelectorAll('*')) assignRect(el, 20, 30, 400, 48);
    const doc = await executeWebsiteCapture({
      options: { ...DEFAULT_CAPTURE_OPTIONS, scrollStepDelayMs: 1 }, machine: new CaptureStateMachine(),
    });
    expect(collectSubtreeText(doc.root)).toBe('Holiday offers');
  });

  it('recovers a scroll-hidden hero without revealing a hidden slide and restores the live pose', () => {
    document.body.innerHTML = '<div style="opacity:0;transform:translateX(-48px)"></div><div aria-hidden="true" style="opacity:0"></div>';
    const [hero, slide] = document.querySelectorAll('div');
    const restore = recoverScrollPoses(new Map([[hero!, 'none'], [slide!, 'none']]));
    expect(hero!.style.opacity).toBe('1');
    expect(hero!.style.transform).toBe('none');
    expect(slide!.style.opacity).toBe('0');
    restore();
    expect(hero!.style.opacity).toBe('0');
    expect(hero!.style.transform).toBe('translateX(-48px)');
  });

  it('keeps off-page cards editable when the site hides overflow and older settings requested overlays', async () => {
    const saved = { ...DEFAULT_CAPTURE_OPTIONS, scrollStepDelayMs: 1, browserReference: true, recordMotion: true };
    const options = editableCaptureOptions(saved);
    expect(options).toEqual({ ...saved, browserReference: false, recordMotion: false });
    expect(saved.browserReference).toBe(true);
    const restored = restoreCaptureOptions({ animationMode: 'current-state', pauseAnimations: false,
      extractTypography: false, viewportPreset: 'tablet', hideWidgets: false, recordMotion: true });
    expect(restored).toMatchObject({ animationMode: 'stable', pauseAnimations: true, extractTypography: true,
      hideWidgets: true, viewportPreset: 'tablet', motionMode: 'off', recordMotion: false });
    expect(restoreCaptureOptions({ motionMode: 'off', hideWidgets: false }))
      .toMatchObject({ motionMode: 'off', hideWidgets: false });
    document.body.innerHTML = '<article>First card</article><article>Outside card</article>';
    assignRect(document.body.children[0]!, 40, 10, 400, 240);
    assignRect(document.body.children[1]!, 2400, 10, 400, 240);
    document.body.style.overflowX = 'hidden';
    try {
      const design = await executeWebsiteCapture({ options, machine: new CaptureStateMachine() });
      // 1.8.24: the page crops like the browser window; the outside card stays a layer.
      expect(design.root).toMatchObject({ width: 1440, clipping: true });
      expect(findNode(design.root, n => n.text === 'Outside card')).toBeDefined();
      expect(findNode(design.root, n => n.id.startsWith('browser-'))).toBeUndefined();
      const viewport = await executeWebsiteCapture({
        options: { ...options, mode: 'visible-viewport' }, machine: new CaptureStateMachine(),
      });
      expect(viewport.root.clipping).toBe(true);
    } finally {
      document.body.style.removeProperty('overflow-x');
    }
  });

  it('[P0-IMG-1] resolves lazy data-src, <picture><source srcset>, SVG <img>, cross-kind deduplication, and ZIP PACKAGED lifecycle', async () => {
    document.body.innerHTML = `
      <picture>
        <source srcset="https://cdn.example.com/pic-1x.png 1x, ${PNG_DATA_URI} 2x" />
        <img id="lazy-img" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==" data-src="${PNG_DATA_URI}" alt="Lazy Hero" />
      </picture>
      <img id="svg-img" src="${SVG_DATA_URI}" alt="Brand Icon" />
    `;
    const lazyImg = document.getElementById('lazy-img') as HTMLImageElement;
    const svgImg = document.getElementById('svg-img') as HTMLImageElement;
    assignRect(lazyImg, 0, 0, 300, 180);
    assignRect(svgImg, 0, 200, 24, 24);

    // Must ignore 1x1 gif placeholder and resolve data-src
    expect(resolveBestImageSource(lazyImg)).toBe(PNG_DATA_URI);

    // Cross-kind URL deduplication: same URL registered as img and background gets ONE asset ID
    const reg = new AssetRegistry();
    const a1 = reg.registerImageUrl('https://cdn.example.com/shared.png', 'image');
    const a2 = reg.registerImageUrl('https://cdn.example.com/shared.png', 'background');
    expect(a1.id).toBe(a2.id);

    const design = await executeWebsiteCapture({
      options: { ...DEFAULT_CAPTURE_OPTIONS, scrollStepDelayMs: 1 },
      machine: new CaptureStateMachine(),
    });

    // External/data-URI SVG <img> MUST become a crisp VECTOR node (never a gray missing placeholder!)
    const svgNode = findNode(design.root, (n) => n.metadata?.sourceId === 'svg-img');
    expect(svgNode?.type).toBe('VECTOR');
    expect(svgNode?.svgMarkup).toContain('<rect');

    // Lazy image extracted with EXTRACTED lifecycle -> ZIP export marks PACKAGED -> Figma marks IMPORTED!
    const lazyNode = findNode(design.root, (n) => n.metadata?.sourceId === 'lazy-img');
    expect(lazyNode?.type).toBe('IMAGE');
    expect(design.assets[lazyNode!.imageAssetId!]?.lifecycleStatus).toBe('EXTRACTED');

    const zipBytes = await exportDesignToZip(design);
    const imported = await importDesignFromZip(zipBytes);
    expect(imported.document.assets[lazyNode!.imageAssetId!]?.lifecycleStatus).toBe('PACKAGED');
    expect(imported.binaryAssets[lazyNode!.imageAssetId!]?.byteLength).toBeGreaterThan(0);

    installV120MockFigma([{ family: 'Inter', style: 'Regular' }]);
    const importer = new FigmaDesignImporter();
    const report = await importer.importDocument(
      imported.document,
      imported.binaryAssets,
      imported.svgAssets,
      DEFAULT_FIGMA_IMPORT_OPTIONS,
      () => {},
    );

    expect(report?.importedAssetsCount).toBeGreaterThanOrEqual(2);
    expect(report?.missingAssets).toHaveLength(0);
  });

  it('[P0-BTN-1] NEVER drops button text with ::before pseudo-elements, SVG icons (even if Range returns 0x0), nested spans, or input[type=submit]', async () => {
    document.body.innerHTML = `
      <button id="btn-with-pseudo" style="padding:10px 20px;background-color:#0f172a;color:#ffffff;font-size:14px;">Deploy Project</button>
      <button id="btn-icon-text" style="display:flex;align-items:center;gap:8px;padding:10px 18px;background-color:#2563eb;color:#ffffff;font-size:14px;">
        <svg width="16" height="16" viewBox="0 0 16 16"><path d="M0 0h16v16H0z"/></svg>
        Get Started Now
      </button>
      <button id="btn-nested-span" style="padding:10px 18px;background-color:#2563eb;color:#ffffff;font-size:14px;">
        <span><strong>Upgrade</strong> Plan</span>
      </button>
      <input id="btn-submit-default" type="submit" style="padding:10px 18px;background-color:#2563eb;color:#ffffff;" />
    `;

    assignRect(document.getElementById('btn-with-pseudo')!, 20, 20, 140, 40);
    assignRect(document.getElementById('btn-icon-text')!, 20, 80, 170, 40);
    assignRect(document.querySelector('#btn-icon-text svg')!, 38, 92, 16, 16);
    assignRect(document.getElementById('btn-nested-span')!, 20, 140, 140, 40);
    assignRect(document.querySelector('#btn-nested-span span')!, 38, 150, 104, 20);
    assignRect(document.querySelector('#btn-nested-span strong')!, 38, 150, 62, 20);
    assignRect(document.getElementById('btn-submit-default')!, 20, 200, 100, 40);

    // Force Range.getBoundingClientRect() to return 0x0 to reproduce real-world icon+text drop bug!
    const origCreateRange = document.createRange.bind(document);
    document.createRange = () => {
      const r = origCreateRange();
      r.getBoundingClientRect = () =>
        ({ x: 0, y: 0, left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) }) as DOMRect;
      return r;
    };

    const design = await executeWebsiteCapture({
      options: { ...DEFAULT_CAPTURE_OPTIONS, scrollStepDelayMs: 1 },
      machine: new CaptureStateMachine(),
    });

    // All 4 buttons MUST preserve their complete visible labels!
    const pseudoBtn = findNode(design.root, (n) => n.metadata?.sourceId === 'btn-with-pseudo');
    expect(collectSubtreeText(pseudoBtn!)).toBe('Deploy Project');

    const iconBtn = findNode(design.root, (n) => n.metadata?.sourceId === 'btn-icon-text');
    expect(collectSubtreeText(iconBtn!)).toContain('Get Started Now');

    const nestedBtn = findNode(design.root, (n) => n.metadata?.sourceId === 'btn-nested-span');
    expect(collectSubtreeText(nestedBtn!)).toContain('Upgrade');
    expect(collectSubtreeText(nestedBtn!)).toContain('Plan');

    const submitBtn = findNode(design.root, (n) => n.metadata?.sourceId === 'btn-submit-default');
    expect(collectSubtreeText(submitBtn!)).toBe('Submit');
    expect(findNode(submitBtn!, n => n.type === 'TEXT')?.typography?.isSingleLine).toBe(true);

    // Quality report button integrity audit confirms 0 missing button labels!
    expect(design.qualityReport?.missingButtonTextCount).toBe(0);
  });

  it('[P1-TXT-1 & P1-IMG-CROP] keeps single-line labels WIDTH_AND_HEIGHT (no accidental wrap), multi-line paragraphs HEIGHT, and computes object-position CROP transforms', async () => {
    document.body.innerHTML = `
      <button id="single-line-btn" style="padding:10px 18px;font-size:14px;line-height:20px;white-space:nowrap;text-align:center;">Start Free Trial</button>
      <p id="multi-line-para" style="font-size:16px;line-height:24px;">This is a longer multi-line paragraph that wraps across three lines in the browser layout.</p>
      <img id="portrait-crop" src="${PNG_DATA_URI}" style="width:200px;height:200px;object-fit:cover;object-position:50% 0%;" />
    `;

    assignRect(document.getElementById('single-line-btn')!, 20, 20, 140, 40);
    // Multi-line paragraph height 72px = 3 lines at 24px line-height
    assignRect(document.getElementById('multi-line-para')!, 20, 80, 280, 72);
    const cropImg = document.getElementById('portrait-crop') as HTMLImageElement;
    assignRect(cropImg, 20, 170, 200, 200);
    Object.defineProperty(cropImg, 'naturalWidth', { configurable: true, value: 200 });
    Object.defineProperty(cropImg, 'naturalHeight', { configurable: true, value: 400 });

    const design = await executeWebsiteCapture({
      options: { ...DEFAULT_CAPTURE_OPTIONS, scrollStepDelayMs: 1 },
      machine: new CaptureStateMachine(),
    });

    const btnLabel = findNode(
      design.root,
      (n) => n.type === 'TEXT' && n.text === 'Start Free Trial',
    );
    expect(btnLabel?.typography?.isSingleLine).toBe(true);
    expect(btnLabel?.typography?.expectedLineCount).toBe(1);

    const paraNode = findNode(design.root, (n) => n.metadata?.sourceId === 'multi-line-para');
    expect(paraNode?.typography?.isSingleLine).toBe(false);
    expect(paraNode?.typography?.expectedLineCount).toBe(3);

    const { createdNodes } = installV120MockFigma([
      { family: 'Inter', style: 'Regular' },
      { family: 'Inter', style: 'SemiBold' },
    ]);
    const importer = new FigmaDesignImporter();
    await importer.importDocument(design, {}, {}, DEFAULT_FIGMA_IMPORT_OPTIONS, () => {});

    const figmaBtnText = createdNodes.find(
      (n) => n.type === 'TEXT' && n.characters === 'Start Free Trial',
    );
    expect(figmaBtnText?.textAutoResize).toBe('WIDTH_AND_HEIGHT');

    const figmaParaText = createdNodes.find(
      (n) => n.type === 'TEXT' && String(n.characters).includes('multi-line paragraph'),
    );
    expect(figmaParaText?.textAutoResize).toBe('HEIGHT');

    // Non-center object-position (50% 0%) produces exact Figma CROP paint with imageTransform!
    const figmaCropImg = createdNodes.find(
      (n) => n.type === 'RECTANGLE' && Array.isArray(n.fills) && n.fills.some((f: { type: string }) => f.type === 'IMAGE'),
    );
    const imgFill = (figmaCropImg?.fills as Array<{ type: string; scaleMode?: string; imageTransform?: number[][] }> | undefined)?.find(
      (f) => f.type === 'IMAGE',
    );
    expect(imgFill?.scaleMode).toBe('CROP');
    expect(imgFill?.imageTransform?.[1]?.[2]).toBe(0); // top-aligned ty = 0
  });

  it('[P2-ANIM-1] supports Stable Capture Mode (pauses & cleans up) and Current Animation State Mode without mutating styles, and validates the 20-case HTML regression fixture', async () => {
    const fixtureHtml = fs.readFileSync(
      path.resolve(process.cwd(), 'tests/fixtures/regression-showcase.html'),
      'utf8',
    );
    document.documentElement.innerHTML = fixtureHtml;
    // jsdom doesn't load the remote fixture images. Keep the animation
    // regression independent of two consecutive image loading timeouts.
    document.querySelectorAll('img').forEach(img => Object.defineProperty(img, 'complete', { value: true }));
    assignRect(document.body, 0, 0, 1440, 1200);
    document.querySelectorAll('header, section, article, button, input, nav, div, h1, h3, p, a, span, img, svg').forEach((el, idx) => {
      assignRect(el, (idx % 4) * 20, idx * 24, 240, 36);
    });

    // 1. Current Animation State mode must NOT inject pause style
    let sawPauseStyleInLiveMode = false;
    const liveMachine = new CaptureStateMachine();
    liveMachine.onProgress(() => {
      if (document.getElementById('web2figma-pause-animations')) {
        sawPauseStyleInLiveMode = true;
      }
    });
    const liveDesign = await executeWebsiteCapture({
      options: {
        ...DEFAULT_CAPTURE_OPTIONS,
        animationMode: 'current-state',
        pauseAnimations: false,
        scrollStepDelayMs: 1,
      },
      machine: liveMachine,
    });
    expect(sawPauseStyleInLiveMode).toBe(false);
    expect(validateWeb2FigmaDocument(liveDesign).valid).toBe(true);

    // 2. Stable Capture Mode pauses during capture and ALWAYS removes style tag afterward
    const stableDesign = await executeWebsiteCapture({
      options: {
        ...DEFAULT_CAPTURE_OPTIONS,
        animationMode: 'stable',
        pauseAnimations: true,
        scrollStepDelayMs: 1,
      },
      machine: new CaptureStateMachine(),
    });
    expect(document.getElementById('web2figma-pause-animations')).toBeNull();
    expect(validateWeb2FigmaDocument(stableDesign).valid).toBe(true);
    expect(stableDesign.qualityReport?.missingButtonTextCount).toBe(0);
    expect(stableDesign.stats.textNodes).toBeGreaterThanOrEqual(8);
  });

  it('[BrightAnts real-site regressions] parses Tailwind v4 oklab/oklch, renders background-clip:text as gradient TEXT (not solid box), skips broken 0x0 decorative imgs, and detects >4096px PNGs', async () => {
    // 1. Tailwind v4 oklab() / oklch() / color(srgb)
    const white80 = parseCssColor('oklab(0.999994 0.0000455677 0.0000200868 / 0.8)');
    expect(white80).not.toBeNull();
    expect(white80!.r).toBeGreaterThan(0.98);
    expect(white80!.g).toBeGreaterThan(0.98);
    expect(white80!.b).toBeGreaterThan(0.98);
    expect(white80!.a).toBeCloseTo(0.8, 2);

    const oklchBlue = parseCssColor('oklch(0.62 0.21 259 / 0.9)');
    expect(oklchBlue).not.toBeNull();
    expect(oklchBlue!.b).toBeGreaterThan(0.8);
    expect(oklchBlue!.a).toBeCloseTo(0.9, 2);

    const srgbRed = parseCssColor('color(srgb 0.9 0.1 0.1 / 0.5)');
    expect(srgbRed).toEqual({ r: 0.9, g: 0.1, b: 0.1, a: 0.5 });

    // 2. Oversized PNG IHDR dimension detection (1920 x 7629 like BrightAnts Apex Commerce)
    const fakeTallPng = new Uint8Array(24);
    fakeTallPng.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    const dv = new DataView(fakeTallPng.buffer);
    dv.setUint32(16, 1920, false);
    dv.setUint32(20, 7629, false);
    expect(readImageDimensionsFromBytes(fakeTallPng, 'image/png')).toEqual({
      width: 1920,
      height: 7629,
    });

    // 3. background-clip: text gradient heading + broken 0x0 decorative img + oklab secondary button
    document.body.innerHTML = `
      <h1 id="grad-heading" style="font-size:48px;font-weight:700;background-image:linear-gradient(90deg, rgb(26, 86, 200), rgb(232, 35, 26));color:rgb(240, 239, 255);">Shipped fast.</h1>
      <img id="broken-deco" src="https://brightants.com/assets/hero-ant.png" alt="" />
      <a id="oklab-btn" href="https://brightants.vercel.app/work" style="border:1px solid #ffffff;padding:12px 24px;">View our work</a>
    `;

    const gradH1 = document.getElementById('grad-heading')!;
    const brokenImg = document.getElementById('broken-deco') as HTMLImageElement;
    const oklabBtn = document.getElementById('oklab-btn')!;
    assignRect(gradH1, 32, 80, 420, 56);
    assignRect(brokenImg, 500, 100, 48, 48);
    Object.defineProperty(brokenImg, 'complete', { configurable: true, value: true });
    Object.defineProperty(brokenImg, 'naturalWidth', { configurable: true, value: 0 });
    Object.defineProperty(brokenImg, 'naturalHeight', { configurable: true, value: 0 });
    assignRect(oklabBtn, 32, 160, 180, 56);

    // Emulate Chrome CSSOM returning backgroundClip='text' & oklab() values
    const baseStyle = window.getComputedStyle.bind(window);
    window.getComputedStyle = ((el: Element, pseudo?: string | null) => {
      if (pseudo) return { content: 'none' } as CSSStyleDeclaration;
      const st = baseStyle(el);
      if (el.id === 'grad-heading') {
        return new Proxy(st, {
          get(target, prop, receiver) {
            if (prop === 'backgroundClip') return 'text';
            if (prop === 'getPropertyValue') {
              return (name: string) => {
                if (name === '-webkit-background-clip') return 'text';
                if (name === '-webkit-text-fill-color') return 'rgba(0, 0, 0, 0)';
                return target.getPropertyValue(name);
              };
            }
            const v = Reflect.get(target, prop, receiver);
            return typeof v === 'function' ? v.bind(target) : v;
          },
        });
      }
      if (el.id === 'oklab-btn') {
        return new Proxy(st, {
          get(target, prop, receiver) {
            if (prop === 'color') return 'oklab(0.999994 0.0000455677 0.0000200868 / 0.8)';
            if (prop === 'getPropertyValue') {
              return (name: string) => {
                if (name.endsWith('-color') && name.startsWith('border-')) {
                  return 'oklab(0.999994 0.0000455678 0.0000200868 / 0.18)';
                }
                return target.getPropertyValue(name);
              };
            }
            const v = Reflect.get(target, prop, receiver);
            return typeof v === 'function' ? v.bind(target) : v;
          },
        });
      }
      return st;
    }) as typeof window.getComputedStyle;

    const design = await executeWebsiteCapture({
      options: { ...DEFAULT_CAPTURE_OPTIONS, scrollStepDelayMs: 1 },
      machine: new CaptureStateMachine(),
    });

    // Broken 0x0 decorative img MUST be skipped (no white square placeholder!)
    expect(findNode(design.root, (n) => n.metadata?.sourceId === 'broken-deco')).toBeUndefined();

    // Gradient text MUST be a TEXT node with GRADIENT_LINEAR fill directly on the text!
    const gradNode = findNode(design.root, (n) => n.metadata?.sourceId === 'grad-heading');
    expect(gradNode?.type).toBe('TEXT');
    expect(gradNode?.fills.some((f) => f.type === 'GRADIENT_LINEAR')).toBe(true);

    // Secondary Tailwind v4 oklab button MUST preserve visible white/80 text & white/18 stroke!
    const secBtn = findNode(design.root, (n) => n.metadata?.sourceId === 'oklab-btn');
    expect(secBtn?.strokes).toHaveLength(1);
    expect(secBtn?.strokes[0]?.color.r).toBeGreaterThan(0.98);
    expect(secBtn?.strokes[0]?.color.a).toBeCloseTo(0.18, 2);

    // Figma plugin applies GRADIENT_LINEAR directly onto TextNode.fills (never overwrites with solid white!)
    const { createdNodes } = installV120MockFigma([
      { family: 'Inter', style: 'Regular' },
      { family: 'Inter', style: 'Bold' },
    ]);
    const importer = new FigmaDesignImporter();
    await importer.importDocument(design, {}, {}, DEFAULT_FIGMA_IMPORT_OPTIONS, () => {});

    const figmaGradText = createdNodes.find(
      (n) => n.type === 'TEXT' && n.characters === 'Shipped fast.',
    );
    expect(
      (figmaGradText?.fills as Array<{ type: string }> | undefined)?.some(
        (f) => f.type === 'GRADIENT_LINEAR',
      ),
    ).toBe(true);
  });

  it('[Hero mx-auto + grayscale filter + Next.js proxied small ants] preserves centered Hero coordinates, bakes filter key, and recovers proxied cross-origin ants from same-page cache', async () => {
    // 1. Hero <section class="flex flex-col"> with centered <div style="margin: 0 240px"> MUST NOT snap to x = 0 via Auto Layout!
    document.body.innerHTML = `
      <section id="hero-sec" style="display:flex;flex-direction:column;background-color:#1a191c;">
        <div id="hero-container" style="margin-left:240px;margin-right:240px;">
          <h1>Expert work.</h1>
        </div>
      </section>
    `;
    assignRect(document.getElementById('hero-sec')!, 0, 0, 1920, 800);
    assignRect(document.getElementById('hero-container')!, 240, 80, 1440, 600);
    assignRect(document.querySelector('#hero-container h1')!, 240, 120, 500, 60);

    const design = await executeWebsiteCapture({
      options: { ...DEFAULT_CAPTURE_OPTIONS, scrollStepDelayMs: 1 },
      machine: new CaptureStateMachine(),
    });

    const heroSec = findNode(design.root, (n) => n.metadata?.sourceId === 'hero-sec');
    // Must keep exact coordinates (layoutMode === 'NONE') instead of slamming centered child to x=0
    expect(heroSec?.layoutMode).toBe('NONE');
    const heroHeading = findNode(design.root, (n) => n.type === 'TEXT' && n.text === 'Expert work.');
    expect(heroHeading?.x).toBe(240);

    // 2. CSS filter extraction strips blur/drop-shadow (handled natively by Figma) and keeps grayscale/brightness
    expect(extractCanvasImageFilter('grayscale(1) brightness(0.84) drop-shadow(0 4px 8px #000)')).toBe(
      'grayscale(1) brightness(0.84)',
    );
    expect(extractCanvasImageFilter('blur(8px)')).toBeUndefined();

    // 3. Next.js /_next/image?url=... unwrapping + same-page cache recovery for cross-origin small ants
    const proxyUrl =
      'https://brightants.vercel.app/_next/image?url=https%3A%2F%2Fbrightants.com%2Fassets%2Fhero-ant-CJ4ECHM-.png&w=640&q=75';
    const upstreamUrl = 'https://brightants.com/assets/hero-ant-CJ4ECHM-.png';
    expect(unwrapProxiedImageUrl(proxyUrl)).toBe(upstreamUrl);

    const reg = new AssetRegistry();
    const bigAnt = reg.registerImageUrl(proxyUrl, 'image', { width: 640, height: 531 }, 'grayscale(1)');
    const smallAnt = reg.registerImageUrl(
      upstreamUrl,
      'image',
      { width: 48, height: 48 },
      'grayscale(1) brightness(0.84)',
    );
    // Different CSS filters create distinct assets so each variant keeps its own brightness/grayscale!
    expect(bigAnt.id).not.toBe(smallAnt.id);
    expect(smallAnt.cssFilter).toBe('grayscale(1) brightness(0.84)');

    // Seed unfiltered cache from same-origin big ant -> small ant recovers pixels with zero network/CORS errors!
    const validPngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
    const cache = new Map<string, Uint8Array>([[upstreamUrl, validPngBytes]]);
    reg.attachEmbeddedData(bigAnt.id, validPngBytes, 'image/png');

    await resolvePendingAssets(reg, [], new AbortController().signal, undefined, undefined, cache);
    expect(reg.get(smallAnt.id)?.status).toBe('embedded');
    expect(reg.get(smallAnt.id)?.lifecycleStatus).toBe('EXTRACTED');
  });

  it('[Payoneer + BrightAnts real-site fidelity] parses ;charset=UTF-8 SVG data URIs, preserves ::after arrow vectors, guards WP-Rocket placeholders, rasterizes hybrid <svg><image>, parses nested drop-shadow filters, and restores skewed thin hairlines', async () => {
    // 1. RFC 2397 data URI with ;charset=UTF-8 (Payoneer "Get Started ->" ::after icon)
    const arrowDataUri =
      "data:image/svg+xml;charset=UTF-8,%3csvg xmlns='http://www.w3.org/2000/svg' width='13' height='11' viewBox='0 0 13 11'%3e%3cpath d='M1 5.5H12' stroke='white'/%3e%3c/svg%3e";
    const parsedArrow = parseDataUri(arrowDataUri);
    expect(parsedArrow).not.toBeNull();
    expect(parsedArrow?.mimeType).toBe('image/svg+xml');
    expect(parsedArrow?.text).toContain('<path');

    const reg = new AssetRegistry();
    const arrowAsset = reg.registerImageUrl(arrowDataUri, 'background');
    expect(arrowAsset.status).toBe('inline-svg');
    expect(arrowAsset.svgMarkup).toContain('<path');

    // 2. WP-Rocket empty SVG placeholder detection & canvas rasterization guard (Payoneer Sarah Louise portrait)
    const wpRocketPlaceholder =
      "data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20viewBox='0%200%201000%20760'%3E%3C/svg%3E";
    expect(isPlaceholderImageUrl(wpRocketPlaceholder)).toBe(true);
    expect(isPlaceholderImageUrl(arrowDataUri)).toBe(false);

    document.body.innerHTML = `<img id="wp-lazy-portrait" width="1000" height="760" src="${wpRocketPlaceholder}" data-lazy-src="https://pages.payoneer.com/wp-content/uploads/sarah-louise-testimonial.jpg.webp" />`;
    const lazyImg = document.getElementById('wp-lazy-portrait') as HTMLImageElement;
    Object.defineProperty(lazyImg, 'currentSrc', { configurable: true, value: wpRocketPlaceholder });
    Object.defineProperty(lazyImg, 'complete', { configurable: true, value: true });
    Object.defineProperty(lazyImg, 'naturalWidth', { configurable: true, value: 1000 });
    Object.defineProperty(lazyImg, 'naturalHeight', { configurable: true, value: 760 });

    const lazyMedia = extractImageElement(lazyImg, window.getComputedStyle(lazyImg), reg, [], 'n-lazy');
    expect(lazyMedia.src).toBe('https://pages.payoneer.com/wp-content/uploads/sarah-louise-testimonial.jpg.webp');
    // MUST stay 'remote-fallback' so resolvePendingAssets fetches the real .webp instead of embedding the empty SVG!
    expect(reg.get(lazyMedia.assetId!)?.status).toBe('remote-fallback');

    // 3. Hybrid <svg> with embedded <image> (Payoneer <dotlottie-player> "Earn more, grow more")
    const lottieSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 588 555"><g><image href="data:image/png;base64,iVBORw0KGgo=" width="588" height="555"/></g></svg>`;
    expect(svgContainsRasterImage(lottieSvg)).toBe(true);
    expect(svgContainsRasterImage(arrowAsset.svgMarkup)).toBe(false);

    const lottieAsset = reg.registerInlineSvg(lottieSvg, { width: 588, height: 555 });
    const fakePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
    reg.attachEmbeddedData(lottieAsset.id, fakePng, 'image/png', { width: 1176, height: 1110 });
    expect(reg.get(lottieAsset.id)?.status).toBe('embedded');
    expect(reg.get(lottieAsset.id)?.svgMarkup).toBeUndefined();

    // 4. Parenthesis-balanced CSS filter extraction (BrightAnts ant #7 with nested drop-shadow(rgba(...)))
    expect(
      extractCanvasImageFilter(
        'grayscale(1) contrast(1.06) brightness(1.06) drop-shadow(rgba(0, 0, 0, 0.55) 0px 14px 18px)',
      ),
    ).toBe('grayscale(1) contrast(1.06) brightness(1.06)');

    // 5. Thin skewed strip local geometry (BrightAnts w-[2px] h-full skewX(-10deg) hairline)
    const skewInfo = extractTransformRotation('matrix(1, 0, -0.176327, 1, 0, 0)', 2, 1274);
    expect(skewInfo.rotationDeg).toBeCloseTo(10, 1);
    expect(skewInfo.localWidth).toBeCloseTo(1.97, 1);
    expect(skewInfo.localHeight).toBeCloseTo(1293.65, 0);
    expect(skewInfo.unsupported).toBeUndefined();

    // 6. End-to-end converter check: <a class="btn"> with ::after SVG arrow + rasterized Lottie SVG + skewed hairline
    const baseGeom = {
      x: 0,
      y: 0,
      width: 1440,
      height: 900,
      top: 0,
      right: 1440,
      bottom: 900,
      left: 0,
      margin: { top: 0, right: 0, bottom: 0, left: 0 },
      padding: { top: 0, right: 0, bottom: 0, left: 0 },
      boxSizing: 'border-box',
      position: 'relative',
      zIndex: 'auto',
      transform: 'none',
    };
    const baseTypo = {
      fontFamily: 'Inter, sans-serif',
      fontSize: 16,
      fontWeight: '600',
      fontStyle: 'normal',
      lineHeight: '20px',
      letterSpacing: 'normal',
      textAlign: 'left',
      textTransform: 'none',
      textDecoration: 'none',
      color: 'rgb(255, 255, 255)',
      whiteSpace: 'nowrap',
      wordBreak: 'normal',
    };
    const noBorder = { width: 0, style: 'none', color: 'transparent' };
    const baseVisual = {
      backgroundColor: 'rgba(0, 0, 0, 0)',
      backgroundImage: 'none',
      backgroundSize: 'auto',
      backgroundPosition: '0% 0%',
      backgroundRepeat: 'no-repeat',
      opacity: 1,
      borderTop: noBorder,
      borderRight: noBorder,
      borderBottom: noBorder,
      borderLeft: noBorder,
      borderRadius: { topLeft: 0, topRight: 0, bottomRight: 0, bottomLeft: 0 },
      boxShadow: 'none',
      outline: 'none',
      overflowX: 'visible',
      overflowY: 'visible',
      visibility: 'visible',
    };
    const baseLayout = {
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
    };

    const rawDoc: RawCaptureDocument = {
      captureVersion: '1.1.0',
      capturedAt: new Date().toISOString(),
      url: 'https://example.com',
      domain: 'example.com',
      title: 'Real Site Regressions',
      mode: 'full-page',
      viewport: { preset: 'desktop', width: 1440, height: 900, devicePixelRatio: 1, simulated: false },
      pageDimensions: { width: 1440, height: 900, originX: 0, originY: 0 },
      options: DEFAULT_CAPTURE_OPTIONS,
      stats: {
        totalElements: 4,
        textNodes: 1,
        imageNodes: 0,
        svgNodes: 1,
        unsupportedElements: 0,
        missingAssets: 0,
        embeddedAssets: 2,
        durationMs: 10,
        truncated: false,
      },
      fontsDetected: ['Inter'],
      warnings: [],
      assets: reg.toRecordMap(),
      root: {
        id: 'root',
        tag: 'body',
        classNames: [],
        geometry: baseGeom,
        typography: baseTypo,
        visual: baseVisual,
        layout: baseLayout,
        children: [
          {
            id: 'btn-get-started',
            tag: 'a',
            elementId: 'btn-get-started',
            classNames: ['btn', 'btn-arrow'],
            text: 'Get Started',
            geometry: {
              ...baseGeom,
              x: 100,
              y: 20,
              width: 150,
              height: 44,
              padding: { top: 10, right: 20, bottom: 10, left: 20 },
            },
            typography: baseTypo,
            visual: { ...baseVisual, backgroundColor: 'rgb(88, 80, 236)' },
            layout: {
              ...baseLayout,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              columnGap: 10,
            },
            children: [
              {
                id: 'btn-get-started-after',
                tag: 'a',
                classNames: [],
                isPseudo: 'after',
                geometry: { ...baseGeom, x: 214, y: 36, width: 16, height: 12 },
                typography: baseTypo,
                visual: { ...baseVisual, backgroundImage: `url("${arrowDataUri}")` },
                layout: baseLayout,
                backgroundAssetId: arrowAsset.id,
                children: [],
              },
            ],
          },
          {
            id: 'lottie-hero',
            tag: 'svg',
            elementId: 'lottie-hero',
            classNames: [],
            geometry: { ...baseGeom, x: 600, y: 100, width: 588, height: 555 },
            typography: baseTypo,
            visual: baseVisual,
            layout: baseLayout,
            media: {
              kind: 'svg',
              svgMarkup: lottieSvg,
              naturalWidth: 588,
              naturalHeight: 555,
              assetId: lottieAsset.id,
            },
            children: [],
          },
          {
            id: 'skew-hairline',
            tag: 'div',
            elementId: 'skew-hairline',
            classNames: ['w-[2px]', 'h-full'],
            geometry: {
              ...baseGeom,
              x: 533.15,
              y: 0,
              width: 226.69,
              height: 1274.28,
              offsetWidth: 2,
              offsetHeight: 1274,
              position: 'absolute',
              transform: 'matrix(1, 0, -0.176327, 1, 0, 0)',
            },
            typography: baseTypo,
            visual: {
              ...baseVisual,
              backgroundImage: 'linear-gradient(rgb(26, 86, 200), rgb(232, 35, 26))',
              opacity: 0.06,
            },
            layout: baseLayout,
            children: [],
          },
        ],
      },
    };

    const design = convertCaptureToDesign(rawDoc);

    // Get Started button has [TEXT "Get Started", VECTOR arrow] in exact order!
    const getStarted = findNode(design.root, (n) => n.metadata?.sourceId === 'btn-get-started');
    expect(getStarted?.children).toHaveLength(2);
    expect(getStarted?.children[0]?.type).toBe('TEXT');
    expect(getStarted?.children[0]?.text).toBe('Get Started');
    expect(getStarted?.children[1]?.type).toBe('VECTOR');
    expect(getStarted?.children[1]?.svgMarkup).toContain('<path');

    // Rasterized Lottie <svg><image> converted to IMAGE node with embedded PNG asset!
    const lottieNode = findNode(design.root, (n) => n.metadata?.sourceId === 'lottie-hero');
    expect(lottieNode?.type).toBe('IMAGE');
    expect(lottieNode?.imageAssetId).toBe(lottieAsset.id);

    // Skewed 2px hairline stays ~1.97px wide with +10° rotation (NOT a 226px-wide vertical stripe!)
    const hairlineNode = findNode(design.root, (n) => n.metadata?.sourceId === 'skew-hairline');
    expect(hairlineNode?.type).toBe('RECTANGLE');
    expect(hairlineNode?.width).toBeLessThan(3);
    expect(hairlineNode?.rotation).toBeCloseTo(10, 1);
  });

  it('[v1.3.0 Heavy Animations & Tipalti fidelity] settles WAAPI finite entrances, pauses infinite marquees, locks scroll-revealed AOS/Framer sections without exposing hidden menus, unwraps <picture>, and handles planar matrix3d', async () => {
    expect(APP_VERSION).toBe('1.8.29');
    expect(SCHEMA_VERSION).toBe('1.1.0');
    expect(DEFAULT_CAPTURE_OPTIONS.maxScrollSteps).toBeGreaterThanOrEqual(45);

    // 1. Planar matrix3d (perspective + GPU layer on Tipalti carousels) -> clean 0° with no false UNSUPPORTED_CSS
    const planar3d = extractTransformRotation(
      'matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, -0.000666667, 0, 0, 0, 1)',
    );
    expect(planar3d.rotationDeg).toBe(0);
    expect(planar3d.unsupported).toBeUndefined();

    // 2. WAAPI settlement: finite entrance animations fast-forward via finish(), infinite marquees pause(),
    //    and cleanup restores exact original state
    let finiteFinished = false;
    let infinitePaused = false;
    let finitePlayedAgain = false;
    const mockFiniteAnim = {
      playState: 'running',
      currentTime: 120,
      effect: { getComputedTiming: () => ({ iterations: 1, activeDuration: 600 }) },
      finish: () => {
        finiteFinished = true;
      },
      pause: () => {},
      play: () => {
        finitePlayedAgain = true;
      },
    };
    const mockInfiniteAnim = {
      playState: 'running',
      currentTime: 2400,
      effect: { getComputedTiming: () => ({ iterations: Infinity, activeDuration: Infinity }) },
      finish: () => {
        throw new Error('Must never call finish() on infinite marquee animation');
      },
      pause: () => {
        infinitePaused = true;
      },
      play: () => {},
    };
    const origGetAnimations = (document as unknown as { getAnimations?: unknown }).getAnimations;
    Object.defineProperty(document, 'getAnimations', {
      configurable: true,
      value: () => [mockFiniteAnim, mockInfiniteAnim],
    });

    // 3. Scroll-reveal locking: AOS / Framer elements get locked to opacity: 1 while closed nav/modal/hidden stay hidden!
    document.body.innerHTML = `
      <header id="zero-h-header" style="display:flex;height:0px;">
        <div id="fixed-nav" style="position:fixed;top:0;left:0;width:1440px;height:80px;background-color:#ffffff;">Tipalti</div>
      </header>
      <section id="aos-section" data-aos="fade-up" style="opacity:0;visibility:hidden;">
        <h2>Trusted AI built for finance</h2>
      </section>
      <nav id="closed-megamenu" data-aos="fade-in" style="opacity:0;">Hidden Mega Menu</nav>
      <div id="hidden-form-group" class="form-group hidden" style="opacity:0;">Hidden Field</div>
      <figure id="hero-fig">
        <picture id="hero-pic">
          <source srcset="${PNG_DATA_URI}" type="image/png" />
          <img id="hero-img" src="${PNG_DATA_URI}" alt="Tipalti AI cluster" loading="lazy" />
        </picture>
      </figure>
    `;

    const aosEl = document.getElementById('aos-section') as HTMLElement;
    const closedNav = document.getElementById('closed-megamenu') as HTMLElement;
    const hiddenField = document.getElementById('hidden-form-group') as HTMLElement;
    const revealedSet = new Set<HTMLElement>([aosEl, hiddenField]);

    const restoreAnims = pausePageAnimations(revealedSet);
    try {
      expect(finiteFinished).toBe(true);
      expect(infinitePaused).toBe(true);
      // AOS scroll-reveal section MUST be locked visible at opacity: 1
      expect(aosEl.style.opacity).toBe('1');
      expect(aosEl.style.visibility).toBe('visible');
      // Closed nav mega-menu & `.hidden` form field MUST remain untouched (opacity: 0)
      expect(closedNav.style.opacity).toBe('0');
      expect(hiddenField.style.opacity).toBe('0');
    } finally {
      restoreAnims();
      Object.defineProperty(document, 'getAnimations', {
        configurable: true,
        value: origGetAnimations,
      });
    }
    // Cleanup MUST restore exact original inline styles and WAAPI play state!
    expect(aosEl.style.opacity).toBe('0');
    expect(aosEl.style.visibility).toBe('hidden');
    expect(finitePlayedAgain).toBe(true);

    // 4. Transparent <picture> unwrapping + zero-height fixed-navbar <header> check during full capture
    const header = document.getElementById('zero-h-header')!;
    const fixedNav = document.getElementById('fixed-nav')!;
    const heroFig = document.getElementById('hero-fig')!;
    const heroPic = document.getElementById('hero-pic')!;
    const heroImg = document.getElementById('hero-img') as HTMLImageElement;
    assignRect(header, 0, 0, 1440, 0);
    assignRect(fixedNav, 0, 0, 1440, 80);
    assignRect(aosEl, 0, 96, 1440, 300);
    assignRect(aosEl.querySelector('h2')!, 40, 120, 600, 48);
    assignRect(heroFig, 879, 159, 474, 474);
    // Simulate Chrome's bogus 17px inline baseline strut on <picture>!
    assignRect(heroPic, 879, 612, 474, 17);
    assignRect(heroImg, 879, 159, 474, 474);
    Object.defineProperty(heroImg, 'complete', { configurable: true, value: true });
    Object.defineProperty(heroImg, 'naturalWidth', { configurable: true, value: 474 });
    Object.defineProperty(heroImg, 'naturalHeight', { configurable: true, value: 474 });

    const unlockOnly = lockScrollRevealedElements();
    expect(aosEl.style.opacity).toBe('1');
    unlockOnly();

    const design = await executeWebsiteCapture({
      options: { ...DEFAULT_CAPTURE_OPTIONS, scrollStepDelayMs: 1 },
      machine: new CaptureStateMachine(),
    });

    // Zero-height <header> MUST NOT use Auto Layout (keeps fixed navbar intact!)
    const headerNode = findNode(design.root, (n) => n.metadata?.sourceId === 'zero-h-header');
    expect(headerNode?.layoutMode).toBe('NONE');

    // AOS section captured visibly in Stable Mode!
    const aosText = findNode(
      design.root,
      (n) => n.type === 'TEXT' && n.text === 'Trusted AI built for finance',
    );
    expect(aosText).toBeDefined();

    // <picture> unwrapped transparently so Hero <img> sits at exact (879, 159) with height 474 (NOT shifted by -453px!)
    const picWrapper = findNode(design.root, (n) => n.metadata?.sourceId === 'hero-pic');
    const imgNode = findNode(design.root, (n) => n.metadata?.sourceId === 'hero-img');
    expect(picWrapper).toBeUndefined();
    expect(imgNode?.type).toBe('IMAGE');
    expect(imgNode?.x).toBe(879);
    expect(imgNode?.y).toBe(159);
    expect(imgNode?.height).toBe(474);
  });

  it('[v1.4.0 Header, Yellow Subheading Accent, Marquee Aspect Ratio & Unclipped Carousels] fixes inline <a><svg> logo strut, skips 1px collapsed search forms, renders colored/thick text-decoration underlines as accent bars, preserves SVG object-fit:contain aspect ratios, and keeps horizontal carousels unclipped', async () => {
    // 1. Inline <a href="/"><svg></a> logo strut + collapsed 1px <form><input placeholder="Search"/></form>
    document.body.innerHTML = `
      <div id="nav-bar" style="display:flex;align-items:center;">
        <a id="logo-link" href="https://tipalti.com/" style="display:inline;">
          <svg id="logo-svg" width="92" height="46" viewBox="0 0 92 46"><rect width="92" height="46" fill="#000"/></svg>
        </a>
        <form id="collapsed-search" style="overflow:hidden;">
          <input id="search-input" type="text" placeholder="Search" />
        </form>
      </div>
      <p id="awards-tag" style="color:rgb(20, 20, 20);font-size:16px;text-decoration:underline;">Awards</p>
      <div id="marquee-box" style="overflow:hidden;">
        <img id="marquee-logo" src="${SVG_DATA_URI}" style="object-fit:contain;" />
      </div>
      <div id="carousel-clip" style="overflow-x:clip;overflow-y:visible;">
        <div id="carousel-card-1">Card 1</div>
        <div id="carousel-card-9">Card 9</div>
      </div>
    `;

    const navBar = document.getElementById('nav-bar')!;
    const logoLink = document.getElementById('logo-link')!;
    const logoSvg = document.getElementById('logo-svg')!;
    const collapsedForm = document.getElementById('collapsed-search')!;
    const searchInput = document.getElementById('search-input')!;
    const awardsTag = document.getElementById('awards-tag')!;
    const marqueeBox = document.getElementById('marquee-box')!;
    const marqueeLogo = document.getElementById('marquee-logo') as HTMLImageElement;
    const carouselClip = document.getElementById('carousel-clip')!;
    const carouselCard1 = document.getElementById('carousel-card-1')!;
    const carouselCard9 = document.getElementById('carousel-card-9')!;

    assignRect(navBar, 0, 0, 1440, 90);
    // Simulate Chrome's bogus 17px baseline strut on inline <a> wrapping 46px <svg>!
    assignRect(logoLink, 27, 49, 92, 17);
    assignRect(logoSvg, 27, 17, 92, 46);
    // Simulate collapsed 1px-wide search form!
    assignRect(collapsedForm, 1141, 27, 1, 32);
    assignRect(searchInput, 1141, 27, 1, 32);
    assignRect(awardsTag, 124, 200, 800, 36);
    assignRect(marqueeBox, 0, 300, 1440, 50);
    assignRect(marqueeLogo, 20, 300, 100, 50);
    Object.defineProperty(marqueeLogo, 'complete', { configurable: true, value: true });
    Object.defineProperty(marqueeLogo, 'naturalWidth', { configurable: true, value: 681 });
    Object.defineProperty(marqueeLogo, 'naturalHeight', { configurable: true, value: 133 });
    assignRect(carouselClip, 24, 400, 1377, 500);
    assignRect(carouselCard1, 24, 400, 425, 500);
    assignRect(carouselCard9, 3200, 400, 425, 500);

    // Emulate Chrome returning colored 5px yellow underline on #awards-tag and overflow-x:clip on #carousel-clip
    const baseStyle = window.getComputedStyle.bind(window);
    window.getComputedStyle = ((el: Element, pseudo?: string | null) => {
      if (pseudo) return { content: 'none' } as CSSStyleDeclaration;
      const st = baseStyle(el);
      if (el.id === 'awards-tag') {
        return new Proxy(st, {
          get(target, prop, receiver) {
            if (prop === 'textDecorationLine' || prop === 'textDecoration') return 'underline';
            if (prop === 'textDecorationColor') return 'rgb(255, 189, 1)';
            if (prop === 'getPropertyValue') {
              return (name: string) => {
                if (name === 'text-decoration-color') return 'rgb(255, 189, 1)';
                if (name === 'text-decoration-thickness') return '5px';
                if (name === 'text-underline-offset') return '8px';
                return target.getPropertyValue(name);
              };
            }
            const v = Reflect.get(target, prop, receiver);
            return typeof v === 'function' ? v.bind(target) : v;
          },
        });
      }
      if (el.id === 'carousel-clip') {
        return new Proxy(st, {
          get(target, prop, receiver) {
            if (prop === 'overflowX') return 'clip';
            if (prop === 'overflowY') return 'visible';
            const v = Reflect.get(target, prop, receiver);
            return typeof v === 'function' ? v.bind(target) : v;
          },
        });
      }
      return st;
    }) as typeof window.getComputedStyle;

    const design = await executeWebsiteCapture({
      options: { ...DEFAULT_CAPTURE_OPTIONS, scrollStepDelayMs: 1 },
      machine: new CaptureStateMachine(),
    });

    // 1.8.24: the page frame crops at its edge like the browser window, and every card stays a layer.
    expect(design.root.clipping).toBe(true);
    expect(design.root.width).toBe(1440);
    expect(findNode(design.root, n => n.text === 'Card 9')).toBeDefined();

    // Logo <a> inherits its child SVG's true (y: 17, h: 46) rect instead of bogus (y: 49, h: 17)!
    const logoLinkNode = findNode(design.root, (n) => n.metadata?.sourceId === 'logo-link');
    expect(logoLinkNode?.y).toBe(17);
    expect(logoLinkNode?.height).toBe(46);

    // Collapsed 1px search form & its phantom "Search" placeholder MUST NOT appear!
    expect(findNode(design.root, (n) => n.metadata?.sourceId === 'collapsed-search')).toBeUndefined();
    expect(findNode(design.root, (n) => n.type === 'TEXT' && n.text === 'Search')).toBeUndefined();

    // "Awards" subheading MUST render editable TEXT (no black Figma underline) + 5px yellow #FFBD01 RECTANGLE bar!
    const awardsFrame = findNode(design.root, (n) => n.metadata?.sourceId === 'awards-tag');
    expect(awardsFrame?.type).toBe('FRAME');
    const awardsText = awardsFrame?.children.find((c) => c.type === 'TEXT');
    const awardsBar = awardsFrame?.children.find((c) => c.type === 'RECTANGLE');
    expect(awardsText?.text).toBe('Awards');
    expect(awardsText?.typography?.textDecoration).toBe('NONE');
    expect(awardsBar?.height).toBe(5);
    const barFill = awardsBar?.fills[0];
    expect(barFill?.type).toBe('SOLID');
    if (barFill?.type === 'SOLID') {
      expect(barFill.color.r).toBeCloseTo(1, 2);
      expect(barFill.color.g).toBeCloseTo(189 / 255, 2);
      expect(barFill.color.b).toBeCloseTo(1 / 255, 2);
    }

    // Marquee overflow:hidden box stays clipped, while horizontal overflow-x:clip carousel stays unclipped!
    const marqueeNode = findNode(design.root, (n) => n.metadata?.sourceId === 'marquee-box');
    const carouselNode = findNode(design.root, (n) => n.metadata?.sourceId === 'carousel-clip');
    expect(marqueeNode?.clipping).toBe(true);
    expect(carouselNode?.clipping).toBe(false);

    // SVG marquee logo carries objectFit='contain' & preserves 681x133 aspect ratio inside 100x50 slot in Figma!
    const logoVec = findNode(design.root, (n) => n.metadata?.sourceId === 'marquee-logo');
    expect(logoVec?.type).toBe('VECTOR');
    expect(logoVec?.metadata?.objectFit).toBe('contain');

    const { createdNodes } = installV120MockFigma([{ family: 'Inter', style: 'Regular' }]);
    const origCreateFromSvg = (globalThis as unknown as { figma: { createNodeFromSvg: (s: string) => unknown } }).figma.createNodeFromSvg;
    (globalThis as unknown as { figma: { createNodeFromSvg: (s: string) => unknown } }).figma.createNodeFromSvg = (svg: string) => {
      const f = origCreateFromSvg(svg) as { width: number; height: number };
      if (svg.includes('rx=')) {
        f.width = 681;
        f.height = 133;
      }
      return f;
    };
    const importer = new FigmaDesignImporter();
    await importer.importDocument(design, {}, {}, DEFAULT_FIGMA_IMPORT_OPTIONS, () => {});
    const fittedGraphic = createdNodes.find(
      (n) => typeof n.name === 'string' && n.name.endsWith('Graphic'),
    );
    expect(fittedGraphic).toBeDefined();
    expect(fittedGraphic?.width).toBeCloseTo(100, 1);
    expect(fittedGraphic?.height).toBeCloseTo((133 / 681) * 100, 0);
  });

  it('[v1.5.0 Universal Auto Layout Verification Gate, Screen-Reader Text & Border-Only Pseudo-Elements] prevents flex slot collapse and Auto Layout drift, skips text-indent:-9999px sr-only labels, and captures centered border-left dashed ::before connectors', async () => {
    document.body.innerHTML = `
      <div id="tipalti-navbar" style="display:flex;flex-direction:row;padding:16px 26px;">
        <div id="logo-slot">
          <a id="logo-anchor" href="https://tipalti.com/" style="display:block;">
            <svg id="brand-svg" width="92" height="46" viewBox="0 0 92 46"><rect width="92" height="46" fill="#000"/></svg>
          </a>
        </div>
        <div id="nav-links" style="display:flex;flex-direction:row;gap:20px;align-items:center;">
          <a id="nav-products" href="#p">Products</a>
          <a id="nav-search" href="#s" style="display:block;">
            <span id="sr-search" style="display:block;text-indent:-9999px;">Search</span>
            <svg id="search-svg" width="24" height="24" viewBox="0 0 24 24"><circle cx="11" cy="11" r="8" stroke="#000"/></svg>
          </a>
        </div>
        <a id="nav-cta" href="#start" style="background-color:#ffbd01;">Get Started</a>
      </div>
      <div id="connector-box" style="display:flex;justify-content:center;"></div>
    `;

    const navbar = document.getElementById('tipalti-navbar')!;
    const logoSlot = document.getElementById('logo-slot')!;
    const logoAnchor = document.getElementById('logo-anchor')!;
    const brandSvg = document.getElementById('brand-svg')!;
    const navLinks = document.getElementById('nav-links')!;
    const navProducts = document.getElementById('nav-products')!;
    const navSearch = document.getElementById('nav-search')!;
    const srSearch = document.getElementById('sr-search')!;
    const searchSvg = document.getElementById('search-svg')!;
    const navCta = document.getElementById('nav-cta')!;
    const connectorBox = document.getElementById('connector-box')!;

    // Tipalti navbar geometry: logo slot takes 573px (flex-grow: 1), nav-links at x=600, CTA at x=1273
    assignRect(navbar, 0, 0, 1425, 90);
    assignRect(logoSlot, 26, 17, 574, 53);
    assignRect(logoAnchor, 26, 17, 92, 46);
    assignRect(brandSvg, 26, 17, 92, 46);
    assignRect(navLinks, 600, 17, 673, 56);
    assignRect(navProducts, 600, 35, 80, 20);
    assignRect(navSearch, 700, 33, 24, 24);
    assignRect(srSearch, 700, 33, 0, 0);
    assignRect(searchSvg, 700, 33, 24, 24);
    assignRect(navCta, 1273, 17, 125, 56);
    assignRect(connectorBox, 103, 400, 238, 80);

    // Emulate Tipalti's border-left: 2px dashed rgb(20,20,20) ::before connector on #connector-box
    const baseStyle = window.getComputedStyle.bind(window);
    window.getComputedStyle = ((el: Element, pseudo?: string | null) => {
      if (pseudo === '::before' && el.id === 'connector-box') {
        return {
          content: '""',
          width: '0px',
          height: '80px',
          position: 'static',
          backgroundColor: 'rgba(0, 0, 0, 0)',
          backgroundImage: 'none',
          borderTopWidth: '0px',
          borderTopStyle: 'none',
          borderTopColor: 'transparent',
          borderRightWidth: '0px',
          borderRightStyle: 'none',
          borderRightColor: 'transparent',
          borderBottomWidth: '0px',
          borderBottomStyle: 'none',
          borderBottomColor: 'transparent',
          borderLeftWidth: '2px',
          borderLeftStyle: 'dashed',
          borderLeftColor: 'rgb(20, 20, 20)',
          fontSize: '16px',
          color: 'rgb(20, 20, 20)',
          opacity: '1',
          display: 'block',
          overflowX: 'visible',
          overflowY: 'visible',
          visibility: 'visible',
          transform: 'none',
          getPropertyValue: (prop: string) => {
            if (prop === 'border-left-width') return '2px';
            if (prop === 'border-left-style') return 'dashed';
            if (prop === 'border-left-color') return 'rgb(20, 20, 20)';
            if (prop.endsWith('-style')) return 'none';
            if (prop.endsWith('-width')) return '0px';
            if (prop.endsWith('-color')) return 'transparent';
            return '';
          },
        } as unknown as CSSStyleDeclaration;
      }
      if (pseudo) return { content: 'none' } as CSSStyleDeclaration;
      return baseStyle(el);
    }) as typeof window.getComputedStyle;

    const design = await executeWebsiteCapture({
      options: { ...DEFAULT_CAPTURE_OPTIONS, scrollStepDelayMs: 1 },
      machine: new CaptureStateMachine(),
    });

    // 1. Visually-hidden `text-indent: -9999px` / 0x0 "Search" span MUST be skipped!
    expect(findNode(design.root, (n) => n.type === 'TEXT' && n.text === 'Search')).toBeUndefined();

    // 2. Flex-slot wrapper `logo-slot` (574px wide) MUST NOT collapse into 92px and smash nav-links left!
    const navBarNode = findNode(design.root, (n) => n.metadata?.sourceId === 'tipalti-navbar');
    const navLinksNode = findNode(design.root, (n) => n.metadata?.sourceId === 'nav-links');
    const ctaNode = findNode(design.root, (n) => n.metadata?.sourceId === 'nav-cta');
    expect(navBarNode).toBeDefined();
    expect(navLinksNode?.x).toBe(600);
    expect(ctaNode?.x).toBe(1273);
    if (navBarNode?.layoutMode === 'HORIZONTAL') {
      // If Auto Layout was preserved, logo-slot wrapper MUST remain 574px wide!
      const logoSlotNode = findNode(navBarNode, (n) => n.metadata?.sourceId === 'logo-slot');
      expect(logoSlotNode?.width).toBe(574);
    }

    // 3. Border-only `::before` vertical dashed connector MUST be captured centered inside #connector-box!
    const connectorNode = findNode(design.root, (n) => n.metadata?.sourceId === 'connector-box');
    const dashedLine = connectorNode?.children.find((c) => c.metadata?.isPseudo === 'before');
    expect(dashedLine).toBeDefined();
    expect(dashedLine?.width).toBe(2);
    expect(dashedLine?.height).toBe(80);
    expect(dashedLine?.x).toBe(118); // (238 - 2) / 2
    expect(dashedLine?.strokes[0]?.style).toBe('DASHED');
    expect(dashedLine?.strokes[0]?.leftWeight).toBe(2);
  });

  it('[v1.6.0 Unified Gradient Rich-Text Heading, Exact CSS Gradient Matrix & Padded Nav Link Alignment] merges inline gradient spans via setRangeFills, maps 180deg/135deg gradients accurately, and preserves padding on transparent nav links', async () => {
    // 1. Exact CSS -> Figma linear-gradient UV projection matrix (180deg top->bottom & 135deg top-left->bottom-right)
    const gradDown = parseSingleCssGradient('linear-gradient(180deg, #ff0000 0%, #0000ff 100%)');
    expect(gradDown?.type).toBe('GRADIENT_LINEAR');
    if (gradDown?.type === 'GRADIENT_LINEAR') {
      const m = gradDown.gradientTransform;
      const gTop = m[0][0] * 0.5 + m[0][1] * 0 + m[0][2];
      const gBottom = m[0][0] * 0.5 + m[0][1] * 1 + m[0][2];
      expect(gTop).toBeCloseTo(0, 4);
      expect(gBottom).toBeCloseTo(1, 4);
    }

    const gradDiag = parseSingleCssGradient(
      'linear-gradient(135deg, rgb(255, 242, 209) 0%, rgb(253, 223, 86) 50%, rgb(245, 194, 68) 100%)',
    );
    expect(gradDiag?.type).toBe('GRADIENT_LINEAR');
    if (gradDiag?.type === 'GRADIENT_LINEAR') {
      const m = gradDiag.gradientTransform;
      const gTopLeft = m[0][0] * 0 + m[0][1] * 0 + m[0][2];
      const gCenter = m[0][0] * 0.5 + m[0][1] * 0.5 + m[0][2];
      const gBottomRight = m[0][0] * 1 + m[0][1] * 1 + m[0][2];
      expect(gTopLeft).toBeLessThan(gCenter);
      expect(gCenter).toBeLessThan(gBottomRight);
    }

    // 2. Unified rich-text gradient heading + padded unstyled nav link
    document.body.innerHTML = `
      <a id="nav-products-padded" href="#products" style="display:block;padding:16px 28px;font-size:16px;line-height:20px;color:rgb(20, 20, 20);">Products</a>
      <h1 id="hero-mixed-h1" style="font-size:64px;line-height:64px;color:rgb(255, 255, 255);padding-bottom:24px;">
        <span id="hero-grad-span" style="display:inline;background-image:linear-gradient(135deg, rgb(255, 242, 209) 0%, rgb(253, 223, 86) 50%, rgb(245, 194, 68) 100%);">AI built for finance,</span> without sacrificing control
      </h1>
    `;

    const navLink = document.getElementById('nav-products-padded')!;
    const heroH1 = document.getElementById('hero-mixed-h1')!;
    const heroSpan = document.getElementById('hero-grad-span')!;
    assignRect(navLink, 751, 17, 118, 56);
    assignRect(heroH1, 280, 224, 747, 152);
    assignRect(heroSpan, 280, 220, 458, 72);

    const baseStyle = window.getComputedStyle.bind(window);
    window.getComputedStyle = ((el: Element, pseudo?: string | null) => {
      if (pseudo) return { content: 'none' } as CSSStyleDeclaration;
      const st = baseStyle(el);
      if (el.id === 'hero-grad-span') {
        return new Proxy(st, {
          get(target, prop, receiver) {
            if (prop === 'backgroundClip') return 'text';
            if (prop === 'color') return 'rgba(0, 0, 0, 0)';
            if (prop === 'getPropertyValue') {
              return (name: string) => {
                if (name === '-webkit-background-clip') return 'text';
                if (name === '-webkit-text-fill-color') return 'rgba(0, 0, 0, 0)';
                return target.getPropertyValue(name);
              };
            }
            const v = Reflect.get(target, prop, receiver);
            return typeof v === 'function' ? v.bind(target) : v;
          },
        });
      }
      return st;
    }) as typeof window.getComputedStyle;

    const design = await executeWebsiteCapture({
      options: { ...DEFAULT_CAPTURE_OPTIONS, scrollStepDelayMs: 1 },
      machine: new CaptureStateMachine(),
    });

    // Padded nav link stays a 118x56 FRAME with its TEXT label indented x=28 and vertically centered inside 56px!
    const navFrame = findNode(design.root, (n) => n.metadata?.sourceId === 'nav-products-padded');
    expect(navFrame?.type).toBe('FRAME');
    expect(navFrame?.width).toBe(118);
    expect(navFrame?.height).toBe(56);
    const navText = navFrame?.children.find((c) => c.type === 'TEXT');
    expect(navText?.text).toBe('Products');
    expect(navText?.x).toBe(28);
    expect(navText?.y).toBeGreaterThanOrEqual(16);

    // Mixed gradient <h1> consolidates into ONE editable TEXT node with GRADIENT_LINEAR range fills (ZERO overlap!)
    const h1Node = findNode(design.root, (n) => n.metadata?.sourceId === 'hero-mixed-h1');
    expect(h1Node?.type).toBe('TEXT');
    expect(h1Node?.text).toBe('AI built for finance, without sacrificing control');
    expect(h1Node?.height).toBe(128); // 152 - 24px padding-bottom
    expect(h1Node?.textRuns?.length).toBeGreaterThanOrEqual(2);
    expect(h1Node?.textRuns?.[0]?.fills?.some((f) => f.type === 'GRADIENT_LINEAR')).toBe(true);

    // Verify Figma plugin applies GRADIENT_LINEAR via setRangeFills() on the first range
    const rangeFillCalls: Array<{ start: number; end: number; fills: Array<{ type: string }> }> = [];
    const { createdNodes } = installV120MockFigma([{ family: 'Inter', style: 'Regular' }]);
    const origCreateText = (globalThis as unknown as { figma: { createText: () => Record<string, unknown> } }).figma.createText;
    (globalThis as unknown as { figma: { createText: () => Record<string, unknown> } }).figma.createText = () => {
      const tn = origCreateText();
      tn.setRangeFills = (start: number, end: number, fills: Array<{ type: string }>) => {
        rangeFillCalls.push({ start, end, fills });
      };
      return tn;
    };

    const importer = new FigmaDesignImporter();
    await importer.importDocument(design, {}, {}, DEFAULT_FIGMA_IMPORT_OPTIONS, () => {});
    expect(createdNodes.some((n) => n.type === 'TEXT')).toBe(true);
    expect(rangeFillCalls.some((c) => c.fills.some((f) => f.type === 'GRADIENT_LINEAR'))).toBe(true);
  });

  it('[v1.7.0 Native Figma Alternatives for Unsupported CSS] converts clip-path polygon/circle/inset into editable VECTORs & Figma isMask vector masks, conic-gradient to GRADIENT_ANGULAR, filter:drop-shadow to DROP_SHADOW, outline to OUTSIDE stroke, and CSS border triangles to VECTORs', async () => {
    // 1. Direct unit tests for parseCssClipPath
    const triClip = parseCssClipPath('polygon(0px 0px, 100% 0px, 50% 100%)', 40, 20);
    expect(triClip?.kind).toBe('polygon');
    expect(triClip?.maskSvg).toContain('points="0,0 40,0 20,20"');

    const circleClip = parseCssClipPath('circle(50% at 50% 50%)', 100, 100);
    expect(circleClip?.kind).toBe('circle');
    expect(circleClip?.maskSvg).toContain('<circle');

    const insetClip = parseCssClipPath('inset(10px 20px round 8px)', 200, 100);
    expect(insetClip?.kind).toBe('inset');
    expect(insetClip?.maskSvg).toContain('rx="8"');

    // 2. conic-gradient() -> native Figma GRADIENT_ANGULAR
    const conic = parseSingleCssGradient('conic-gradient(from 90deg, #ff0000 0deg, #00ff00 180deg, #0000ff 360deg)');
    expect(conic?.type).toBe('GRADIENT_ANGULAR');
    expect(conic?.gradientStops).toHaveLength(3);

    // 3. End-to-end capture: leaf clip-path triangle (ZERO UNSUPPORTED_CSS warnings!),
    //    clipped <img> (Figma isMask=true), filter:drop-shadow, outline, and CSS 0x0 border triangle!
    document.body.innerHTML = `
      <div id="clip-triangle" style="background-color:rgb(255, 189, 1);"></div>
      <img id="clip-photo" src="${PNG_DATA_URI}" alt="Clipped" />
      <div id="shadow-outline-card" style="background-color:rgb(255, 255, 255);outline:2px solid rgb(37, 99, 235);">Card</div>
      <div id="css-border-caret" style="border-left:8px solid transparent;border-right:8px solid transparent;border-top:8px solid rgb(20, 20, 20);"></div>
    `;

    const clipTri = document.getElementById('clip-triangle')!;
    const clipImg = document.getElementById('clip-photo') as HTMLImageElement;
    const shadowCard = document.getElementById('shadow-outline-card')!;
    const borderCaret = document.getElementById('css-border-caret')!;

    assignRect(clipTri, 20, 20, 40, 20);
    assignRect(clipImg, 100, 20, 120, 120);
    Object.defineProperty(clipImg, 'complete', { configurable: true, value: true });
    Object.defineProperty(clipImg, 'naturalWidth', { configurable: true, value: 120 });
    Object.defineProperty(clipImg, 'naturalHeight', { configurable: true, value: 120 });
    assignRect(shadowCard, 260, 20, 180, 80);
    assignRect(borderCaret, 480, 20, 16, 8);

    const baseStyle = window.getComputedStyle.bind(window);
    window.getComputedStyle = ((el: Element, pseudo?: string | null) => {
      if (pseudo) return { content: 'none' } as CSSStyleDeclaration;
      const st = baseStyle(el);
      if (el.id === 'clip-triangle') {
        return new Proxy(st, {
          get(target, prop, receiver) {
            if (prop === 'clipPath') return 'polygon(0px 0px, 100% 0px, 50% 100%)';
            const v = Reflect.get(target, prop, receiver);
            return typeof v === 'function' ? v.bind(target) : v;
          },
        });
      }
      if (el.id === 'clip-photo') {
        return new Proxy(st, {
          get(target, prop, receiver) {
            if (prop === 'clipPath') return 'polygon(0px 0px, 100% 0px, 50% 100%)';
            const v = Reflect.get(target, prop, receiver);
            return typeof v === 'function' ? v.bind(target) : v;
          },
        });
      }
      if (el.id === 'shadow-outline-card') {
        return new Proxy(st, {
          get(target, prop, receiver) {
            if (prop === 'filter') return 'drop-shadow(rgba(0, 0, 0, 0.4) 0px 8px 16px)';
            if (prop === 'outline') return 'rgb(37, 99, 235) solid 2px';
            const v = Reflect.get(target, prop, receiver);
            return typeof v === 'function' ? v.bind(target) : v;
          },
        });
      }
      return st;
    }) as typeof window.getComputedStyle;

    const design = await executeWebsiteCapture({
      options: { ...DEFAULT_CAPTURE_OPTIONS, scrollStepDelayMs: 1 },
      machine: new CaptureStateMachine(),
    });

    // ZERO UNSUPPORTED_CSS warnings for polygon clip-path or drop-shadow!
    expect(design.warnings.filter((w) => w.code === 'UNSUPPORTED_CSS')).toHaveLength(0);

    // Leaf polygon clip-path became an editable VECTOR triangle with exact #FFBD01 fill!
    const triNode = findNode(design.root, (n) => n.metadata?.sourceId === 'clip-triangle');
    expect(triNode?.type).toBe('VECTOR');
    expect(triNode?.svgMarkup).toContain('points="0,0 40,0 20,20"');
    expect(triNode?.svgMarkup).toContain('rgb(255,189,1)');

    // A clipped <img> sits behind a vector mask, in the clipboard and in the plugin alike.
    const clippedImgNode = findNode(design.root, (n) => n.metadata?.sourceId === 'clip-photo');
    expect(clippedImgNode?.type).toBe('IMAGE');
    const clipFrame = findNode(design.root, (n) => n.children.some((c) => c.id === clippedImgNode?.id));
    expect(clipFrame?.children[0]).toMatchObject({ type: 'VECTOR', isMask: true, svgMarkup: expect.stringContaining('<polygon') });

    // filter: drop-shadow -> native DROP_SHADOW effect, outline -> OUTSIDE stroke!
    const cardNode = findNode(design.root, (n) => n.metadata?.sourceId === 'shadow-outline-card');
    expect(cardNode?.effects.some((e) => e.type === 'DROP_SHADOW' && e.radius === 16)).toBe(true);
    expect(cardNode?.strokes[0]?.align).toBe('OUTSIDE');
    expect(cardNode?.strokes[0]?.weight).toBe(2);

    // CSS 0x0 border triangle hack -> editable VECTOR triangle!
    const caretNode = findNode(design.root, (n) => n.metadata?.sourceId === 'css-border-caret');
    expect(caretNode?.type).toBe('VECTOR');
    expect(caretNode?.svgMarkup).toContain('<polygon');

    // Verify Figma plugin applies `isMask = true` vector mask cleanly during import
    const { createdNodes } = installV120MockFigma([{ family: 'Inter', style: 'Regular' }]);
    const importer = new FigmaDesignImporter();
    await importer.importDocument(design, {}, {}, DEFAULT_FIGMA_IMPORT_OPTIONS, () => {});
    expect(createdNodes.some((n) => n.isMask === true)).toBe(true);
  });

  it('[v1.8.0 Repeating-Gradient Dashed Borders, Zero-Padding Synthetic Text, Flex Pill Centering, Auto Layout Text Slot Width & Large Page Limits] eliminates gray FAQ gradient bars, prevents double-padded Log In text, vertically centers flex pills, keeps trailing FAQ + icons aligned, cushions substituted display headings, and supports 12,000+ node pages', async () => {
    // 1. Default capture limits raised so large real-world pages capture 100% instead of stopping at ~70%
    expect(DEFAULT_CAPTURE_OPTIONS.maxNodes).toBeGreaterThanOrEqual(12000);
    expect(DEFAULT_CAPTURE_OPTIONS.maxScrollSteps).toBeGreaterThanOrEqual(70);

    // 2. Repeating-linear-gradient 6px dashed divider MUST NOT become a giant gray gradient wash,
    //    and MUST convert into a clean 1px Figma DASHED bottom stroke!
    const repeatingRule =
      'repeating-linear-gradient(90deg, rgba(0, 0, 0, 0.16) 0px, rgba(0, 0, 0, 0.16) 3px, rgba(0, 0, 0, 0) 3px, rgba(0, 0, 0, 0) 6px)';
    expect(parseSingleCssGradient(repeatingRule)).toBeNull();
    const dashedStroke = parseRepeatingGradientDashedBorder(repeatingRule, '100% 1px', '0% 100%');
    expect(dashedStroke).not.toBeNull();
    expect(dashedStroke?.style).toBe('DASHED');
    expect(dashedStroke?.bottomWeight).toBe(1);
    expect(dashedStroke?.dashPattern).toEqual([3, 3]);

    // 3. End-to-end DOM capture reproducing:
    //    (a) Musemind FAQ row with repeating-linear-gradient divider + horizontal flex button (`h3` 784px + `+` icon)
    //    (b) Tipalti `Log In` mixed-content padded link (`padding: 16px 24px` + inline child)
    //    (c) Musemind `Web Design` flex-centered pill (`padding: 0 15px; height: 25px; display: flex; align-items: center`)
    //    (d) Large display heading ("Big challenge? Bring it on.") with custom webfont fallback
    document.body.innerHTML = `
      <div id="faq-row" style="width:838px;height:80px;background-repeat:no-repeat;background-position:0% 100%;background-size:100% 1px;">
        <button id="faq-btn" style="display:flex;flex-direction:row;align-items:center;justify-content:space-between;width:838px;height:80px;background-color:transparent;border:none;padding:0;">
          <h3 id="faq-question" style="font-size:20px;line-height:28px;color:rgb(20, 20, 20);text-align:left;">What does Musemind actually help businesses with?</h3>
          <span id="faq-plus" style="font-size:24px;line-height:24px;color:rgb(20, 20, 20);">+</span>
        </button>
      </div>
      <a id="tipalti-login" href="#login" style="display:inline-flex;align-items:center;justify-content:center;padding:16px 24px;background-color:rgb(17, 17, 17);color:rgb(255, 255, 255);border-radius:16px;font-size:16px;line-height:20px;">Log In<span id="login-icon" style="display:inline-block;width:12px;height:12px;"></span></a>
      <span id="musemind-pill" style="display:flex;align-items:center;justify-content:center;padding:0px 15px;border:1px solid rgb(200, 200, 200);border-radius:999px;font-size:12px;line-height:15px;color:rgb(20, 20, 20);">Web Design</span>
      <h2 id="cta-heading" style="font-family:'CustomDisplayFont', sans-serif;font-size:40px;line-height:44px;color:rgb(255, 255, 255);">Big challenge? Bring it on.</h2>
    `;

    const faqRow = document.getElementById('faq-row')!;
    const faqBtn = document.getElementById('faq-btn')!;
    const faqQ = document.getElementById('faq-question')!;
    const faqPlus = document.getElementById('faq-plus')!;
    const loginLink = document.getElementById('tipalti-login')!;
    const loginIcon = document.getElementById('login-icon')!;
    const pill = document.getElementById('musemind-pill')!;
    const ctaHeading = document.getElementById('cta-heading')!;

    assignRect(faqRow, 40, 20, 838, 80);
    assignRect(faqBtn, 40, 20, 838, 80);
    assignRect(faqQ, 40, 46, 784, 28);
    assignRect(faqPlus, 854, 48, 24, 24);
    assignRect(loginLink, 40, 140, 96, 56);
    assignRect(loginIcon, 108, 162, 12, 12);
    assignRect(pill, 40, 220, 99, 25);
    assignRect(ctaHeading, 40, 280, 260, 88);

    const baseStyle = window.getComputedStyle.bind(window);
    window.getComputedStyle = ((el: Element, pseudo?: string | null) => {
      if (pseudo) return { content: 'none' } as CSSStyleDeclaration;
      const st = baseStyle(el);
      if (el.id === 'faq-row') {
        return new Proxy(st, {
          get(target, prop, receiver) {
            if (prop === 'backgroundImage') return repeatingRule;
            if (prop === 'backgroundSize') return '100% 1px';
            if (prop === 'backgroundPosition') return '0% 100%';
            const v = Reflect.get(target, prop, receiver);
            return typeof v === 'function' ? v.bind(target) : v;
          },
        });
      }
      return st;
    }) as typeof window.getComputedStyle;

    const design = await executeWebsiteCapture({
      options: { ...DEFAULT_CAPTURE_OPTIONS, scrollStepDelayMs: 1 },
      machine: new CaptureStateMachine(),
    });

    // (a) FAQ row MUST have ZERO gradient fills and MUST carry the 1px DASHED bottom stroke!
    const faqRowNode = findNode(design.root, (n) => n.metadata?.sourceId === 'faq-row');
    expect(faqRowNode).toBeDefined();
    expect(faqRowNode?.fills.some((f) => f.type === 'GRADIENT_LINEAR')).toBe(false);
    expect(faqRowNode?.strokes.some((s) => s.style === 'DASHED' && s.bottomWeight === 1)).toBe(true);

    // (b) Tipalti `Log In` synthetic #text child MUST NOT be double-padded into the bottom-right corner!
    const loginNode = findNode(design.root, (n) => n.metadata?.sourceId === 'tipalti-login');
    const loginText = loginNode?.children.find((c) => c.type === 'TEXT');
    expect(loginText?.text).toBe('Log In');
    expect(loginText?.x).toBeLessThan(30); // NOT 48px double-padded!
    expect(loginText?.y).toBeLessThan(26); // NOT 35px pushed to bottom edge!

    // (c) Musemind `Web Design` flex-centered pill MUST vertically center its label inside 25px height!
    const pillNode = findNode(design.root, (n) => n.metadata?.sourceId === 'musemind-pill');
    const pillText = pillNode?.children.find((c) => c.type === 'TEXT');
    expect(pillText?.text).toBe('Web Design');
    expect(pillText?.y).toBeGreaterThanOrEqual(4); // Centered (~5px), NOT stuck at y=0!

    // (d) Figma Plugin: single-line TEXT inside HORIZONTAL Auto Layout preserves its 784px flex slot width
    //     (so trailing `+` icon stays on the far right!) AND substituted 40px display heading gets width cushion!
    const { createdNodes } = installV120MockFigma([{ family: 'Inter', style: 'Regular' }]);
    const importer = new FigmaDesignImporter();
    await importer.importDocument(design, {}, {}, DEFAULT_FIGMA_IMPORT_OPTIONS, () => {});

    const figmaFaqQ = createdNodes.find(
      (n) => n.type === 'TEXT' && n.characters === 'What does Musemind actually help businesses with?',
    );
    expect(figmaFaqQ).toBeDefined();
    expect(figmaFaqQ?.textAutoResize).toBe('NONE');
    expect(Number(figmaFaqQ?.width)).toBe(784);

    const figmaCtaHeading = createdNodes.find(
      (n) => n.type === 'TEXT' && n.characters === 'Big challenge? Bring it on.',
    );
    expect(figmaCtaHeading).toBeDefined();
    expect(Number(figmaCtaHeading?.width)).toBeGreaterThan(260);
  });
});
