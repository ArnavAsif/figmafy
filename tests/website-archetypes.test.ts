// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { figmaLayers } from '../apps/chrome-extension/src/export/figmaLayers.js';
import { collectImages } from '../apps/chrome-extension/src/export/figmaImages.js';
import { exportDesignToZip, importDesignFromZip } from '@web2figma/asset-manager';
import {
  DEFAULT_CAPTURE_OPTIONS,
  validateWeb2FigmaDocument,
  type CaptureOptions,
  type DesignNode,
} from '@web2figma/shared-schema';
import { executeWebsiteCapture } from '../apps/chrome-extension/src/capture/captureOrchestrator.js';
import { CaptureStateMachine } from '../apps/chrome-extension/src/capture/stateMachine.js';
import { checkUrlAccessibility } from '../apps/chrome-extension/src/utils/messages.js';
import { FigmaDesignImporter } from '../apps/figma-plugin/src/importer/importOrchestrator.js';
import { DEFAULT_FIGMA_IMPORT_OPTIONS } from '../apps/figma-plugin/src/messages.js';

/**
 * Helper: gives jsdom elements deterministic layout rects so capture geometry & Auto Layout tests
 * run realistically without needing a live Chrome binary.
 */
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

function collectTypes(node: DesignNode, out: string[] = []): string[] {
  out.push(node.type);
  for (const child of node.children) collectTypes(child, out);
  return out;
}

function collectTexts(node: DesignNode, out: string[] = []): string[] {
  if (node.type === 'TEXT' && node.text) out.push(node.text);
  for (const child of node.children) collectTexts(child, out);
  return out;
}

/**
 * Installs an accurate in-memory mock of the official Figma Plugin API
 * to verify our Figma Plugin importer end-to-end against real captured documents.
 */
function installMockFigmaApi(availableFonts: string[] = ['Inter::Regular', 'Inter::Bold']) {
  const createdNodes: Array<Record<string, unknown>> = [];
  const loadedFonts: string[] = [];

  const makeBaseNode = (type: string) => {
    const children: Array<Record<string, unknown>> = [];
    const pluginData: Record<string, string> = {};
    const node: Record<string, unknown> = {
      type,
      name: '',
      x: 0,
      y: 0,
      width: 100,
      height: 100,
      opacity: 1,
      fills: [],
      strokes: [],
      effects: [],
      children,
      removed: false,
      resize(w: number, h: number) {
        if (w <= 0 || h < 0) throw new Error('Invalid Figma dimensions');
        this.width = w;
        this.height = h;
      },
      appendChild(child: Record<string, unknown>) {
        children.push(child);
      },
      setPluginData(k: string, v: string) {
        pluginData[k] = v;
      },
      getPluginData(k: string) {
        return pluginData[k] ?? '';
      },
      remove() {
        this.removed = true;
      },
    };
    createdNodes.push(node);
    return node;
  };

  const page = makeBaseNode('PAGE');
  page.selection = [];

  const mockFigma = {
    currentPage: page,
    viewport: {
      scrollAndZoomIntoView: () => {},
    },
    createFrame: () => makeBaseNode('FRAME'),
    createRectangle: () => makeBaseNode('RECTANGLE'),
    createLine: () => makeBaseNode('LINE'),
    createText: () => {
      const t = makeBaseNode('TEXT');
      t.characters = '';
      t.fontName = null;
      return t;
    },
    createNodeFromSvg: (svg: string) => {
      if (!svg.includes('<svg')) throw new Error('Invalid SVG');
      const f = makeBaseNode('FRAME');
      f.svgSource = svg;
      return f;
    },
    createImage: (bytes: Uint8Array) => ({
      hash: `img-hash-${bytes.byteLength}`,
    }),
    group: (nodes: Array<Record<string, unknown>>, parent: Record<string, unknown>) => {
      const g = makeBaseNode('GROUP');
      g.children = nodes;
      (parent.children as Array<Record<string, unknown>>).push(g);
      return g;
    },
    loadFontAsync: async (font: { family: string; style: string }) => {
      const key = `${font.family}::${font.style}`;
      if (!availableFonts.includes(key)) {
        throw new Error(`Font not installed: ${key}`);
      }
      loadedFonts.push(key);
    },
  };

  (globalThis as Record<string, unknown>).figma = mockFigma;
  return { mockFigma, createdNodes, loadedFonts, page };
}

beforeEach(() => {
  document.body.innerHTML = '';
  document.title = 'Test Page';
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 });
  window.scrollTo = (() => {}) as typeof window.scrollTo;
  const origGetComputedStyle = window.getComputedStyle.bind(window);
  window.getComputedStyle = ((el: Element, pseudo?: string | null) => {
    if (pseudo) {
      return { content: 'none' } as CSSStyleDeclaration;
    }
    return origGetComputedStyle(el);
  }) as typeof window.getComputedStyle;
  assignRect(document.body, 0, 0, 1440, 1200);
});

describe('Chrome Extension restrictions & 12 website archetype E2E tests', () => {
  it('keeps a small centered SVG independent of its rounded button in native and ZIP imports', async () => {
    const arrow = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="10" viewBox="0 0 42 37" fill="none">' +
      '<path d="M24 3L39 18M39 18H3M39 18L24 34" stroke="#141414" stroke-width="5.24453"/></svg>';
    document.body.innerHTML = `<a role="button" style="background-color:#efefef;color:transparent;
      background-image:url(data:image/svg+xml;base64,${btoa(arrow)});background-position:50% 50%;
      background-repeat:no-repeat;border-radius:16px">Explore</a>`;
    assignRect(document.querySelector('a')!, 10, 20, 50, 50);
    const design = await executeWebsiteCapture({
      options: { ...DEFAULT_CAPTURE_OPTIONS, mode: 'visible-viewport' }, machine: new CaptureStateMachine(),
    });
    const button = design.root.children[0]!;
    expect(design.qualityReport?.missingButtonTextCount).toBe(0);
    expect(button).toMatchObject({ type: 'FRAME', width: 50, height: 50, fills: [{ type: 'SOLID' }] });
    expect(button.children).toHaveLength(1);
    const icon = button.children[0]!;
    expect(icon).toMatchObject({ type: 'VECTOR', x: 13, y: 20, width: 24, height: 10 });
    for (const clipboard of [true, false]) {
      const images = await collectImages(design, clipboard);
      expect(images.vectors.get(icon)?.[0]?.weight).toBeCloseTo(5.24453 * 10 / 37);
    }
    const bundle = await importDesignFromZip(await exportDesignToZip(design));
    const { createdNodes } = installMockFigmaApi();
    await new FigmaDesignImporter().importDocument(bundle.document, bundle.binaryAssets,
      bundle.svgAssets, DEFAULT_FIGMA_IMPORT_OPTIONS, () => {});
    expect(createdNodes.find(n => n.svgSource)).toMatchObject({ x: 13, y: 20, width: 24, height: 10 });
  });

  it('blocks restricted Chrome internal pages cleanly', () => {
    expect(checkUrlAccessibility('chrome://extensions').accessible).toBe(false);
    expect(checkUrlAccessibility('chrome-extension://abc/popup.html').accessible).toBe(false);
    expect(checkUrlAccessibility('https://chromewebstore.google.com/detail/foo').accessible).toBe(
      false,
    );
    expect(checkUrlAccessibility('https://example.com').accessible).toBe(true);
  });

  it('captures Simple HTML, React, Next.js, Shopify, WordPress, SaaS Landing, Images, Flex, Grid, Custom Fonts, and SVGs', async () => {
    document.title = 'Acme Store & SaaS Landing';
    document.body.innerHTML = `
      <div id="__next">
        <div id="root">
          <header id="site-header" style="display:flex;flex-direction:row;justify-content:space-between;align-items:center;padding:16px 32px;gap:24px;background-color:#ffffff;border-bottom:1px solid #e2e8f0;">
            <div class="brand-logo" style="display:flex;align-items:center;gap:8px;">
              <svg width="24" height="24" viewBox="0 0 24 24" style="color:#2563eb;"><path fill="currentColor" d="M2 2h20v20H2z"/></svg>
              <span style="font-family:'Plus Jakarta Sans', sans-serif;font-size:18px;font-weight:700;color:#0f172a;">Acme</span>
            </div>
            <nav style="display:flex;gap:16px;">
              <a href="https://example.com/shop" style="color:#334155;font-size:14px;">Shop</a>
              <button style="background-color:#2563eb;color:#ffffff;padding:8px 16px;border-radius:8px;">Get Started</button>
            </nav>
          </header>

          <section id="hero" style="background-image:linear-gradient(135deg, #eff6ff 0%, #ffffff 100%);padding:48px 32px;">
            <h1 style="font-family:'Space Grotesk', sans-serif;font-size:48px;font-weight:700;color:#0f172a;">Build Editable Designs</h1>
            <p style="font-size:16px;color:#475569;">Convert websites into real Figma layers.</p>
          </section>

          <section id="shopify-grid" class="product-grid" style="display:grid;grid-template-columns:300px 300px 300px;column-gap:24px;row-gap:24px;padding:32px;">
            <article class="product-card" style="background-color:#ffffff;border:1px solid #e2e8f0;border-radius:12px;box-shadow:0px 4px 12px rgba(0,0,0,0.08);padding:16px;">
              <img alt="Minimal Watch" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" style="width:268px;height:200px;object-fit:cover;" />
              <h2 style="font-size:18px;font-weight:600;">Minimal Watch</h2>
              <span style="font-size:14px;color:#2563eb;">$199.00</span>
            </article>
            <article class="product-card" style="background-color:#ffffff;border:1px solid #e2e8f0;border-radius:12px;padding:16px;">
              <img alt="Missing CDN Photo" src="https://blocked-cdn.invalid/photo.jpg" style="width:268px;height:200px;" />
              <h2 style="font-size:18px;font-weight:600;">Desk Lamp</h2>
            </article>
          </section>

          <article class="wp-post" style="padding:24px 32px;">
            <blockquote style="border-left:4px solid #2563eb;padding-left:16px;">WordPress editorial quote block.</blockquote>
          </article>

          <div data-web2figma-ignore="true" id="web2figma-selector-host">SHOULD NEVER BE CAPTURED</div>
          <div style="display:none;">HIDDEN SECRET TEXT</div>
        </div>
      </div>
    `;

    // Assign realistic bounding rects
    const set = (sel: string, x: number, y: number, w: number, h: number) => {
      const el = document.querySelector(sel);
      if (el) assignRect(el, x, y, w, h);
    };

    set('#__next', 0, 0, 1440, 1100);
    set('#root', 0, 0, 1440, 1100);
    set('#site-header', 0, 0, 1440, 72);
    set('.brand-logo', 32, 20, 120, 32);
    set('svg', 32, 24, 24, 24);
    set('.brand-logo span', 64, 24, 80, 24);
    set('nav', 1180, 16, 228, 40);
    set('nav a', 1180, 26, 48, 20);
    set('nav button', 1244, 16, 120, 40);
    set('#hero', 0, 72, 1440, 260);
    set('#hero h1', 32, 120, 700, 56);
    set('#hero p', 32, 192, 500, 24);
    set('#shopify-grid', 0, 332, 1440, 360);
    const cards = document.querySelectorAll('.product-card');
    if (cards[0]) assignRect(cards[0], 32, 364, 300, 300);
    if (cards[1]) assignRect(cards[1], 356, 364, 300, 300);
    const imgs = document.querySelectorAll('img');
    if (imgs[0]) assignRect(imgs[0], 48, 380, 268, 200);
    if (imgs[1]) assignRect(imgs[1], 372, 380, 268, 200);
    document.querySelectorAll('.product-card h2').forEach((el, i) =>
      assignRect(el, i === 0 ? 48 : 372, 592, 200, 24),
    );
    set('.product-card span', 48, 622, 80, 20);
    set('.wp-post', 0, 700, 1440, 120);
    set('blockquote', 32, 724, 600, 40);

    const machine = new CaptureStateMachine();
    const design = await executeWebsiteCapture({
      options: { ...DEFAULT_CAPTURE_OPTIONS, scrollStepDelayMs: 1 },
      machine,
    });

    // Validate schema
    const validation = validateWeb2FigmaDocument(design);
    expect(validation.valid).toBe(true);

    // Extension overlay and display:none must NEVER appear
    const texts = collectTexts(design.root);
    expect(texts).not.toContain('SHOULD NEVER BE CAPTURED');
    expect(texts).not.toContain('HIDDEN SECRET TEXT');
    expect(texts).toContain('Build Editable Designs');
    expect(texts).toContain('Get Started');
    expect(texts).toContain('Minimal Watch');
    expect(texts).toContain('$199.00');
    expect(texts).toContain('WordPress editorial quote block.');

    // Node types cover FRAME, TEXT, IMAGE, VECTOR
    const types = new Set(collectTypes(design.root));
    expect(types.has('FRAME')).toBe(true);
    expect(types.has('TEXT')).toBe(true);
    expect(types.has('IMAGE')).toBe(true);
    expect(types.has('VECTOR')).toBe(true);

    // SVG resolved currentColor to computed color
    const svgAsset = Object.values(design.assets).find((a) => a.kind === 'svg');
    expect(svgAsset?.svgMarkup).toContain('rgb(37, 99, 235)');

    // Flexbox header detected as Auto Layout
    expect(design.stats.autoLayoutFrames).toBeGreaterThanOrEqual(1);

    // Custom fonts recorded
    expect(design.metadata.fontsDetected.some((f) => f.includes('Space Grotesk'))).toBe(true);

    // Full ZIP export -> ZIP import -> Figma Plugin import!
    const zipBytes = await exportDesignToZip(design);
    const bundle = await importDesignFromZip(zipBytes);

    const { createdNodes, page } = installMockFigmaApi(['Inter::Regular', 'Inter::Bold']);
    const importer = new FigmaDesignImporter();
    const report = await importer.importDocument(
      bundle.document,
      bundle.binaryAssets,
      bundle.svgAssets,
      DEFAULT_FIGMA_IMPORT_OPTIONS,
      () => {},
    );

    expect(report).not.toBeNull();
    expect(report!.createdCount).toBeGreaterThan(10);
    expect(report!.failedCount).toBe(0);
    // Custom font "Space Grotesk" wasn't in mock availableFonts, so fallback to Inter must be reported!
    expect(report!.fontFallbacks.some((f) => f.requested.includes('Space Grotesk'))).toBe(true);
    // Missing CDN image tracked cleanly without crashing
    expect(report!.missingAssets.length).toBeGreaterThanOrEqual(1);
    // Editable Text nodes were created on the Figma page
    expect(createdNodes.some((n) => n.type === 'TEXT' && n.characters === 'Build Editable Designs')).toBe(
      true,
    );
    expect((page.children as unknown[]).length).toBe(1);
  });

  it('supports Selected Section Capture and enforces maxNodes limit on long pages', async () => {
    const section = document.createElement('section');
    section.id = 'pricing-section';
    section.innerHTML = '<h2>Pricing</h2><p>$29/mo</p>';
    document.body.appendChild(section);
    assignRect(section, 100, 400, 800, 300);
    assignRect(section.querySelector('h2')!, 120, 420, 200, 32);
    assignRect(section.querySelector('p')!, 120, 464, 100, 20);

    const machine = new CaptureStateMachine();
    const sectionDesign = await executeWebsiteCapture({
      options: { ...DEFAULT_CAPTURE_OPTIONS, mode: 'selected-section' },
      targetElement: section,
      machine,
    });

    expect(sectionDesign.metadata.mode).toBe('selected-section');
    expect(sectionDesign.metadata.pageWidth).toBe(800);
    expect(sectionDesign.metadata.pageHeight).toBe(300);
    expect(collectTexts(sectionDesign.root)).toContain('Pricing');
    const layers = figmaLayers(sectionDesign.root, new Map());
    expect(layers).toContainEqual(expect.objectContaining({ type: 'FRAME', size: { x: 800, y: 300 } }));
    expect(layers).toContainEqual(expect.objectContaining({
      type: 'TEXT', textData: expect.objectContaining({ characters: 'Pricing' }),
    }));

    // Long page truncation guard test
    const longContainer = document.createElement('div');
    for (let i = 0; i < 60; i++) {
      const item = document.createElement('p');
      item.textContent = `Row ${i}`;
      assignRect(item, 0, i * 40, 400, 30);
      longContainer.appendChild(item);
    }
    document.body.appendChild(longContainer);
    assignRect(longContainer, 0, 0, 400, 2400);

    const limitedOptions: CaptureOptions = {
      ...DEFAULT_CAPTURE_OPTIONS,
      maxNodes: 20,
      scrollStepDelayMs: 1,
    };
    const truncatedDesign = await executeWebsiteCapture({
      options: limitedOptions,
      targetElement: longContainer,
      machine: new CaptureStateMachine(),
    });
    expect(truncatedDesign.warnings.some((w) => w.code === 'MAX_NODES_REACHED')).toBe(true);
    expect(truncatedDesign.stats.totalNodes).toBeLessThanOrEqual(22);
  });
});
