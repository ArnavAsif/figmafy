import { base64ToUint8Array } from '@web2figma/asset-manager';
import { attachVisualLayers, captureReference, recordMotion, requestVisual } from './visualLayers.js';
import { captureEmbeds } from './captureEmbeds.js';
import { captureWebFonts } from './webFonts.js';
import { AssetRegistry } from '@web2figma/asset-manager';
import { convertCaptureToDesign } from '@web2figma/converter';
import {
  APP_VERSION,
  type CaptureOptions,
  type CaptureViewport,
  type CaptureWarning,
  type RawCaptureDocument,
  type RawElementNode,
  type Web2FigmaDocument,
} from '@web2figma/shared-schema';
import {
  resolvePendingAssets,
  compactGalleryImages,
  type BackgroundAssetFetcher,
} from '../assets/mediaExtractor.js';
import {
  pausePageAnimations,
  hideCaptureWidgets,
  recoverScrollPoses,
  settleScrollTransforms,
  restorePinnedState,
  type PinnedSnapshot,
  activateOptionalFonts,
  waitForFontsAndImages,
  waitForInteractiveStateDelay,
  waitForLayoutStabilization,
} from './captureState.js';
import { traverseDomTree } from './domTraversal.js';
import { bakeMaskIcons } from './maskIcons.js';
import { prepareVideoFrames } from './videoFrames.js';
import { rasterizePixelSvgs } from './svgPixels.js';
import { bakePatterns } from './backgroundPatterns.js';
import { uprightRotations } from './rotations.js';
import { loadSpriteFiles } from '../assets/svgReferences.js';
import { settleScrollVars, type ScrollVarPose } from './scrollVars.js';
import { settleScrollColors, type ScrollColors } from './scrollColors.js';
import {
  captureCurrentPageState,
  getFullPageDimensions,
  moveBottomBars,
  prepareFullPageForCapture,
  restorePageState,
  settledScrollPose,
  transformDeviation,
  type ScrollTransform,
  revealSkeletonImages,
} from './fullPageCapture.js';
import type { CaptureStateMachine } from './stateMachine.js';

export interface RunCaptureParams {
  options: CaptureOptions;
  targetElement?: Element;
  /** Multiple selected sections for multi-section capture */
  targetElements?: Element[];
  viewportOverride?: Partial<CaptureViewport>;
  machine: CaptureStateMachine;
  backgroundFetcher?: BackgroundAssetFetcher;
}

/**
 * End-to-end in-page website capture pipeline:
 *   1. Optional interactive state prep countdown + pause animations + wait for fonts & images
 *   2. Prepares page / lazy-load scroll (for full-page mode)
 *   3. Traverses DOM (including Shadow DOM & multi-sections) & extracts computed CSS, geometry, typography, media
 *   4. Resolves images & SVGs safely with CORS handling
 *   5. Converts raw capture into standardized Web2Figma Design JSON + Visual Fidelity QualityReport
 *   6. Always restores original scroll position & animation styles in `finally`
 */
export async function executeWebsiteCapture(
  params: RunCaptureParams,
): Promise<Web2FigmaDocument> {
  const { options, targetElement, targetElements, viewportOverride, machine, backgroundFetcher } =
    params;
  const warnings: CaptureWarning[] = [];
  const registry = new AssetRegistry();
  const unfilteredImageCache = new Map<string, Uint8Array>();
  const savedState = captureCurrentPageState();
  let restoreAnimations: (() => void) | null = null;
  let poses: Map<HTMLElement, string> | undefined;
  let scrollPoses: Map<HTMLElement, ScrollTransform> | undefined;
  let scrollVars: Map<HTMLElement, ScrollVarPose> | undefined;
  let scrollColors: ScrollColors | undefined;
  let pinnedState: PinnedSnapshot | undefined;
  let canvasFrames: Map<HTMLCanvasElement, HTMLCanvasElement> | undefined;
  let restorePoses: (() => void) | undefined;
  let restoreLazyImages: (() => void) | null = null;
  let restoreSkeletons: (() => void) | undefined;
  let restoreFonts: (() => void) | null = null;
  let restoreWidgets: (() => void) | undefined;

  machine.transition('PREPARING', 4, 'Preparing page for capture...');

  try {
    // Optional safe delay for interactive UI states (hover/dropdown/menu/modal/accordion/tab)
    if (options.stateCaptureDelayMs && options.stateCaptureDelayMs > 0) {
      await waitForInteractiveStateDelay(options.stateCaptureDelayMs, machine.signal, (sec) => {
        machine.transition(
          'PREPARING',
          6,
          `Position interactive state (${options.captureState ?? 'current'}) — capturing in ${sec}s...`,
        );
      });
    }

    const useStableMode =
      options.animationMode === 'stable' ||
      (options.animationMode === undefined && options.pauseAnimations !== false);

    const multiTargets =
      targetElements && targetElements.length > 0
        ? targetElements
        : targetElement
          ? [targetElement]
          : [];

    const fullPage = options.mode === 'full-page';
    // A chosen width counts when the page was really laid out at it (capture tabs and MCP windows).
    const canRecord = (viewportOverride ? !viewportOverride.simulated : options.viewportPreset === 'current') &&
      (fullPage || options.mode === 'visible-viewport');
    if (options.hideWidgets && !multiTargets.length) {
      restoreWidgets = hideCaptureWidgets();
      await waitForLayoutStabilization(machine.signal, 2);
    }
    const motion = canRecord && options.recordMotion
      ? await recordMotion(machine, fullPage, warnings) : [];
    if (canRecord && options.recordMotion && !options.browserReference) await requestVisual('stop').catch(() => {});
    machine.throwIfCancelled();

    let pageDims = getFullPageDimensions();
    let originX = 0;
    let originY = 0;
    let combinedRoot: RawElementNode;
    let combinedFonts = new Set<string>();
    let combinedStats = {
      totalElements: 0,
      textNodes: 0,
      imageNodes: 0,
      svgNodes: 0,
      unsupportedElements: 0,
      missingAssets: 0,
      embeddedAssets: 0,
      durationMs: 0,
      truncated: false,
    };

    // CRITICAL FIX (Heavy Scroll-Reveal & Bidirectional GSAP/AOS/Framer Animations):
    // Run the full-page lazy-load & scroll-reveal sweep, then lock animations & revealed elements
    // BEFORE scrolling back to (0, 0) so scroll-back never reverses lower sections to opacity: 0!
    if (options.mode === 'full-page' && multiTargets.length === 0) {
      const prep = await prepareFullPageForCapture(
        options,
        machine,
        warnings,
        (revealedElements) => {
          if (useStableMode && !restoreAnimations) {
            restoreAnimations = pausePageAnimations(revealedElements);
          }
        },
        canRecord,
      );
      pageDims = { width: prep.width, height: prep.height };
      restoreLazyImages = prep.restoreLazyImages;
      canvasFrames = prep.canvasFrames;
      if (useStableMode) poses = prep.visibleTransforms;
      scrollPoses = prep.scrollTransforms;
      scrollVars = prep.scrollVars;
      scrollColors = prep.scrollColors;
      pinnedState = prep.pinned;
    }

    if (useStableMode && !restoreAnimations) {
      restoreAnimations = pausePageAnimations();
    }
    if (options.includeImages) restoreSkeletons = revealSkeletonImages();

    if (options.waitForFontsAndImages) {
      machine.transition('PREPARING', 28, 'Waiting for web fonts and images...');
      await waitForFontsAndImages(machine.signal, 2200);
      restoreFonts = await activateOptionalFonts();
    }

    if (options.includeImages && options.captureVideoPosters !== false) {
      await prepareVideoFrames(machine.signal).catch(() => 0);
    }

    // Stabilize layout via 2 requestAnimationFrame cycles so bounding rects aren't captured mid-transition
    await waitForLayoutStabilization(machine.signal, 2);
    const restorePinned = pinnedState ? restorePinnedState(pinnedState) : undefined;
    const restoreScrollPoses = scrollPoses ? settleScrollTransforms(scrollPoses, transformDeviation, settledScrollPose) : undefined;
    const restoreScrollVars = scrollVars ? settleScrollVars(scrollVars) : undefined;
    const restoreScrollColors = scrollColors ? settleScrollColors(scrollColors) : undefined;
    if (poses) restorePoses = recoverScrollPoses(poses);
    if (restoreScrollPoses || restorePinned || restoreScrollVars || restoreScrollColors) {
      const restoreVisible = restorePoses;
      restorePoses = () => {
        restoreVisible?.();
        restoreScrollPoses?.();
        restoreScrollVars?.();
        restoreScrollColors?.();
        restorePinned?.();
      };
    }

    if (options.includeSvgs !== false) await loadSpriteFiles(machine.signal);
    const upright = uprightRotations(document.body ?? document.documentElement);
    if (upright.angles.size) {
      const restoreBefore = restorePoses;
      restorePoses = () => { upright.restore(); restoreBefore?.(); };
    }

    if (multiTargets.length > 1) {
      // Multi-section capture: capture each selected section cleanly and stack with 48px spacing
      machine.transition(
        'TRAVERSING',
        25,
        `Capturing ${multiTargets.length} selected sections...`,
      );
      const sectionNodes: RawElementNode[] = [];
      let maxWidth = 320;
      let cursorY = 0;
      const SECTION_GAP = 48;

      for (let i = 0; i < multiTargets.length; i++) {
        machine.throwIfCancelled();
        const el = multiTargets[i]!;
        const rect = el.getBoundingClientRect();
        const sectionOriginX = rect.left + window.scrollX;
        const sectionOriginY = rect.top + window.scrollY;

        const traversal = await traverseDomTree(
          el,
          options,
          registry,
          machine,
          warnings,
          unfilteredImageCache,
          undefined,
          upright.angles,
        );
        // Shift section tree into unified vertical stack starting at (0, cursorY)
        const dx = -sectionOriginX;
        const dy = cursorY - sectionOriginY;
        const shiftSubtree = (node: RawElementNode): void => {
          node.geometry.x = Number((node.geometry.x + dx).toFixed(2));
          node.geometry.y = Number((node.geometry.y + dy).toFixed(2));
          for (const c of node.children) shiftSubtree(c);
        };
        shiftSubtree(traversal.root);
        traversal.root.elementId = traversal.root.elementId || `section-${i + 1}`;
        sectionNodes.push(traversal.root);

        maxWidth = Math.max(maxWidth, traversal.root.geometry.width);
        cursorY += Math.max(1, traversal.root.geometry.height) + SECTION_GAP;

        for (const f of traversal.fontsDetected) combinedFonts.add(f);
        combinedStats.totalElements += traversal.stats.totalElements;
        combinedStats.textNodes += traversal.stats.textNodes;
        combinedStats.imageNodes += traversal.stats.imageNodes;
        combinedStats.svgNodes += traversal.stats.svgNodes;
        combinedStats.unsupportedElements += traversal.stats.unsupportedElements;
        combinedStats.durationMs += traversal.stats.durationMs;
        if (traversal.stats.truncated) combinedStats.truncated = true;
      }

      const totalHeight = Math.max(1, cursorY - SECTION_GAP);
      pageDims = { width: maxWidth, height: totalHeight };
      originX = 0;
      originY = 0;

      const template = sectionNodes[0]!;
      combinedRoot = {
        id: 'multi-section-root',
        tag: 'main',
        elementId: 'Captured Sections',
        classNames: [],
        geometry: {
          ...template.geometry,
          x: 0,
          y: 0,
          width: maxWidth,
          height: totalHeight,
          margin: { top: 0, right: 0, bottom: 0, left: 0 },
          padding: { top: 0, right: 0, bottom: 0, left: 0 },
        },
        typography: template.typography,
        visual: {
          ...template.visual,
          backgroundColor: 'rgba(255, 255, 255, 1)',
          backgroundImage: 'none',
          boxShadow: 'none',
        },
        layout: {
          ...template.layout,
          display: 'block',
        },
        children: sectionNodes,
      };
    } else {
      const singleTarget = multiTargets[0];
      let rootElement: Element = singleTarget ?? document.body ?? document.documentElement;

      if (options.mode === 'full-page' && !singleTarget) {
        // Already prepared via prepareFullPageForCapture() before animations were paused
        rootElement = document.body ?? document.documentElement;
      } else if ((options.mode === 'selected-section' || options.mode === 'multi-section') && singleTarget) {
        const rect = singleTarget.getBoundingClientRect();
        pageDims = {
          width: Math.max(1, rect.width),
          height: Math.max(1, rect.height),
        };
        originX = rect.left + window.scrollX;
        originY = rect.top + window.scrollY;
      } else if (options.mode === 'visible-viewport') {
        pageDims = {
          width: window.innerWidth,
          height: window.innerHeight,
        };
        originX = window.scrollX;
        originY = window.scrollY;
      }

      machine.throwIfCancelled();
      machine.transition('TRAVERSING', 30, 'Extracting DOM structure and computed CSS...');

      const traversal = await traverseDomTree(
        rootElement,
        options,
        registry,
        machine,
        warnings,
        unfilteredImageCache,
        canvasFrames,
        upright.angles,
      );
      canvasFrames?.clear();

      if (options.mode === 'full-page' && !singleTarget) {
        // Overflowing carousels and off-screen menus must not widen the exported canvas.
        pageDims = { width: window.innerWidth, height: getFullPageDimensions().height };
        traversal.root.geometry.x = 0;
        traversal.root.geometry.y = 0;
        traversal.root.geometry.width = pageDims.width;
        traversal.root.geometry.height = pageDims.height;
      } else if (options.mode === 'visible-viewport') {
        traversal.root.geometry.x = originX;
        traversal.root.geometry.y = originY;
        traversal.root.geometry.width = pageDims.width;
        traversal.root.geometry.height = pageDims.height;
      }

      combinedRoot = traversal.root;
      combinedFonts = new Set(traversal.fontsDetected);
      combinedStats = traversal.stats;
      if (canRecord && fullPage && !singleTarget && !options.browserReference && traversal.embeds.size) {
        const captured = await captureEmbeds(traversal.embeds, registry, machine);
        combinedStats.unsupportedElements -= captured;
        combinedStats.imageNodes += captured;
      }
      if (traversal.pixelSvgs.size && options.includeImages) {
        // The browser's own pixels where the tab can be read, else a drawing
        // of the markup (page web fonts fall back inside it).
        if (canRecord && fullPage && !singleTarget && !options.browserReference) {
          await captureEmbeds(traversal.pixelSvgs, registry, machine);
        }
        const markupOnly = [...traversal.pixelSvgs].filter(([, node]) => node.media?.kind === 'svg');
        await rasterizePixelSvgs(markupOnly, registry, machine.signal);
      }
      if (fullPage && !singleTarget) moveBottomBars(combinedRoot, window.innerHeight, pageDims.height);
    }

    machine.throwIfCancelled();
    restorePoses?.();
    restorePoses = undefined;
    const tiles = canRecord && options.browserReference
      ? await captureReference(machine, fullPage, pageDims.height, warnings) : [];
    if (canRecord && options.browserReference) await requestVisual('stop').catch(() => {});
    machine.throwIfCancelled();
    machine.transition('EXTRACTING_ASSETS', 68, 'Processing images, SVGs, and backgrounds...');
    await bakeMaskIcons(combinedRoot, registry, machine.signal, backgroundFetcher);
    if (options.includeBackgroundImages) await bakePatterns(combinedRoot, registry, machine.signal).catch(() => 0);

    await resolvePendingAssets(
      registry,
      warnings,
      machine.signal,
      backgroundFetcher,
      (done, total) => {
        const pct = 68 + Math.round((done / Math.max(1, total)) * 18);
        machine.transition('EXTRACTING_ASSETS', pct, `Processing assets (${done}/${total})...`);
      },
      unfilteredImageCache,
    );
    unfilteredImageCache.clear();
    await compactGalleryImages(combinedRoot, registry, machine.signal);

    machine.throwIfCancelled();
    machine.transition('CONVERTING', 88, 'Converting styles and layout into Figmafy Design JSON...');

    const assetMap = registry.toRecordMap();
    let embeddedAssets = 0;
    let missingAssets = 0;
    for (const a of Object.values(assetMap)) {
      if (a.status === 'embedded' || a.status === 'inline-svg') embeddedAssets += 1;
      else missingAssets += 1;
    }

    const viewport: CaptureViewport = {
      preset: viewportOverride?.preset ?? options.viewportPreset,
      width: viewportOverride?.width ?? window.innerWidth,
      height: viewportOverride?.height ?? window.innerHeight,
      devicePixelRatio: window.devicePixelRatio || 1,
      simulated: viewportOverride?.simulated ?? false,
      requestedWidth: viewportOverride?.requestedWidth,
    };

    const rawDocument: RawCaptureDocument = {
      captureVersion: APP_VERSION,
      capturedAt: new Date().toISOString(),
      url: window.location.href,
      domain: window.location.hostname || 'local-page',
      title: document.title || window.location.hostname || 'Untitled Page',
      mode: options.mode,
      captureState: options.captureState ?? 'current',
      viewport,
      pageDimensions: {
        width: pageDims.width,
        height: pageDims.height,
        originX,
        originY,
      },
      options,
      root: combinedRoot,
      assets: assetMap,
      fontsDetected: Array.from(combinedFonts),
      warnings,
      stats: {
        ...combinedStats,
        embeddedAssets,
        missingAssets,
      },
    };

    const designDocument = convertCaptureToDesign(rawDocument);
    if (options.extractTypography) {
      machine.transition('CONVERTING', 92, 'Matching website fonts...');
      await captureWebFonts(designDocument, machine.signal, backgroundFetcher && (async (url) => {
        const { ok, base64 } = await backgroundFetcher(url);
        return ok && base64 ? new TextDecoder().decode(base64ToUint8Array(base64)) : undefined;
      }));
      machine.throwIfCancelled();
    }
    if (fullPage || options.mode === 'visible-viewport') {
      // The browser window crops logo strips and carousels at the page's edge.
      // Every slide stays a layer: "Clip content" off on the page shows them.
      designDocument.root.clipping = true;
      designDocument.root.layoutMode = 'NONE';
    }
    attachVisualLayers(designDocument, tiles, motion);

    machine.transition('FINALIZING', 96, 'Validating visual fidelity & finalizing package...');
    machine.transition('COMPLETED', 100, 'Capture completed!');
    return designDocument;
  } finally {
    restoreWidgets?.();
    restorePoses?.();
    restoreFonts?.();
    if (restoreLazyImages) restoreLazyImages();
    restoreSkeletons?.();
    if (restoreAnimations) restoreAnimations();
    if (options.mode === 'full-page' && !targetElement && !(targetElements && targetElements.length > 0)) {
      restorePageState(savedState);
    }
  }
}
