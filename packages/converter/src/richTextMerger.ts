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

function spacedApart(node: RawElementNode): boolean {
  const { left = 0, right = 0 } = node.geometry.margin ?? {};
  const pad = node.layout.display.toLowerCase() === 'inline-block' ? node.geometry.padding : { left: 0, right: 0 };
  return node.tag !== '#text' && hasText(node) && Math.max(left + pad.left, right + pad.right) > Math.max(5, node.typography.fontSize * 0.4);
}

/**
 * A lone label set off by its own box: a menu link with padding inside its list
 * item. As the item's text it would start at the item's edge, above the links
 * beside it that also hold an arrow and so stay frames.
 */
function isInsetLabel(node: RawElementNode): boolean {
  const inner = node.children.filter(hasText);
  if (inner.length !== 1) return false;
  const { layout, geometry } = inner[0]!;
  return (layout.display.toLowerCase() === 'inline-block' && [geometry.padding, geometry.margin].some(box =>
    box && [box.top, box.right, box.bottom, box.left].some(side => Math.abs(side) > 2))) || isInsetLabel(inner[0]!);
}

function onOneLine(node: RawElementNode): boolean {
  return node.children.length ? node.children.every(onOneLine)
    : !node.text?.trim() || node.typography.measuredLines?.length === 1;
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
  // Turned or mirrored words need a layer of their own.
  if (node.geometry.rotation || node.geometry.mirrored) return false;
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
  /** For each run with a gradient, the box the page paints that gradient on. */
  gradientBoxes: Array<RawElementNode['geometry'] | undefined>;
  /** Text-less inline objects (icons) to keep as their own layers beside the text. */
  atoms: RawElementNode[];
  /** The browser's lines, when every piece was measured. */
  lines?: RichLine[];
}

export interface RichLine { start: number; left: number; right: number; top: number; bottom: number }

/** Joins the measured lines of the pieces, in reading order, into the paragraph's lines. */
function joinLines(lines: RichLine[]): RichLine[] {
  const out: RichLine[] = [];
  for (const line of lines) {
    const last = out[out.length - 1];
    const shared = last ? Math.min(last.bottom, line.bottom) - Math.max(last.top, line.top) : 0;
    // The next piece continues the line when it is level with it and beside it.
    if (last && shared > 0.5 * Math.min(last.bottom - last.top, line.bottom - line.top) &&
        (line.left >= last.right - 2 || line.right <= last.left + 2)) {
      last.left = Math.min(last.left, line.left);
      last.right = Math.max(last.right, line.right);
    } else out.push({ ...line });
  }
  return out;
}

type Box = { x: number; y: number; width: number; height: number };

/**
 * A gradient on part of a text fills the whole text layer in Figma, while the
 * page stretches it over those words only ("From brief to *delivered*"). Maps
 * a gradient of the box `own` so that it looks the same painted on `layer`.
 */
export function gradientOnLayer(paint: Paint, own: Box, layer: Box): Paint {
  if (!('gradientTransform' in paint) || !(own.width > 0) || !(own.height > 0)) return paint;
  const row = ([a, b, c]: readonly number[]): [number, number, number] => [
    a! * layer.width / own.width, b! * layer.height / own.height,
    c! + a! * (layer.x - own.x) / own.width + b! * (layer.y - own.y) / own.height,
  ];
  return { ...paint, gradientTransform: [row(paint.gradientTransform[0]), row(paint.gradientTransform[1])] };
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
  // Links set apart by a margin (a row of tags) would close up in one text.
  // Only a sentence that wraps inside its pieces has to stay whole.
  if (raw.children.some(spacedApart) && raw.children.every(onOneLine)) return null;
  if (isInsetLabel(raw)) return null;
  const atomSet = new Set(atoms);

  let fullText = '';
  const runs: TextStyleRange[] = [];
  const gradientBoxes: Array<RawElementNode['geometry'] | undefined> = [];
  let pendingSpace = false;
  let mixedOutline = false;
  let lines: RichLine[] | undefined = [];
  const shifted: Array<{ run: TextStyleRange; at: RichLine; raised: boolean }> = [];

    const collect = (
      node: RawElementNode,
      inheritedHref?: string,
      inheritedFills?: Paint[],
      inheritedBox?: RawElementNode['geometry'],
      inheritedRaise = false,
    ): void => {
      const childTag = node.tag.toLowerCase();
      const activeHref = node.href ?? inheritedHref;
      const ownGradientFills = options.extractColors ? extractTextClippedGradientPaints(node) : [];
      const activeFills = ownGradientFills.length > 0 ? ownGradientFills : inheritedFills;
      const activeBox = ownGradientFills.length > 0 ? node.geometry : inheritedBox;

      const raised = inheritedRaise || /^su[pb]$/.test(childTag);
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
        const measured = node.typography.measuredLines;
        if (!measured?.length || measured.some(l => l.left === undefined || l.top === undefined || !l.height)) lines = undefined;
        else {
          lines?.push(...measured.map(l => ({ start: start + l.start, left: l.left!, right: l.left! + l.width,
            top: l.top!, bottom: l.top! + l.height! })));
        }

        // Figma outlines a whole text layer, never some of its words.
        if (JSON.stringify(node.typography.textStroke) !== JSON.stringify(raw.typography.textStroke)) mixedOutline = true;
        gradientBoxes.push(activeFills?.length ? activeBox : undefined);
        runs.push({
          start,
          end,
          typography: mapTypography(node.typography),
          ...(activeFills && activeFills.length > 0 ? { fills: activeFills } : {}),
          ...(activeHref ? { href: activeHref } : {}),
        });
        for (const l of measured ?? []) {
          if (l.top !== undefined && l.left !== undefined && l.height) {
            shifted.push({ run: runs[runs.length - 1]!, raised, at: { start, left: l.left, right: l.left + l.width, top: l.top, bottom: l.top + l.height } });
          }
        }
        return;
      }

      // A label with an arrow or icon in a pseudo-element holds its own words
      // beside those children.
      const own = node.text?.trim() ? [{ ...node, tag: '#text', children: [] }] : [];
      const parts = [...node.children.filter(c => c.isPseudo === 'before'), ...own, ...node.children.filter(c => c.isPseudo !== 'before')];
      for (const c of parts) {
        collect(c, activeHref, activeFills, activeBox, raised);
      }
    };

    for (const child of raw.children) {
      collect(child, raw.href, undefined);
    }

  if (mixedOutline || !fullText.trim() || runs.length === 0) return null;
  // Footnote marks and exponents: measure how far they stand off the line.
  const baseline = (l: RichLine) => l.top + (l.bottom - l.top) * 0.79;
  for (const { run, at, raised } of shifted) {
    if (!raised) continue;
    const beside = shifted.filter(o => !o.raised && Math.min(o.at.bottom, at.bottom) - Math.max(o.at.top, at.top) > 1)
      .sort((a, b) => Math.abs(a.at.right - at.left) - Math.abs(b.at.right - at.left))[0];
    const raise = beside ? baseline(beside.at) - baseline(at) : 0;
    if (Math.abs(raise) >= 1 && Math.abs(raise) < 1.5 * run.typography.fontSize) run.raisePx = Math.round(raise * 100) / 100;
  }
  return { text: fullText, runs, gradientBoxes, atoms, ...(lines?.length && { lines: joinLines(lines) }) };
}
