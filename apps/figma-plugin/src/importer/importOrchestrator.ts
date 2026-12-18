import { countDesignNodes, type Web2FigmaDocument } from '@web2figma/shared-schema';
import { FontResolver } from '../assets/fontResolver.js';
import { FigmaImageStore } from '../assets/imageStore.js';
import {
  generateFigmaNode,
  type GenerationContext,
} from '../generators/nodeGenerator.js';
import type {
  FigmaImportOptions,
  ImportPlacement,
  ImportProgressPayload,
  ImportSummaryReport,
} from '../messages.js';

/** Plugin data key that marks frames created by Claude imports (idempotency). */
export const FIGMAFY_KEY = 'figmafyKey';

/** Finds a page by name, or appends a new one. Existing pages are never renamed. */
export async function findOrCreatePage(name: string): Promise<{ page: PageNode; created: boolean }> {
  const wanted = name.trim().toLowerCase();
  const existing = figma.root.children.find(p => p.name.trim().toLowerCase() === wanted);
  if (existing) return { page: existing, created: false };
  const page = figma.createPage();
  page.name = name.trim().slice(0, 80) || 'Page';
  return { page, created: true };
}

/**
 * Calculates a clean non-overlapping canvas X coordinate to the right of existing top-level
 * frames on the current page — ideal for importing Desktop, Tablet, and Mobile captures side-by-side.
 */
function findNextCanvasPosition(page: PageNode): { x: number; y: number } {
  const existing = page.children;
  if (existing.length === 0) {
    return { x: 0, y: 0 };
  }
  let maxRight = -Infinity;
  let minY = Infinity;
  for (const node of existing) {
    const right = node.x + node.width;
    if (right > maxRight) maxRight = right;
    if (node.y < minY) minY = node.y;
  }
  return {
    x: Number.isFinite(maxRight) ? Math.round(maxRight + 120) : 0,
    y: Number.isFinite(minY) ? Math.round(minY) : 0,
  };
}

export class FigmaDesignImporter {
  private activeContext: GenerationContext | null = null;

  cancel(): void {
    if (this.activeContext) {
      this.activeContext.cancelled = true;
    }
  }

  async importDocument(
    doc: Web2FigmaDocument,
    binaryAssets: Record<string, Uint8Array>,
    svgAssets: Record<string, string>,
    options: FigmaImportOptions,
    onProgress: (payload: ImportProgressPayload) => void,
    placement?: ImportPlacement,
  ): Promise<ImportSummaryReport | null> {
    const startMs = Date.now();
    let page = figma.currentPage;
    if (placement?.pageName) page = (await findOrCreatePage(placement.pageName)).page;
    // With dynamic-page access only the current page is loaded; others load on demand.
    if (page !== figma.currentPage) await page.loadAsync();
    if (placement?.key && !placement.reimport) {
      // A retried or resumed job must not duplicate a frame it already created.
      const previous = page.findChild(node => node.getPluginData(FIGMAFY_KEY) === placement.key);
      if (previous) {
        return {
          rootFrameName: previous.name, createdCount: 0, failedCount: 0, importedAssetsCount: 0,
          missingAssets: [], fontFallbacks: [], textWrappingMismatches: [], importErrors: [],
          warnings: ['This capture was already imported; the existing frame was kept.'],
          prototypeReady: false, durationMs: Date.now() - startMs,
          placement: { skipped: true, nodeId: previous.id, pageId: page.id, pageName: page.name, frameName: previous.name },
        };
      }
    }
    const totalNodes = countDesignNodes(doc.root);
    const fontResolver = new FontResolver();
    const imageStore = new FigmaImageStore(doc.assets, binaryAssets, svgAssets);

    const ctx: GenerationContext = {
      options,
      fontResolver,
      imageStore,
      totalNodes,
      processed: 0,
      created: 0,
      failed: 0,
      warnings: [],
      importErrors: [],
      textWrappingMismatches: [],
      cancelled: false,
      onProgress: (message) => {
        onProgress({
          processed: ctx.processed,
          total: ctx.totalNodes,
          created: ctx.created,
          failed: ctx.failed,
          message,
        });
      },
    };

    this.activeContext = ctx;

    try {
      ctx.onProgress('Preparing Figma canvas...');
      const position = findNextCanvasPosition(page);

      const rootScene = await generateFigmaNode(
        doc.root,
        page,
        false,
        ctx,
        true,
      );

      if (ctx.cancelled) {
        if (rootScene && !rootScene.removed) {
          rootScene.remove();
        }
        return null;
      }

      if (!rootScene) throw new Error(ctx.importErrors[0]?.reason ?? 'Unable to create the frame.');
      let prototypeReady = false;
      rootScene.x = position.x;
      rootScene.y = position.y;
      if (placement?.frameName) rootScene.name = placement.frameName;
      if (placement?.key) rootScene.setPluginData(FIGMAFY_KEY, placement.key);
      if (rootScene.type === 'FRAME' && page.flowStartingPoints) {
        try {
          page.flowStartingPoints = [
            ...page.flowStartingPoints,
            { nodeId: rootScene.id, name: rootScene.name },
          ];
          prototypeReady = true;
        } catch {
          ctx.warnings.push('Could not add a prototype starting point. Select the frame and click Present.');
        }
      }
      if (page.id === figma.currentPage.id) {
        figma.currentPage.selection = [rootScene];
        figma.viewport.scrollAndZoomIntoView([rootScene]);
      }

      ctx.onProgress('Import finished!');

      return {
        rootFrameName: rootScene.name,
        prototypeReady,
        createdCount: ctx.created,
        failedCount: ctx.failed,
        importedAssetsCount: imageStore.getImportedAssetCount(),
        missingAssets: imageStore.getMissingAssets(),
        fontFallbacks: fontResolver.getFallbackReport(),
        textWrappingMismatches: ctx.textWrappingMismatches,
        importErrors: ctx.importErrors,
        warnings: ctx.warnings,
        durationMs: Date.now() - startMs,
        placement: placement
          ? { skipped: false, nodeId: rootScene.id, pageId: page.id, pageName: page.name, frameName: rootScene.name }
          : undefined,
      };
    } finally {
      this.activeContext = null;
    }
  }
}
