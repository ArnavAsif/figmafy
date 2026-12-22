import {
  sanitizeText,
  type CaptureOptions,
  type Paint,
  type RawElementNode,
  type TextStyleRange,
} from '@web2figma/shared-schema';
import { isVisibleColor, parseCssBackgroundLayers, parseCssColor } from './colorParser.js';
import { mapTypography } from './typographyMapper.js';

const RICH_TEXT_CONTAINER_TAGS = new Set([
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'li',
  'blockquote',
  'figcaption',
  'label',
  'dd',
  'dt',
]);

// Block wrappers that hold a sentence of mixed inline text (Terminix:
// <div>The <strong>…</strong> means…</div>). Only merged when there really
// are several pieces; a lone child keeps its own conversion (scaled spans).
const MIXED_TEXT_WRAPPER_TAGS = new Set(['div', 'td', 'th', 'summary', 'caption']);

const INLINE_TEXT_TAGS = new Set([
  '#text',
  'span',
  'strong',
  'b',
  'em',
  'i',
  'u',
  's',
  'del',
  'ins',
  'a',
  'code',
  'small',
  'mark',
  'sub',
  'sup',
  'abbr',
  'cite',
  'time',
  'q',
  'br',
]);

function isTextClippedGradientNode(node: RawElementNode): boolean {
  const bgClipNorm = (node.visual.backgroundClip ?? '').trim().toLowerCase();
  const textFillNorm = (node.typography.webkitTextFillColor ?? '').trim().toLowerCase();
  const hasGradient = (node.visual.backgroundImage || '').toLowerCase().includes('gradient');
  return (
    hasGradient &&
    (bgClipNorm.includes('text') ||
      textFillNorm === 'transparent' ||
      textFillNorm === 'rgba(0, 0, 0, 0)')
  );
}

function extractTextClippedGradientPaints(node: RawElementNode): Paint[] {
  if (!isTextClippedGradientNode(node)) return [];
  const paints: Paint[] = [];
  for (const layer of parseCssBackgroundLayers(node.visual.backgroundImage)) {
    if (layer.kind === 'gradient') {
      paints.push(layer.paint);
    }
  }
  return paints;
}

/** Visible box styling: a background, border or shadow that the TEXT node cannot draw. */
function hasVisibleChrome(node: RawElementNode): boolean {
  // Elements using `background-clip: text` apply their gradient directly to the TEXT glyphs
  // (via Figma `setRangeFills`), NOT as a container box — allow them to merge cleanly into one TextNode!
  const isTextClip =
    (node.visual.backgroundClip ?? '').trim().toLowerCase().includes('text') ||
    isTextClippedGradientNode(node);
  if (!isTextClip) {
    if (isVisibleColor(parseCssColor(node.visual.backgroundColor))) return true;
    if (node.visual.backgroundImage && node.visual.backgroundImage !== 'none') return true;
  }
  if (node.visual.boxShadow && node.visual.boxShadow !== 'none') return true;
  const borders = [
    node.visual.borderTop,
    node.visual.borderRight,
    node.visual.borderBottom,
    node.visual.borderLeft,
  ];
  for (const b of borders) {
    if (b.width > 0 && b.style !== 'none' && b.style !== 'hidden') return true;
  }
  return false;
}

function hasBoxChrome(node: RawElementNode): boolean {
  if (hasVisibleChrome(node)) return true;
  const pad = node.geometry.padding;
  if (pad.left > 4 || pad.right > 4 || pad.top > 2 || pad.bottom > 2) return true;
  return false;
}

function hasText(node: RawElementNode): boolean {
  return !!node.text?.trim() || node.children.some(hasText);
}

/**
 * A small inline object with no text (an SVG quote mark or icon after the last
 * word, Mews). It keeps its own layer at its captured place beside the text.
 */
function isInlineAtom(node: RawElementNode): boolean {
  const tag = node.tag.toLowerCase();
  if (hasText(node)) return false;
  const disp = node.layout.display.toLowerCase();
  if (tag === 'svg' || tag === 'img' || node.media) return disp.startsWith('inline') || disp === 'block';
  return disp.startsWith('inline') && (!!node.backgroundAssetId || node.children.some(isInlineAtom));
}

function isPureInlineSubtree(node: RawElementNode, atoms?: RawElementNode[]): boolean {
  const tag = node.tag.toLowerCase();
  if (atoms && isInlineAtom(node)) {
    atoms.push(node);
    return atoms.length <= 3;
  }
  if (!INLINE_TEXT_TAGS.has(tag)) return false;
  if (node.media || node.backgroundAssetId) return false;
  if (tag !== '#text' && tag !== 'br') {
    const disp = node.layout.display.toLowerCase();
    // A footnote link is often an inline-block tap target with padding but no
    // visible box (Terminix "…trust.²"). It reads as part of the sentence.
    const plainInlineBlock = disp === 'inline-block' && !hasVisibleChrome(node);
    if (disp !== 'inline' && disp !== 'contents' && !plainInlineBlock) return false;
    if (!plainInlineBlock && hasBoxChrome(node)) return false;
  }
  for (const child of node.children) {
    if (!isPureInlineSubtree(child, atoms)) return false;
  }
  return true;
}

export interface ConsolidatedRichText {
  text: string;
  runs: TextStyleRange[];
  /** Text-less inline objects (icons) to keep as their own layers beside the text. */
  atoms: RawElementNode[];
}

/**
 * Checks whether a block text container (e.g. `<p>Hello <strong>world</strong> and <a href="#">more</a></p>`)
 * can be consolidated into ONE editable Figma TextNode with styled character ranges (`textRuns`).
 */
export function tryConsolidateRichText(
  raw: RawElementNode,
  options: CaptureOptions,
): ConsolidatedRichText | null {
  if (options.preserveEditableText === false) return null;
  const tag = raw.tag.toLowerCase();
  if (!RICH_TEXT_CONTAINER_TAGS.has(tag) &&
      !(MIXED_TEXT_WRAPPER_TAGS.has(tag) && raw.children.length >= 2)) return null;
  // Never merge flex/grid containers whose children are positioned by gaps or grid tracks
  const parentDisp = raw.layout.display.toLowerCase();
  if (parentDisp.includes('flex') || parentDisp.includes('grid')) return null;
  if (raw.children.length === 0) return null;

  // Ensure container itself doesn't have box chrome (if it does, keep as FRAME containing rich TEXT)
  const atoms: RawElementNode[] = [];
  for (const child of raw.children) {
    if (!isPureInlineSubtree(child, atoms)) return null;
  }
  // A container that is a lone icon is not a paragraph.
  if (atoms.length && !raw.children.some(hasText)) return null;
  const atomSet = new Set(atoms);

  let fullText = '';
  const runs: TextStyleRange[] = [];
  let pendingSpace = false;

    const collect = (
      node: RawElementNode,
      inheritedHref?: string,
      inheritedFills?: Paint[],
    ): void => {
      const childTag = node.tag.toLowerCase();
      const activeHref = node.href ?? inheritedHref;
      const ownGradientFills = options.extractColors ? extractTextClippedGradientPaints(node) : [];
      const activeFills = ownGradientFills.length > 0 ? ownGradientFills : inheritedFills;

      if (atomSet.has(node)) return;
      if (childTag === 'br') {
        fullText += '\n';
        pendingSpace = false;
        return;
      }

      pendingSpace ||= node.spaceBefore === true;
      if (node.children.length === 0 && node.text) {
        const piece = sanitizeText(node.text);
        if (!piece) return;

        // Letter-by-letter reveals split a word across adjacent spans. Use
        // the DOM separator, retaining the heuristic for older raw captures.
        if (
          fullText.length > 0 &&
          !/[\s(\n]$/.test(fullText) &&
          (pendingSpace || (node.spaceBefore === undefined && !/^[\s.,!?;:)\]]/.test(piece)))
        ) {
          fullText += ' ';
        }
        pendingSpace = false;

        const start = fullText.length;
        fullText += piece;
        const end = fullText.length;

        runs.push({
          start,
          end,
          typography: mapTypography(node.typography),
          ...(activeFills && activeFills.length > 0 ? { fills: activeFills } : {}),
          ...(activeHref ? { href: activeHref } : {}),
        });
        return;
      }

      for (const c of node.children) {
        collect(c, activeHref, activeFills);
      }
    };

    for (const child of raw.children) {
      collect(child, raw.href, undefined);
    }

  if (!fullText.trim() || runs.length === 0) return null;
  return { text: fullText, runs, atoms };
}
