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

    return { node, domIndex, bucket, zSort };
  });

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
