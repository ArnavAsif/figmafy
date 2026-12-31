import type { DesignNode } from '@web2figma/shared-schema';

const PRESERVED_LANDMARKS = new Set([
  'body',
  'header',
  'nav',
  'main',
  'section',
  'article',
  'aside',
  'footer',
  'form',
  'button',
  'a',
  'input',
  'textarea',
  'select',
]);

function isRedundantWrapper(node: DesignNode, parentHasAutoLayout: boolean): boolean {
  if (node.type !== 'FRAME') return false;
  if (node.children.length !== 1) return false;
  if (node.fills.length > 0) return false;
  if (node.strokes.length > 0) return false;
  if (node.effects.length > 0) return false;
  if (node.clipping) return false;
  if (node.opacity < 0.999 || node.rotation || node.mirrored) return false;
  if (node.blendMode && node.blendMode !== 'PASS_THROUGH' && node.blendMode !== 'NORMAL') return false;
  if (node.layoutMode !== 'NONE') return false;

  const hasPadding =
    node.padding.top > 0 ||
    node.padding.right > 0 ||
    node.padding.bottom > 0 ||
    node.padding.left > 0;
  if (hasPadding) return false;

  // CRITICAL FIX: Inside an Auto Layout parent, a wrapper whose box size differs from its child
  // (e.g. a `flex-grow: 1` 573px logo container around a 92px logo, or a 150x50 marquee slot around
  // a 100x50 logo) defines the flex slot geometry! Collapsing it would smash adjacent siblings together!
  if (parentHasAutoLayout) {
    const onlyChild = node.children[0]!;
    const sizeDiffers =
      Math.abs(node.width - onlyChild.width) > 2 || Math.abs(node.height - onlyChild.height) > 2;
    const childOffset = Math.abs(onlyChild.x) > 1 || Math.abs(onlyChild.y) > 1;
    if (sizeDiffers || childOffset) return false;
  }

  const tag = node.metadata?.sourceTag?.toLowerCase();
  if (tag && PRESERVED_LANDMARKS.has(tag)) return false;

  // Don't collapse if node carries an explicit meaningful ID or link/button role
  if (node.metadata?.isButton || node.metadata?.isLink) return false;

  return true;
}

/**
 * Collapses redundant unstyled single-child wrapper frames while preserving exact coordinates
 * and never collapsing flex-slot wrappers inside Auto Layout parents.
 */
export function optimizeDesignTree(
  node: DesignNode,
  isRoot = true,
  parentHasAutoLayout = false,
): DesignNode {
  const selfAutoLayout = node.layoutMode !== 'NONE';
  const optimizedChildren = node.children.map((child) =>
    optimizeDesignTree(child, false, selfAutoLayout),
  );

  let current: DesignNode = {
    ...node,
    children: optimizedChildren,
  };

  if (!isRoot && isRedundantWrapper(current, parentHasAutoLayout)) {
    const onlyChild = current.children[0]!;
    current = {
      ...onlyChild,
      x: Number((current.x + onlyChild.x).toFixed(2)),
      y: Number((current.y + onlyChild.y).toFixed(2)),
      // Keep absolute positioning flag if the collapsed wrapper was absolute inside an auto-layout parent
      layoutPositioning:
        current.layoutPositioning === 'ABSOLUTE' ? 'ABSOLUTE' : onlyChild.layoutPositioning,
    };
  }

  return current;
}
