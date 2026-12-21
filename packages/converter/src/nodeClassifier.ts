import {
  sanitizeLayerName,
  type DesignNode,
  type DesignNodeType,
  type RawElementNode,
} from '@web2figma/shared-schema';
import type { MappedStyles } from './styleMapper.js';

const LANDMARK_NAMES: Record<string, string> = {
  header: 'Header',
  nav: 'Navigation',
  main: 'Main Content',
  section: 'Section',
  article: 'Article',
  aside: 'Sidebar',
  footer: 'Footer',
  form: 'Form',
  ul: 'List',
  ol: 'Ordered List',
  li: 'List Item',
  table: 'Table',
  thead: 'Table Header',
  tbody: 'Table Body',
  tr: 'Table Row',
  th: 'Table Header Cell',
  td: 'Table Cell',
  button: 'Button',
  a: 'Link',
  input: 'Input',
  textarea: 'Textarea',
  select: 'Select',
  img: 'Image',
  svg: 'Vector',
  hr: 'Divider',
  figure: 'Figure',
  figcaption: 'Caption',
  blockquote: 'Quote',
  pre: 'Code Block',
  code: 'Code',
};

const TEXT_TAGS = new Set([
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'p',
  'span',
  'label',
  'small',
  'strong',
  'em',
  'b',
  'i',
  'u',
  's',
  'mark',
  'time',
  'figcaption',
  'blockquote',
  'dt',
  'dd',
  'code',
]);

export function hasVisualContainerBox(styles: MappedStyles): boolean {
  return (
    styles.fills.length > 0 ||
    styles.strokes.length > 0 ||
    styles.effects.length > 0 ||
    styles.clipping
  );
}

/**
 * Classifies a captured DOM element into the best Figma DesignNodeType.
 */
export function classifyNodeType(raw: RawElementNode, styles: MappedStyles): DesignNodeType {
  const tag = raw.tag.toLowerCase();

  if (raw.isTextLeaf) {
    return 'TEXT';
  }

  if (tag === 'hr') {
    return 'LINE';
  }

  // An SVG kept as a picture (masks, filters) is an image, not markup.
  if ((tag === 'svg' && raw.media?.kind !== 'canvas') || raw.media?.kind === 'svg') {
    return 'VECTOR';
  }

  if (
    tag === 'img' ||
    raw.media?.kind === 'img' ||
    raw.media?.kind === 'canvas' ||
    raw.media?.kind === 'video-poster'
  ) {
    return 'IMAGE';
  }

  // Interactive buttons and padded navigation links remain FRAMEs so they hold background,
  // border, AND exact clickable padding (`padding: 16px 28px`) around their centered TEXT child!
  if (tag === 'button' || raw.role === 'button') {
    return 'FRAME';
  }

  if (tag === 'a') {
    const p = raw.geometry.padding;
    if (p.top > 2 || p.right > 2 || p.bottom > 2 || p.left > 2) {
      return 'FRAME';
    }
  }

  if (tag === 'input' || tag === 'textarea' || tag === 'select') {
    return 'FRAME';
  }

  // Pure leaf text element without container background/border/shadow
  if (
    raw.children.length === 0 &&
    raw.text &&
    raw.text.trim().length > 0 &&
    !hasVisualContainerBox(styles)
  ) {
    return 'TEXT';
  }

  if (
    TEXT_TAGS.has(tag) &&
    raw.children.length === 0 &&
    raw.text &&
    raw.text.trim().length > 0 &&
    !hasVisualContainerBox(styles)
  ) {
    return 'TEXT';
  }

  // Empty decorative circular/rectangular element (including ::before / ::after icons on <a>/<button>) -> ELLIPSE or RECTANGLE
  if (
    raw.children.length === 0 &&
    (!raw.text || raw.text.trim().length === 0) &&
    hasVisualContainerBox(styles) &&
    (Boolean(raw.isPseudo) || !(tag in LANDMARK_NAMES))
  ) {
    const w = raw.geometry.width;
    const h = raw.geometry.height;
    const r = styles.cornerRadius;
    const minHalf = Math.min(w, h) / 2;
    const isCircleOrPillEllipse =
      w >= 2 &&
      h >= 2 &&
      Math.abs(w - h) <= 1.5 &&
      r.topLeft >= minHalf - 0.5 &&
      r.topRight >= minHalf - 0.5 &&
      r.bottomRight >= minHalf - 0.5 &&
      r.bottomLeft >= minHalf - 0.5;
    return isCircleOrPillEllipse ? 'ELLIPSE' : 'RECTANGLE';
  }

  return 'FRAME';
}

function humanizeToken(rawToken: string): string {
  return rawToken
    .replace(/[-_]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * Picks a meaningful class name (skipping utility/hash classes like Tailwind or CSS Modules noise).
 */
function pickSemanticClass(classNames: string[]): string | undefined {
  for (const cls of classNames) {
    if (!cls || cls.length < 3 || cls.length > 36) continue;
    // Skip Tailwind/utility patterns with colons, brackets, slashes, or leading digits
    if (/[:[\]/!0-9]/.test(cls)) continue;
    // Skip very short utility prefixes like p-4, mx-auto, flex, grid, w-full, text-sm
    if (
      /^(flex|grid|block|inline|hidden|relative|absolute|fixed|sticky|container|wrapper|inner|outer|row|col|p|px|py|pt|pb|pl|pr|m|mx|my|mt|mb|ml|mr|w|h|min|max|text|bg|border|rounded|shadow|gap|space|items|justify|self|overflow|z|opacity|transition|duration|hover|focus)$/i.test(
        cls,
      )
    ) {
      continue;
    }
    return humanizeToken(cls);
  }
  return undefined;
}

/**
 * Generates clean, human-readable Figma layer names.
 */
export function buildLayerName(raw: RawElementNode, nodeType: DesignNodeType): string {
  const tag = raw.tag.toLowerCase();

  if (raw.isPseudo) {
    return sanitizeLayerName(`${tag}::${raw.isPseudo}`);
  }

  if (nodeType === 'TEXT') {
    const snippet = (raw.text ?? '').trim().slice(0, 36);
    if (/^h[1-6]$/.test(tag)) {
      return sanitizeLayerName(`${tag.toUpperCase()} · ${snippet || 'Heading'}`);
    }
    return sanitizeLayerName(snippet || 'Text');
  }

  if (nodeType === 'IMAGE') {
    if (raw.media?.alt && raw.media.alt.trim()) {
      return sanitizeLayerName(`Image · ${raw.media.alt.trim().slice(0, 36)}`);
    }
    return sanitizeLayerName(raw.elementId ? `Image · ${humanizeToken(raw.elementId)}` : 'Image');
  }

  if (nodeType === 'VECTOR') {
    if (raw.ariaLabel) return sanitizeLayerName(`Icon · ${raw.ariaLabel}`);
    const semanticCls = pickSemanticClass(raw.classNames);
    if (semanticCls) return sanitizeLayerName(`Vector · ${semanticCls}`);
    return 'Vector';
  }

  if (tag === 'button' || raw.role === 'button') {
    const label = raw.ariaLabel || raw.text?.trim();
    return sanitizeLayerName(label ? `Button · ${label.slice(0, 32)}` : 'Button');
  }

  if (tag === 'a') {
    const label = raw.ariaLabel || raw.text?.trim();
    return sanitizeLayerName(label ? `Link · ${label.slice(0, 32)}` : 'Link');
  }

  if (raw.ariaLabel) {
    return sanitizeLayerName(raw.ariaLabel);
  }

  if (raw.elementId && !/^[0-9a-f-]{8,}$/i.test(raw.elementId)) {
    return sanitizeLayerName(humanizeToken(raw.elementId));
  }

  const semanticCls = pickSemanticClass(raw.classNames);
  if (semanticCls) {
    const landmark = LANDMARK_NAMES[tag];
    if (landmark && !semanticCls.toLowerCase().includes(landmark.toLowerCase())) {
      return sanitizeLayerName(`${landmark} · ${semanticCls}`);
    }
    return sanitizeLayerName(semanticCls);
  }

  return sanitizeLayerName(
    LANDMARK_NAMES[tag] ??
      (nodeType === 'ELLIPSE' ? 'Circle' : nodeType === 'RECTANGLE' ? 'Shape' : 'Frame'),
  );
}

/**
 * Numbers repeated sibling component/card names cleanly (e.g., "Product Card 01", "Product Card 02")
 * so complex grids and lists stay easy to navigate in Figma's layers panel.
 */
export function assignRepeatedSiblingNames(node: DesignNode): void {
  if (node.children.length > 1) {
    const counts = new Map<string, number>();
    for (const child of node.children) {
      if (child.type === 'FRAME' || child.type === 'GROUP' || child.type === 'IMAGE') {
        counts.set(child.name, (counts.get(child.name) ?? 0) + 1);
      }
    }

    const seen = new Map<string, number>();
    for (const child of node.children) {
      const total = counts.get(child.name) ?? 0;
      if (
        total >= 2 &&
        (child.type === 'FRAME' || child.type === 'GROUP' || child.type === 'IMAGE')
      ) {
        const idx = (seen.get(child.name) ?? 0) + 1;
        seen.set(child.name, idx);
        child.name = `${child.name} ${String(idx).padStart(2, '0')}`;
      }
    }
  }

  for (const child of node.children) {
    assignRepeatedSiblingNames(child);
  }
}
