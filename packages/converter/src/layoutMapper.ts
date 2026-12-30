import type {
  AutoLayoutHint,
  AxisSizingMode,
  CaptureOptions,
  CounterAxisAlign,
  LayoutMode,
  Padding,
  PrimaryAxisAlign,
  RawElementNode,
} from '@web2figma/shared-schema';

export interface MappedLayout {
  layoutMode: LayoutMode;
  primaryAxisSizingMode: AxisSizingMode;
  counterAxisSizingMode: AxisSizingMode;
  primaryAxisAlignItems?: PrimaryAxisAlign;
  counterAxisAlignItems?: CounterAxisAlign;
  layoutWrap?: 'NO_WRAP' | 'WRAP';
  padding: Padding;
  itemSpacing: number;
  counterAxisSpacing?: number;
  reverseChildren: boolean;
  autoLayoutHint: AutoLayoutHint;
  gridInfo?: {
    templateColumns: string;
    templateRows: string;
    columnGap: number;
    rowGap: number;
  };
}

function mapJustifyContent(val: string): PrimaryAxisAlign {
  switch (val.trim().toLowerCase()) {
    case 'center':
      return 'CENTER';
    case 'flex-end':
    case 'flow-end':
    case 'end':
    case 'right':
      return 'MAX';
    case 'space-between':
    case 'space-around':
    case 'space-evenly':
      return 'SPACE_BETWEEN';
    default:
      return 'MIN';
  }
}

function mapAlignItems(val: string): CounterAxisAlign {
  switch (val.trim().toLowerCase()) {
    case 'center':
      return 'CENTER';
    case 'flex-end':
    case 'flow-end':
    case 'end':
      return 'MAX';
    case 'baseline':
      return 'BASELINE';
    default:
      return 'MIN';
  }
}

function isFlowChild(child: RawElementNode): boolean {
  const pos = child.geometry.position.toLowerCase();
  return pos !== 'absolute' && pos !== 'fixed';
}

/**
 * Checks whether flow children are monotonically arranged along the primary axis
 * without destructive overlap or negative margins that Auto Layout would distort.
 */
function childrenFitAutoLayoutAxis(
  children: RawElementNode[],
  axis: 'HORIZONTAL' | 'VERTICAL',
  reversed: boolean,
  justifyContent = 'normal',
): { safe: boolean; inferredGap: number; reason?: string } {
  const flowChildren = children.filter(isFlowChild);
  if (flowChildren.length === 0) {
    return { safe: false, inferredGap: 0, reason: 'No in-flow children.' };
  }

  for (const child of flowChildren) {
    const m = child.geometry.margin;
    if (m.top < -2 || m.left < -2 || m.right < -2 || m.bottom < -2) {
      return {
        safe: false,
        inferredGap: 0,
        reason: 'Negative child margins would be distorted by Auto Layout.',
      };
    }

    // CRITICAL FIX: Figma Auto Layout ignores per-child CSS margins (like `mx-auto` centering!).
    // If a child has cross-axis margins > 2px, converting the parent to Auto Layout would slam
    // centered sections (e.g. Hero container-site) to x = 0 on the far left!
    if (axis === 'VERTICAL' && (m.left > 2 || m.right > 2)) {
      return {
        safe: false,
        inferredGap: 0,
        reason: 'Child horizontal margins (e.g. mx-auto centering) preserved via exact coordinates.',
      };
    }
    if (axis === 'HORIZONTAL' && (m.top > 2 || m.bottom > 2)) {
      return {
        safe: false,
        inferredGap: 0,
        reason: 'Child vertical margins preserved via exact coordinates.',
      };
    }
  }

  if (flowChildren.length === 1) {
    const onlyM = flowChildren[0]!.geometry.margin;
    if (
      (axis === 'VERTICAL' && (onlyM.top > 2 || onlyM.bottom > 2)) ||
      (axis === 'HORIZONTAL' && (onlyM.left > 2 || onlyM.right > 2))
    ) {
      return {
        safe: false,
        inferredGap: 0,
        reason: 'Single child primary-axis margin preserved via exact coordinates.',
      };
    }
    return { safe: true, inferredGap: 0 };
  }

  const ordered = reversed ? [...flowChildren].reverse() : flowChildren;
  const gaps: number[] = [];

  for (let i = 1; i < ordered.length; i++) {
    const prev = ordered[i - 1]!;
    const curr = ordered[i]!;
    const gap =
      axis === 'HORIZONTAL'
        ? curr.geometry.x - (prev.geometry.x + prev.geometry.width)
        : curr.geometry.y - (prev.geometry.y + prev.geometry.height);

    // Allow tiny subpixel rounding overlap (-4px), reject major visual overlap
    if (gap < -4) {
      return {
        safe: false,
        inferredGap: 0,
        reason: 'Overlapping or wrapped children detected; preserving exact coordinates.',
      };
    }
    gaps.push(Math.max(0, gap));
  }

  const justifyNorm = justifyContent.trim().toLowerCase();
  const isDistributed =
    justifyNorm === 'space-between' ||
    justifyNorm === 'space-around' ||
    justifyNorm === 'space-evenly';

  if (!isDistributed && gaps.length >= 2) {
    const minGap = Math.min(...gaps);
    const maxGap = Math.max(...gaps);
    if (maxGap - minGap > 6) {
      return {
        safe: false,
        inferredGap: 0,
        reason: 'Non-uniform child spacing/margins preserved via exact coordinates.',
      };
    }
  }

  const avgGap = gaps.reduce((a, b) => a + b, 0) / gaps.length;
  return { safe: true, inferredGap: round2(avgGap) };
}

/**
 * Universal Auto Layout Geometry Verification Gate:
 * Mathematically simulates Figma's exact Auto Layout child placement (padding, itemSpacing,
 * primaryAxisAlignItems, counterAxisAlignItems) and compares every flow child's simulated (x, y)
 * against Chrome's real `getBoundingClientRect()` position.
 * If ANY child would drift by more than `MAX_DRIFT_PX` (due to flex-grow, margin:auto, space-around,
 * mixed align-self, baseline alignment, or exotic CSS on any unknown website), Auto Layout is rejected
 * so exact pixel coordinates are always preserved!
 */
function verifyAutoLayoutMatchesChrome(
  parent: RawElementNode,
  axis: 'HORIZONTAL' | 'VERTICAL',
  reversed: boolean,
  padding: Padding,
  spacing: number,
  primaryAlign: PrimaryAxisAlign,
  counterAlign: CounterAxisAlign,
): { matches: boolean; reason?: string } {
  const MAX_DRIFT_PX = 4.5;
  const flowChildren = parent.children.filter(isFlowChild);
  if (flowChildren.length === 0) return { matches: true };

  // The synthetic label is absent from the raw children, so its position
  // relative to any in-flow pseudo icons cannot be simulated here.
  if (parent.text?.trim() && flowChildren.every(c => c.isPseudo)) {
    return { matches: false, reason: 'Preserved measured label and pseudo-element offsets.' };
  }

  const ordered = reversed ? [...flowChildren].reverse() : flowChildren;
  const parentX = parent.geometry.x;
  const parentY = parent.geometry.y;
  const innerW = Math.max(0, parent.geometry.width - padding.left - padding.right);
  const innerH = Math.max(0, parent.geometry.height - padding.top - padding.bottom);
  const n = ordered.length;

  if (axis === 'HORIZONTAL') {
    const totalW = ordered.reduce((acc, c) => acc + c.geometry.width, 0);
    const effectiveGap =
      primaryAlign === 'SPACE_BETWEEN' && n > 1
        ? Math.max(0, (innerW - totalW) / (n - 1))
        : spacing;
    const contentW = totalW + effectiveGap * Math.max(0, n - 1);
    let cursorX = padding.left;
    if (primaryAlign === 'CENTER') {
      cursorX = padding.left + (innerW - contentW) / 2;
    } else if (primaryAlign === 'MAX') {
      cursorX = padding.left + (innerW - contentW);
    }

    for (const child of ordered) {
      const simX = cursorX;
      let simY = padding.top;
      if (counterAlign === 'CENTER') {
        simY = padding.top + (innerH - child.geometry.height) / 2;
      } else if (counterAlign === 'MAX') {
        simY = padding.top + (innerH - child.geometry.height);
      }

      const realX = child.geometry.x - parentX;
      const realY = child.geometry.y - parentY;
      if (Math.abs(simX - realX) > MAX_DRIFT_PX || Math.abs(simY - realY) > MAX_DRIFT_PX) {
        return {
          matches: false,
          reason: `Auto Layout simulation drifted from browser geometry (dx=${(simX - realX).toFixed(1)}px, dy=${(simY - realY).toFixed(1)}px); preserved exact coordinates.`,
        };
      }
      cursorX += child.geometry.width + effectiveGap;
    }
    return { matches: true };
  }

  // VERTICAL axis simulation
  const totalH = ordered.reduce((acc, c) => acc + c.geometry.height, 0);
  const effectiveGap =
    primaryAlign === 'SPACE_BETWEEN' && n > 1
      ? Math.max(0, (innerH - totalH) / (n - 1))
      : spacing;
  const contentH = totalH + effectiveGap * Math.max(0, n - 1);
  let cursorY = padding.top;
  if (primaryAlign === 'CENTER') {
    cursorY = padding.top + (innerH - contentH) / 2;
  } else if (primaryAlign === 'MAX') {
    cursorY = padding.top + (innerH - contentH);
  }

  for (const child of ordered) {
    const simY = cursorY;
    let simX = padding.left;
    if (counterAlign === 'CENTER') {
      simX = padding.left + (innerW - child.geometry.width) / 2;
    } else if (counterAlign === 'MAX') {
      simX = padding.left + (innerW - child.geometry.width);
    }

    const realX = child.geometry.x - parentX;
    const realY = child.geometry.y - parentY;
    if (Math.abs(simX - realX) > MAX_DRIFT_PX || Math.abs(simY - realY) > MAX_DRIFT_PX) {
      return {
        matches: false,
        reason: `Auto Layout simulation drifted from browser geometry (dx=${(simX - realX).toFixed(1)}px, dy=${(simY - realY).toFixed(1)}px); preserved exact coordinates.`,
      };
    }
    cursorY += child.geometry.height + effectiveGap;
  }

  return { matches: true };
}

function round2(val: number): number {
  return Number.isFinite(val) ? Number(val.toFixed(2)) : 0;
}

/**
 * Converts CSS Flexbox / Grid layout into Figma Auto Layout when safe and faithful,
 * preserving subpixel padding & gap precision without distorting element dimensions.
 */
export function mapLayout(raw: RawElementNode, options: CaptureOptions): MappedLayout {
  const display = raw.layout.display.toLowerCase().trim();
  // Account for visible border widths inside box-sizing: border-box so Figma INSIDE strokes + Auto Layout padding match browser content box
  const borderBoxExtra =
    raw.geometry.boxSizing === 'border-box'
      ? {
          top: raw.visual.borderTop.style !== 'none' ? raw.visual.borderTop.width : 0,
          right: raw.visual.borderRight.style !== 'none' ? raw.visual.borderRight.width : 0,
          bottom: raw.visual.borderBottom.style !== 'none' ? raw.visual.borderBottom.width : 0,
          left: raw.visual.borderLeft.style !== 'none' ? raw.visual.borderLeft.width : 0,
        }
      : { top: 0, right: 0, bottom: 0, left: 0 };

  const padding: Padding = options.preserveDimensionsAndSpacing
    ? {
        top: Math.max(0, round2((raw.geometry.padding.top || 0) + borderBoxExtra.top)),
        right: Math.max(0, round2((raw.geometry.padding.right || 0) + borderBoxExtra.right)),
        bottom: Math.max(0, round2((raw.geometry.padding.bottom || 0) + borderBoxExtra.bottom)),
        left: Math.max(0, round2((raw.geometry.padding.left || 0) + borderBoxExtra.left)),
      }
    : { top: 0, right: 0, bottom: 0, left: 0 };

  const baseNone: MappedLayout = {
    layoutMode: 'NONE',
    primaryAxisSizingMode: 'FIXED',
    counterAxisSizingMode: 'FIXED',
    padding,
    itemSpacing: 0,
    reverseChildren: false,
    autoLayoutHint: {
      detected: false,
      applied: false,
      sourceDisplay: display,
    },
  };

  if (!options.detectFlexboxAndGrid) {
    return baseNone;
  }

  // Never apply Auto Layout to zero-dimension wrapper containers (e.g. <header> wrapping a position:fixed navbar)
  if (raw.geometry.width < 2 || raw.geometry.height < 2) {
    return baseNone;
  }

  // Auto Layout spaces turned layers by the box around them, not their own.
  if (raw.children.some(child => child.geometry.rotation && Math.abs(child.geometry.rotation % 180) > 0.5)) return baseNone;

  // Handle CSS Flexbox
  if (display === 'flex' || display === 'inline-flex') {
    // Nothing to distribute if the container only has absolute children.
    if (!raw.children.some(isFlowChild)) return baseNone;
    const dir = raw.layout.flexDirection.toLowerCase().trim();
    const isColumn = dir === 'column' || dir === 'column-reverse';
    const reversed = dir === 'row-reverse' || dir === 'column-reverse';
    const axis: LayoutMode = isColumn ? 'VERTICAL' : 'HORIZONTAL';
    // A lone button cannot wrap. Verify its position even on flex-wrap: wrap
    // containers, where an auto margin can push it to the far edge.
    // Wrap only when the browser actually broke the items into several lines.
    // A one-line row with wrap enabled must not wrap in Figma, where a
    // slightly wider fallback font would push the last item to a new line
    // (Docker's "30M+" counters and download buttons).
    const flowChildren = raw.children.filter(isFlowChild);
    const isWrapped = raw.layout.flexWrap.toLowerCase().trim() === 'wrap' &&
      flowChildren.length > 1 && flowChildren.some((a) => flowChildren.some((b) => isColumn
        ? a.geometry.x >= b.geometry.x + b.geometry.width - 0.5
        : a.geometry.y >= b.geometry.y + b.geometry.height - 0.5));

    if (!options.generateAutoLayoutHints) {
      return {
        ...baseNone,
        autoLayoutHint: {
          detected: true,
          applied: false,
          reason: 'Auto Layout generation disabled in capture options.',
          sourceDisplay: display,
        },
      };
    }

    const fitCheck = childrenFitAutoLayoutAxis(
      raw.children,
      axis,
      reversed,
      raw.layout.justifyContent,
    );
    const explicitGap = isColumn ? raw.layout.rowGap : raw.layout.columnGap;
    const counterGap = isColumn ? raw.layout.columnGap : raw.layout.rowGap;

    if (!fitCheck.safe) {
      return {
        ...baseNone,
        autoLayoutHint: { detected: true, applied: false, reason: fitCheck.reason, sourceDisplay: display },
      };
    }

    const spacing =
      explicitGap > 0 ? round2(explicitGap) : Math.max(0, round2(fitCheck.inferredGap));
    const primaryAlign = mapJustifyContent(raw.layout.justifyContent);
    const counterAlign = mapAlignItems(raw.layout.alignItems);

    // CSS wrap also applies to rows that currently fit. Keep wrap only
    // when the measured children can be reproduced at the captured width.
    const geoCheck = verifyAutoLayoutMatchesChrome(
      raw, axis, reversed, padding, spacing, primaryAlign, counterAlign,
    );
    if (!geoCheck.matches) {
      return {
        ...baseNone,
        autoLayoutHint: { detected: true, applied: false, reason: geoCheck.reason, sourceDisplay: display },
      };
    }

    return {
      layoutMode: axis,
      primaryAxisSizingMode: 'FIXED',
      counterAxisSizingMode: 'FIXED',
      primaryAxisAlignItems: primaryAlign,
      counterAxisAlignItems: counterAlign,
      layoutWrap: isWrapped ? 'WRAP' : 'NO_WRAP',
      padding,
      itemSpacing: spacing,
      ...(isWrapped && counterGap > 0 ? { counterAxisSpacing: round2(counterGap) } : {}),
      reverseChildren: reversed,
      autoLayoutHint: {
        detected: true,
        applied: true,
        sourceDisplay: display,
      },
    };
  }

  // Handle CSS Grid
  if (display === 'grid' || display === 'inline-grid') {
    const gridInfo = {
      templateColumns: raw.layout.gridTemplateColumns,
      templateRows: raw.layout.gridTemplateRows,
      columnGap: Math.max(0, Math.round(raw.layout.columnGap || 0)),
      rowGap: Math.max(0, Math.round(raw.layout.rowGap || 0)),
    };

    // Detect clean single-column or single-row grids where Auto Layout is lossless
    const colTracks = raw.layout.gridTemplateColumns
      .trim()
      .split(/\s+/)
      .filter((t) => t && t !== 'none');

    if (options.generateAutoLayoutHints && colTracks.length === 1) {
      const fitCheck = childrenFitAutoLayoutAxis(raw.children, 'VERTICAL', false);
      const spacing = gridInfo.rowGap || fitCheck.inferredGap;
      if (fitCheck.safe && verifyAutoLayoutMatchesChrome(
        raw, 'VERTICAL', false, padding, spacing, 'MIN', 'MIN',
      ).matches) {
        return {
          layoutMode: 'VERTICAL',
          primaryAxisSizingMode: 'FIXED',
          counterAxisSizingMode: 'FIXED',
          primaryAxisAlignItems: 'MIN',
          counterAxisAlignItems: 'MIN',
          layoutWrap: 'NO_WRAP',
          padding,
          itemSpacing: spacing,
          reverseChildren: false,
          autoLayoutHint: {
            detected: true,
            applied: true,
            reason: 'Single-column CSS Grid mapped to vertical Auto Layout.',
            sourceDisplay: display,
          },
          gridInfo,
        };
      }
    }

    // Multi-column CSS Grid: preserve exact child coordinates inside Frame so 2D grid tracks never collapse
    return {
      ...baseNone,
      autoLayoutHint: {
        detected: true,
        applied: false,
        reason: 'CSS Grid preserved with exact child coordinates inside Frame.',
        sourceDisplay: display,
      },
      gridInfo,
    };
  }

  return baseNone;
}
