import type { DesignNode } from '@web2figma/shared-schema';

/**
 * Carousels, sliders and horizontal scrollers clip a row of cards to the
 * width they show. A design file should show every card, so a clipped box
 * whose row of cards runs past its edges stops clipping, as does every
 * ancestor that would still cut the row off. Copies made for looping
 * (`swiper-slide-duplicate`, `slick-cloned`, a marquee's second set) are left
 * out, so each card appears once.
 */

const MAX_ITEMS = 60;
const MIN_ITEM = 40;
const CLONE = /(^|[-_])(clone|cloned|duplicate)([-_]|$)/i;

interface Placed { node: DesignNode; left: number; right: number; top: number; bottom: number }

function signature(node: DesignNode): string {
  const parts: string[] = [];
  (function walk(n: DesignNode) {
    if (n.text?.trim()) parts.push(n.text.trim());
    if (n.imageAssetId) parts.push(`i:${n.imageAssetId}`);
    if (n.svgAssetId) parts.push(`s:${n.svgAssetId}`);
    for (const fill of n.fills) if (fill.type === 'IMAGE') parts.push(`i:${fill.imageAssetId}`);
    n.children.forEach(walk);
  })(node);
  return parts.join('|');
}

/** Children laid out side by side, in the clip box's coordinates; undefined unless they form a row. */
function row(track: DesignNode, ox: number, oy: number): Placed[] | undefined {
  const items = track.children
    .filter(c => c.width >= MIN_ITEM && c.height >= MIN_ITEM && c.layoutPositioning !== 'ABSOLUTE')
    .map(c => ({ node: c, left: ox + c.x, right: ox + c.x + c.width, top: oy + c.y, bottom: oy + c.y + c.height }))
    .sort((a, b) => a.left - b.left);
  if (items.length < 2) return undefined;
  for (let i = 1; i < items.length; i++) {
    const a = items[i - 1]!, b = items[i]!;
    const shared = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
    if (shared < 0.5 * Math.min(a.bottom - a.top, b.bottom - b.top)) return undefined;
    if (b.left < a.left + (a.right - a.left) * 0.5) return undefined;
  }
  return items;
}

/** The row inside a clip box: the box itself, or down its widest child, a few levels deep. */
function findRow(box: DesignNode) {
  let track = box, ox = 0, oy = 0;
  const path: DesignNode[] = [];
  for (let depth = 0; depth < 4; depth++) {
    const items = row(track, depth ? ox : 0, depth ? oy : 0);
    if (items) return { track, items, path };
    const widest = [...track.children].sort((a, b) => b.width - a.width)[0];
    if (!widest || widest.width < box.width * 0.6) return undefined;
    ox += widest.x; oy += widest.y;
    track = widest;
    path.push(widest);
  }
  return undefined;
}

/** The items to show, without loop copies. */
function originals(items: Placed[], width: number): Placed[] {
  let keep = items;
  const original = keep.filter(i => !(i.node.metadata?.sourceClasses ?? []).some(c => CLONE.test(c)));
  if (original.length >= 1) keep = original;
  const groups = new Map<string, Placed[]>();
  for (const item of keep) {
    const key = signature(item.node);
    if (!key) continue;
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  const drop = new Set<Placed>();
  for (const same of groups.values()) {
    if (same.length < 2) continue;
    // The copy the visitor sees first: the one at or right of the box's left edge.
    const shown = same.find(i => i.left >= -1 && i.left < width) ?? same.find(i => i.left >= -1) ?? same[same.length - 1]!;
    for (const item of same) if (item !== shown) drop.add(item);
  }
  keep = keep.filter(i => !drop.has(i));
  // Very long scrollers: keep the cards from the first one shown.
  if (keep.length > MAX_ITEMS) {
    const first = Math.max(0, keep.findIndex(i => i.right > 0));
    keep = keep.slice(first, first + MAX_ITEMS);
  }
  return keep;
}

const hidden = (i: Placed, width: number) =>
  Math.max(0, i.right - width) + Math.max(0, -i.left) >= (i.right - i.left) * 0.5;

function removeOthers(track: DesignNode, items: Placed[], keep: Placed[]) {
  if (keep.length < items.length) {
    const kept = new Set(keep.map(i => i.node));
    const removed = new Set(items.filter(i => !kept.has(i.node)).map(i => i.node));
    track.children = track.children.filter(c => !removed.has(c));
    // Auto Layout would slide the remaining cards into the gaps.
    if (track.layoutMode !== 'NONE') track.layoutMode = 'NONE';
  }
}

/**
 * Cards scrolled past on the left (a slider moved on, a marquee mid-loop)
 * would hang off the page's left edge. They follow the last card instead,
 * in order and with the row's own gap, so the row reads left to right.
 */
function wrapLeft(track: DesignNode, keep: Placed[], width: number) {
  const left = keep.filter(i => i.left < 0 && hidden(i, width));
  if (!left.length || left.length === keep.length) return;
  const gaps = keep.slice(1).map((b, n) => b.left - keep[n]!.right).filter(g => g >= 0).sort((a, b) => a - b);
  const gap = gaps[Math.floor(gaps.length / 2)] ?? 0;
  let end = Math.max(...keep.map(i => i.right));
  for (const item of left) {
    const shift = end + gap - item.left;
    item.node.x += shift;
    item.left += shift;
    item.right += shift;
    end = item.right;
  }
  if (track.layoutMode !== 'NONE') track.layoutMode = 'NONE';
}

/** Whether anything under `node` paints above `top` or below `bottom` (in the node's parent's coordinates). */
function spills(node: DesignNode, top: number, bottom: number): boolean {
  if (node.y < top - 1 || node.y + node.height > bottom + 1) return true;
  return !node.clipping && node.children.some(c => spills(c, top - node.y, bottom - node.y));
}

/** Unclips carousels in place; returns how many were revealed. */
export function revealCarousels(root: DesignNode): number {
  let revealed = 0;
  const visit = (node: DesignNode, absX: number, ancestors: Array<{ node: DesignNode; absX: number }>) => {
    if (node.clipping && node.type !== 'TEXT' && node.children.length) {
      const found = findRow(node);
      const items = found ? originals(found.items, node.width) : [];
      // Only when a card of its own is cut off: a marquee repeats what
      // already shows, and stays as the visitor sees it.
      if (found && items.some(i => hidden(i, node.width))) {
        removeOthers(found.track, found.items, items);
        wrapLeft(found.track, items, node.width);
        const left = Math.min(0, ...items.map(i => i.left));
        const right = Math.max(node.width, ...items.map(i => i.right));
        // The box also cropped its cards' height (a tall photo behind a short
        // slide). Each such card takes over that crop, or it would cover the
        // sections around the slider.
        const trackY = found.path.reduce((y, step) => y + step.y, 0);
        for (const { node: item } of items) {
          if (spills(item, -trackY, node.height - trackY)) item.clipping = true;
        }
        node.clipping = false;
        for (const step of found.path) step.clipping = false;
        for (const up of ancestors) {
          if (up.node.clipping && (absX + left < up.absX - 1 || absX + right > up.absX + up.node.width + 1)) {
            up.node.clipping = false;
          }
        }
        revealed++;
      }
    }
    const chain = [{ node, absX }, ...ancestors];
    for (const child of node.children) visit(child, absX + child.x, chain);
  };
  visit(root, 0, []);
  return revealed;
}
