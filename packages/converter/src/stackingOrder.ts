import type { RawElementNode } from '@web2figma/shared-schema';

function parseNumericZIndex(zIndex: string | undefined): number | null {
  if (!zIndex || zIndex === 'auto') return null;
  const num = parseInt(zIndex, 10);
  return Number.isFinite(num) ? num : null;
}

function isPositioned(position: string | undefined): boolean {
  const p = (position ?? 'static').toLowerCase();
  return p === 'relative' || p === 'absolute' || p === 'fixed' || p === 'sticky';
}

// A transparent grid/flex wrapper doesn't isolate its items. If all of them
// paint above a sibling background, move their Figma frame above it as a unit.
function itemLayer(node: RawElementNode): number | null {
  if (node.geometry.isStackingContext || !node.children?.length ||
      !/^(inline-)?(grid|flex)$/.test(node.layout.display) ||
      node.visual.backgroundImage !== 'none' ||
      !['transparent', 'rgba(0, 0, 0, 0)'].includes(node.visual.backgroundColor)) return null;
  let min = Infinity;
  for (const child of node.children) {
    const z = parseNumericZIndex(child.geometry.zIndex);
    if (z === null || z <= 0) return null;
    min = Math.min(min, z);
  }
  return min;
}

// Borders are thin guide lines (Stripe's hero grid). Lifting them costs far
// less than burying a heading, so only area paints keep a wrapper in flow.
function paintsBox(node: RawElementNode): boolean {
  const v = node.visual;
  if (!v) return false;
  return v.backgroundImage !== 'none' ||
    !['transparent', 'rgba(0, 0, 0, 0)'].includes(v.backgroundColor) ||
    (Boolean(v.boxShadow) && v.boxShadow !== 'none');
}

// Highest positive z-index that a descendant raises into the parent's stacking
// context. Figma has no cross-branch paint order, so an unpainted wrapper whose
// item escapes above a sibling layer (Stripe's hero title over its wave canvas)
// must move above that sibling as a whole.
function escapingLayer(node: RawElementNode, layeredItems: boolean, depth = 0): number | null {
  if (depth > 12) return null;
  let max: number | null = null;
  for (const child of node.children ?? []) {
    if (child.isTextLeaf || child.isPseudo) continue;
    const z = isPositioned(child.geometry.position) || layeredItems ? parseNumericZIndex(child.geometry.zIndex) : null;
    const value = z !== null ? z
      : child.geometry.isStackingContext ? null
      : escapingLayer(child, /^(inline-)?(grid|flex)$/.test(child.layout?.display ?? ''), depth + 1);
    if (value !== null && value > 0) max = Math.max(max ?? value, value);
  }
  return max;
}

/**
 * Sorts sibling DOM elements into accurate CSS visual paint / stacking order:
 *   Layer 0: Positioned elements with negative z-index (ascending)
 *   Layer 1: Normal in-flow non-positioned elements (DOM order)
 *   Layer 2: Positioned elements with z-index: auto or 0 (DOM order)
 *   Layer 3: Positioned elements with positive z-index (ascending, DOM order for ties)
 *
 * Used for non-Auto-Layout containers so overlapping cards, dropdowns, badges, and sticky navbars
 * layer identically in Figma's canvas.
 */
export function sortByVisualStackingOrder(children: RawElementNode[], display = 'block'): RawElementNode[] {
  if (children.length <= 1) return children;

  const layeredItems = /^(inline-)?(grid|flex)$/.test(display);
  const indexed = children.map((node, domIndex) => {
    const pos = isPositioned(node.geometry.position);
    const z = (pos || layeredItems ? parseNumericZIndex(node.geometry.zIndex) : null) ?? itemLayer(node);
    const escape = z === null && !pos && node.children?.length && !node.geometry.isStackingContext && !paintsBox(node)
      ? escapingLayer(node, /^(inline-)?(grid|flex)$/.test(node.layout?.display ?? '')) : null;

    let bucket = 1;
    let zSort = 0;

    if (pos || node.geometry.isStackingContext || z !== null) {
      if (z !== null && z < 0) {
        bucket = 0;
        zSort = z;
      } else if (z !== null && z > 0) {
        bucket = 3;
        zSort = z;
      } else {
        bucket = 2;
        zSort = 0;
      }
    }

    // display:contents makes no box: its children take part in this
    // stacking context directly (Terminix's promo card, absolute, inside a
    // contents wrapper after the hero image). Paint it with its top child.
    if (node.layout?.display === 'contents' && bucket === 1) {
      for (const child of sortByVisualStackingOrder(node.children ?? [], display)) {
        const childPos = isPositioned(child.geometry.position);
        const childZ = childPos || layeredItems ? parseNumericZIndex(child.geometry.zIndex) : null;
        if (!childPos && !child.geometry.isStackingContext && childZ === null) continue;
        const childBucket = childZ !== null && childZ < 0 ? 0 : childZ !== null && childZ > 0 ? 3 : 2;
        if (childBucket > bucket || (childBucket === bucket && (childZ ?? 0) > zSort)) {
          bucket = childBucket;
          zSort = childZ ?? 0;
        }
      }
    }

    return { node, domIndex, bucket, zSort, escape };
  });

  // Lift an unpainted wrapper only above the explicit layers its items beat,
  // never above z-index:auto overlays such as sticky headers.
  for (const item of indexed) {
    if (item.escape === null) continue;
    const beaten = indexed.filter((other) => other !== item && other.bucket === 3 && other.zSort <= item.escape!);
    if (!beaten.length) continue;
    item.bucket = 3;
    item.zSort = item.escape;
  }

  // Fast path: skip sort if all children are in normal flow
  const needsSort = indexed.some((item) => item.bucket !== 1);
  if (!needsSort) return children;

  indexed.sort((a, b) => {
    if (a.bucket !== b.bucket) return a.bucket - b.bucket;
    if (a.zSort !== b.zSort) return a.zSort - b.zSort;
    return a.domIndex - b.domIndex;
  });

  return indexed.map((item) => item.node);
}
