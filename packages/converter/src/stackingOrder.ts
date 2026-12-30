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

function overlaps(a: RawElementNode, b: RawElementNode): boolean {
  const p = a.geometry, q = b.geometry;
  return Math.min(p.x + p.width, q.x + q.width) - Math.max(p.x, q.x) > 1 &&
    Math.min(p.y + p.height, q.y + q.height) - Math.max(p.y, q.y) > 1;
}

/**
 * Like `overlaps`, also for a wrapper without a size of its own whose fixed or
 * absolute content lies over the sibling: the usual home of a site's popup.
 */
function reaches(node: RawElementNode, sibling: RawElementNode, depth = 0): boolean {
  if (overlaps(node, sibling)) return true;
  const { width, height } = node.geometry;
  return depth < 12 && (width <= 1 || height <= 1) && (node.children ?? []).some(child => reaches(child, sibling, depth + 1));
}

// Highest positive z-index that a descendant raises into the parent's stacking
// context. Figma has no cross-branch paint order, so an unpainted wrapper whose
// item escapes above a sibling layer (Stripe's hero title over its wave canvas)
// must move above that sibling as a whole. Only items lying over the sibling
// count: raising Stripe's hero for a label further down buried the header.
function escapingLayer(node: RawElementNode, layeredItems: boolean, sibling: RawElementNode, depth = 0): number | null {
  if (depth > 12) return null;
  let max: number | null = null;
  for (const child of node.children ?? []) {
    if (child.isTextLeaf || child.isPseudo) continue;
    const z = isPositioned(child.geometry.position) || layeredItems ? parseNumericZIndex(child.geometry.zIndex) : null;
    const value = z !== null ? (overlaps(child, sibling) ? z : null)
      : child.geometry.isStackingContext ? null
      : escapingLayer(child, /^(inline-)?(grid|flex)$/.test(child.layout?.display ?? ''), sibling, depth + 1);
    if (value !== null && value > 0) max = Math.max(max ?? value, value);
  }
  return max;
}

/** How much of a sibling the items cover that beat its z-index. */
function escapingArea(node: RawElementNode, layeredItems: boolean, sibling: RawElementNode, over: number, depth = 0): number {
  if (depth > 12) return 0;
  return (node.children ?? []).reduce((sum, child) => {
    if (child.isTextLeaf || child.isPseudo) return sum;
    const z = isPositioned(child.geometry.position) || layeredItems ? parseNumericZIndex(child.geometry.zIndex) : null;
    if (z !== null) return sum + (z >= over ? sharedArea(child, sibling) : 0);
    return child.geometry.isStackingContext ? sum
      : sum + escapingArea(child, /^(inline-)?(grid|flex)$/.test(child.layout?.display ?? ''), sibling, over, depth + 1);
  }, 0);
}

function sharedArea(a: RawElementNode, b: RawElementNode): number {
  const p = a.geometry, q = b.geometry;
  return Math.max(0, Math.min(p.x + p.width, q.x + q.width) - Math.max(p.x, q.x)) *
    Math.max(0, Math.min(p.y + p.height, q.y + q.height) - Math.max(p.y, q.y));
}

/**
 * Whether all text and pictures of an in-flow wrapper sit in positioned boxes
 * (z-index auto) of its own. Those paint above an earlier positioned sibling:
 * tab links over the sliding highlight placed before their list.
 */
function holdsOnlyPositioned(node: RawElementNode): boolean {
  const seen = { content: false };
  return allPositioned(node, false, seen, false) && seen.content;
}

function allPositioned(node: RawElementNode, positioned: boolean, seen: { content: boolean }, closed: boolean): boolean {
  // What is below its neighbours inside a stacking context stays in there.
  closed ||= positioned && Boolean(node.geometry.isStackingContext);
  if (node.text?.trim() || node.media || node.backgroundAssetId) {
    if (!positioned) return false;
    seen.content = true;
  }
  if (!positioned && paintsBox(node)) return false;
  for (const child of node.children ?? []) {
    const z = parseNumericZIndex(child.geometry.zIndex);
    if (z !== null && z < 0 && !closed) return false;
    if (!allPositioned(child, positioned || isPositioned(child.geometry.position), seen, closed)) return false;
  }
  return true;
}

/**
 * The lowest positive z-index among the content of a wrapper that lies over a
 * sibling; null when anything it draws there is not raised.
 */
function raisedContent(node: RawElementNode, layeredItems: boolean, sibling: RawElementNode): number | null {
  if (paintsBox(node) || node.text?.trim() || node.media || node.backgroundAssetId) return null;
  let least = Infinity;
  for (const child of node.children ?? []) {
    if (!reaches(child, sibling)) continue;
    const z = isPositioned(child.geometry.position) || layeredItems ? parseNumericZIndex(child.geometry.zIndex) : null;
    const level = z !== null ? (z > 0 ? z : null)
      : child.geometry.isStackingContext ? null
      : raisedContent(child, /^(inline-)?(grid|flex)$/.test(child.layout?.display ?? ''), sibling);
    if (level === null) return null;
    least = Math.min(least, level);
  }
  return least;
}

/**
 * Auto Layout needs its flowing children in layout order, but its absolute
 * ones can stand anywhere: put each below the first flowing child that paints
 * over it.
 */
export function placeOverlays(children: RawElementNode[], display: string, domOrder = children): RawElementNode[] {
  const free = (node: RawElementNode) => /^(absolute|fixed)$/.test(node.geometry.position ?? '');
  if (!children.some(free)) return children;
  const painted = sortByVisualStackingOrder(domOrder, display);
  const result = children.filter(node => !free(node));
  for (const overlay of painted.filter(free)) {
    const rank = painted.indexOf(overlay);
    const above = result.findIndex(node => painted.indexOf(node) > rank && reaches(node, overlay));
    result.splice(above < 0 ? result.length : above, 0, overlay);
  }
  return result;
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
    const mayEscape = z === null && !pos && Boolean(node.children?.length) && !node.geometry.isStackingContext && !paintsBox(node);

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

    return { node, domIndex, bucket, zSort, mayEscape };
  });

  // Lift an unpainted wrapper only above the explicit layers its items beat,
  // never above z-index:auto overlays such as sticky headers.
  const layers = indexed.filter(item => item.bucket === 3);
  for (const item of indexed) {
    if (!item.mayEscape) continue;
    const layered = /^(inline-)?(grid|flex)$/.test(item.node.layout?.display ?? '');
    let above: number | null = null;
    for (const other of layers) {
      if (other === item) continue;
      const escape = escapingLayer(item.node, layered, other.node);
      // The whole page would bury an open popup for the sake of a chat button.
      if (escape !== null && other.node.geometry.position === 'fixed' &&
          escapingArea(item.node, layered, other.node, other.zSort) < sharedArea(item.node, other.node) * 0.25) continue;
      if (escape !== null && other.zSort <= escape) above = Math.max(above ?? escape, escape);
    }
    if (above === null) continue;
    item.bucket = 3;
    item.zSort = above;
  }

  // The other way round: a wrapper without a z-index whose own content is
  // raised above the picture that fills the card behind it (Apple's tiles).
  for (const item of indexed) {
    if (item.zSort || item.bucket === 0 || item.node.geometry.isStackingContext || !item.node.children?.length) continue;
    const own = /^(inline-)?(grid|flex)$/.test(item.node.layout?.display ?? '');
    const beaten = indexed.filter(other => other !== item && other.domIndex > item.domIndex && other.bucket <= 2 && reaches(item.node, other.node));
    const levels = beaten.map(other => raisedContent(item.node, own, other.node));
    const least = Math.min(...levels.map(level => level ?? Infinity));
    if (levels.length && levels.every(level => level !== null) && Number.isFinite(least)) {
      item.bucket = 3;
      item.zSort = least;
    }
  }

  const lifted = new Set(indexed.filter(item => item.bucket === 1 && item.node.children?.length &&
    !item.node.geometry.isStackingContext && holdsOnlyPositioned(item.node)));
  let raised = false;
  for (const item of lifted) {
    const under = indexed.some(other => other.bucket === 2 && other.domIndex < item.domIndex &&
      /^(relative|absolute)$/.test(other.node.geometry.position ?? ''));
    // Positioned boxes also paint above in-flow content that comes later
    // (Tailwind's light picture over the dark one in the same grid cell).
    const over = indexed.some(other => other.bucket === 1 && other.domIndex > item.domIndex &&
      !lifted.has(other) && reaches(item.node, other.node));
    if (raised || under || over) {
      item.bucket = 2;
      raised = true;
    }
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
