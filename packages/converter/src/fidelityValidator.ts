import type {
  DesignNode,
  DiagnosticEntry,
  QualityReport,
  RawCaptureDocument,
  RawElementNode,
  VisualMismatchItem,
  Web2FigmaDocument,
} from '@web2figma/shared-schema';
import { splitFontFamilies } from './typographyMapper.js';

function collectSubtreeText(node: DesignNode): string {
  const parts: string[] = [];
  const walk = (n: DesignNode): void => {
    if (n.type === 'TEXT' && n.text && !n.metadata?.isPseudo) {
      parts.push(n.text.trim());
    }
    for (const c of n.children) walk(c);
  };
  walk(node);
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

/**
 * Visual Fidelity Validation Engine (v1.2):
 * Audits captured DOM geometry, button text integrity, typography, fonts, clipping,
 * and asset lifecycle against the converted Web2Figma Design tree.
 */
export function buildQualityReport(
  raw: RawCaptureDocument,
  design: Web2FigmaDocument,
): QualityReport {
  const mismatches: VisualMismatchItem[] = [];
  const diagnostics: DiagnosticEntry[] = [];
  const unsupportedProps = new Set<string>();
  const unloadedFonts = new Set<string>();

  let reconstructedEditable = 0;
  let hybridPartialCount = 0;
  let rasterFallbackCount = 0;
  let autoLayoutApplied = 0;
  let layoutFallbackCount = 0;
  let unsupportedCssCount = 0;
  let missingButtonTextCount = 0;
  let textWrappingMismatches = 0;

  const pushDiagnostic = (entry: DiagnosticEntry): void => {
    if (diagnostics.length < 60) {
      diagnostics.push(entry);
    }
  };

  // Map raw elements by id to verify geometry, fonts, and button text integrity
  const rawById = new Map<string, RawElementNode>();
  const indexRaw = (n: RawElementNode): void => {
    rawById.set(n.id, n);
    if (n.typography.fontLoaded === false) {
      const primary = splitFontFamilies(n.typography.fontFamily)[0];
      if (primary) unloadedFonts.add(primary);
    }
    for (const c of n.children) indexRaw(c);
  };
  indexRaw(raw.root);

  const inspectNode = (
    node: DesignNode,
    parentAbsX: number,
    parentAbsY: number,
    isRoot: boolean,
  ): void => {
    const strategy = node.reconstructionStrategy ?? 'EDITABLE';
    if (strategy === 'EDITABLE') reconstructedEditable += 1;
    else if (strategy === 'HYBRID_PARTIAL') hybridPartialCount += 1;
    else rasterFallbackCount += 1;

    if (node.layoutMode !== 'NONE') {
      autoLayoutApplied += 1;
    } else if (node.metadata?.autoLayoutHint?.detected && !node.metadata.autoLayoutHint.applied) {
      layoutFallbackCount += 1;
      const reason =
        node.metadata.autoLayoutHint.reason ??
        `Layout "${node.metadata.autoLayoutHint.sourceDisplay}" preserved using exact coordinates.`;
      if (mismatches.length < 40) {
        mismatches.push({
          category: 'LAYOUT_FALLBACK',
          severity: 'info',
          nodeId: node.id,
          nodeName: node.name,
          message: reason,
        });
      }
      pushDiagnostic({
        category: 'LAYOUT_FALLBACK',
        severity: 'info',
        nodeId: node.id,
        nodeName: node.name,
        expected: node.metadata.autoLayoutHint.sourceDisplay,
        actual: 'Absolute frame coordinates',
        reason,
        fallbackUsed: true,
      });
    }

    if (node.metadata?.unsupportedCss) {
      for (const [prop, val] of Object.entries(node.metadata.unsupportedCss)) {
        unsupportedCssCount += 1;
        unsupportedProps.add(prop);
        const msg = `CSS "${prop}: ${val.slice(0, 60)}" has no 1:1 Figma equivalent.`;
        if (mismatches.length < 40) {
          mismatches.push({
            category: 'UNSUPPORTED_CSS',
            severity: 'warning',
            nodeId: node.id,
            nodeName: node.name,
            message: msg,
          });
        }
        pushDiagnostic({
          category: 'UNSUPPORTED_CSS',
          severity: 'warning',
          nodeId: node.id,
          nodeName: node.name,
          expected: `${prop}: ${val.slice(0, 60)}`,
          actual: 'Approximated in Figma',
          reason: 'Property has no direct Figma Plugin API equivalent.',
          fallbackUsed: true,
        });
      }
    }

    const absX = isRoot ? raw.pageDimensions.originX : parentAbsX + node.x;
    const absY = isRoot ? raw.pageDimensions.originY : parentAbsY + node.y;
    const rawNode = rawById.get(node.id);

    // Button Text Integrity Audit (P0-BTN-1)
    if (rawNode?.visibleTextSnapshot && rawNode.visibleTextSnapshot.length > 0) {
      const convertedText = collectSubtreeText(node);
      const normExpected = rawNode.visibleTextSnapshot.toLowerCase();
      const normActual = convertedText.toLowerCase();
      if (!normActual || !normActual.includes(normExpected)) {
        missingButtonTextCount += 1;
        const msg = `Button "${node.name}" lost visible text (expected "${rawNode.visibleTextSnapshot}", got "${convertedText || '(empty)'}").`;
        if (mismatches.length < 40) {
          mismatches.push({
            category: 'MISSING_BUTTON_TEXT',
            severity: 'warning',
            nodeId: node.id,
            nodeName: node.name,
            message: msg,
          });
        }
        pushDiagnostic({
          category: 'MISSING_BUTTON_TEXT',
          severity: 'error',
          nodeId: node.id,
          nodeName: node.name,
          expected: rawNode.visibleTextSnapshot,
          actual: convertedText || '(empty)',
          reason: 'Visible interactive button label did not survive DOM-to-Design conversion.',
          fallbackUsed: false,
        });
      }
    }

    // Empty TEXT node check
    if (node.type === 'TEXT' && (!node.text || !node.text.trim())) {
      textWrappingMismatches += 1;
      pushDiagnostic({
        category: 'TYPOGRAPHY',
        severity: 'warning',
        nodeId: node.id,
        nodeName: node.name,
        expected: 'Non-empty visible text',
        actual: '(empty string)',
        reason: 'Generated TEXT node contains no visible characters.',
        fallbackUsed: false,
      });
    }

    if (!isRoot && rawNode) {
      const dx = Math.abs(absX - rawNode.geometry.x);
      const dy = Math.abs(absY - rawNode.geometry.y);
      if (dx > 2 || dy > 2) {
        const msg = `Position offset differs by (${dx.toFixed(1)}px, ${dy.toFixed(1)}px) from source DOM.`;
        if (mismatches.length < 40) {
          mismatches.push({
            category: 'POSITION',
            severity: 'warning',
            nodeId: node.id,
            nodeName: node.name,
            message: msg,
          });
        }
        pushDiagnostic({
          category: 'POSITION',
          severity: 'warning',
          nodeId: node.id,
          nodeName: node.name,
          expected: `(${rawNode.geometry.x}, ${rawNode.geometry.y})`,
          actual: `(${absX.toFixed(1)}, ${absY.toFixed(1)})`,
          reason: msg,
          fallbackUsed: false,
        });
      }

      const dw = Math.abs(node.width - rawNode.geometry.width);
      const dh = Math.abs(node.height - rawNode.geometry.height);
      if ((dw > 2 || dh > 2) && rawNode.geometry.width >= 1 && rawNode.geometry.height >= 1) {
        const msg = `Size differs by (${dw.toFixed(1)}px × ${dh.toFixed(1)}px) from source DOM.`;
        if (mismatches.length < 40) {
          mismatches.push({
            category: 'SIZE',
            severity: 'warning',
            nodeId: node.id,
            nodeName: node.name,
            message: msg,
          });
        }
        pushDiagnostic({
          category: 'SIZE',
          severity: 'warning',
          nodeId: node.id,
          nodeName: node.name,
          expected: `${rawNode.geometry.width}×${rawNode.geometry.height}`,
          actual: `${node.width}×${node.height}`,
          reason: msg,
          fallbackUsed: false,
        });
      }
    }

    // Clipping bounds check
    if (node.clipping && !isRoot) {
      for (const child of node.children) {
        const overflowRight = child.x + child.width - node.width;
        const overflowBottom = child.y + child.height - node.height;
        if (overflowRight > 24 || overflowBottom > 24) {
          if (mismatches.length < 40) {
            mismatches.push({
              category: 'CLIPPING',
              severity: 'info',
              nodeId: child.id,
              nodeName: child.name,
              message: `Child extends beyond clipped parent "${node.name}" (clipped to frame bounds).`,
            });
          }
          break;
        }
      }
    }

    for (const child of node.children) {
      inspectNode(child, absX, absY, false);
    }
  };

  inspectNode(design.root, raw.pageDimensions.originX, raw.pageDimensions.originY, true);

  let imagesEmbedded = 0;
  let imagesMissing = 0;
  let packagedAssets = 0;
  let svgsEmbedded = 0;

  for (const asset of Object.values(design.assets)) {
    if (asset.lifecycleStatus === 'PACKAGED') packagedAssets += 1;
    if (asset.kind === 'svg' && asset.status === 'inline-svg') {
      svgsEmbedded += 1;
    } else if (asset.status === 'embedded' || asset.status === 'inline-svg') {
      imagesEmbedded += 1;
    } else {
      imagesMissing += 1;
      const lifecycle = asset.lifecycleStatus ?? (asset.status === 'failed-cors' ? 'BLOCKED_BY_CORS' : 'FAILED');
      const reason = asset.error ?? asset.status;
      if (mismatches.length < 40) {
        mismatches.push({
          category: 'MISSING_ASSET',
          severity: 'warning',
          message: `[${lifecycle}] Asset ${asset.id} unavailable (${reason}).`,
        });
      }
      pushDiagnostic({
        category: 'MISSING_ASSET',
        severity: 'warning',
        nodeId: asset.id,
        nodeName: asset.originalUrl ?? asset.id,
        expected: 'Embedded binary or inline SVG asset',
        actual: lifecycle,
        reason,
        fallbackUsed: true,
      });
    }
  }

  for (const font of unloadedFonts) {
    if (mismatches.length < 40) {
      mismatches.push({
        category: 'TYPOGRAPHY',
        severity: 'info',
        message: `Font "${font}" was not reported loaded by document.fonts; Figma may substitute.`,
      });
    }
  }

  // Honest fidelity score (0..100). Never report 100 when missing content/assets or warnings exist.
  let score = 100;
  score -= Math.min(35, missingButtonTextCount * 15);
  score -= Math.min(25, imagesMissing * 5);
  score -= Math.min(20, unsupportedCssCount * 2);
  score -= Math.min(10, unloadedFonts.size * 2);
  score -= Math.min(10, raw.stats.unsupportedElements * 3);
  if (raw.stats.truncated) score -= 12;

  const warningMismatches = mismatches.filter((m) => m.severity === 'warning').length;
  if (
    missingButtonTextCount > 0 ||
    warningMismatches > 0 ||
    layoutFallbackCount > 0 ||
    design.warnings.length > 0
  ) {
    score = Math.min(99, score);
  }

  return {
    estimatedScore: Math.max(10, Math.min(100, Math.round(score))),
    totalElementsDetected: raw.stats.totalElements,
    reconstructedEditable,
    hybridPartialCount,
    rasterFallbackCount,
    imagesEmbedded,
    imagesMissing,
    packagedAssets,
    svgsEmbedded,
    autoLayoutApplied,
    layoutFallbackCount,
    unsupportedCssCount,
    unsupportedCssProperties: Array.from(unsupportedProps),
    unloadedFonts: Array.from(unloadedFonts),
    missingButtonTextCount,
    textWrappingMismatches,
    mismatches,
    diagnostics,
  };
}
