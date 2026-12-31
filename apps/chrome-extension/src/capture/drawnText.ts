import { encodePathCommandsBlob } from '@open-pencil/fig/node-change';
import { uint8ArrayToBase64 } from '@web2figma/asset-manager';
import { isGenericFamily } from '@web2figma/converter';
import type { DesignNode, TypographyStyle, Web2FigmaDocument } from '@web2figma/shared-schema';
import { scriptFontFamily } from '../utils/fontFallback.js';
import { casedText, styleBreaks, textTokens, type TokenKind } from '../utils/textTokens.js';
import { simplifyLoop, traceMask, type Point } from './traceOutline.js';

/**
 * Figma shows pasted text without glyph outlines only while it loads the font
 * for it: in a file that already uses the font the text stays blank. Joined
 * scripts, accents and borrowed symbols have no per-letter outline in a font
 * file, and the files of system fonts cannot be read at all. That text is
 * drawn on a canvas with the page's own fonts and traced.
 */

const EM = 96;
const PAD = 3;
const SPACE = uint8ArrayToBase64(encodePathCommandsBlob([{ type: 'Z' }], EM));
const MAX_BYTES = 20 * 1024 * 1024;
const MAX_MS = 20_000;

interface Group { font: string; stack: string[]; prefix: string; styles: Set<TypographyStyle>; tokens: Map<string, TokenKind> }
export type DrawnText = Map<string, Group>;

/** Notes what needs drawing. Runs before the layers get their Figma font names. */
export function collectDrawnText(root: DesignNode): DrawnText {
  const groups: DrawnText = new Map();
  const visit = (node: DesignNode) => {
    if (node.type === 'TEXT' && node.text && node.typography) {
      const runs = node.textRuns ?? [];
      for (const token of textTokens(node.text, styleBreaks(runs))) {
        if (/^[\p{Cc}\p{Cf}]$/u.test(token.text) && !/\s/.test(token.text)) continue;
        const t = runs.find(r => token.index >= r.start && token.index < r.end)?.typography ?? node.typography;
        const stack = [t.fontFamily, ...t.fontFallbacks];
        const prefix = `${t.fontStyle === 'ITALIC' ? 'italic ' : ''}${t.fontWeight} ${EM}px `;
        const font = prefix + stack.map(f => isGenericFamily(f) ? f : JSON.stringify(f)).join(', ');
        const group = groups.get(font) ?? { font, stack, prefix, styles: new Set(), tokens: new Map() };
        group.styles.add(t);
        const text = /^\s$/.test(token.text) ? ' ' : casedText(token.text, t.textTransform, node.text[token.index - 1]);
        group.tokens.set(text, token.kind);
        groups.set(font, group);
      }
    }
    node.children.forEach(visit);
  };
  visit(root);
  return groups;
}

/** Lets the page's other work run; timers are throttled in a background tab. */
function breathe() {
  return new Promise<void>(resolve => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => { port1.close(); resolve(); };
    port2.postMessage(0);
  });
}

/** Draws text on the canvas and traces it, around its baseline start. No `loops` for a colour glyph (emoji), which has no single outline. */
export function traceText(ctx: CanvasRenderingContext2D, font: string, text: string): { loops?: Point[][]; width: number } | undefined {
  const { canvas } = ctx;
  ctx.font = font;
  const m = ctx.measureText(text);
  const left = Math.ceil(Math.max(0, m.actualBoundingBoxLeft)) + PAD;
  const top = Math.ceil(Math.max(0, m.actualBoundingBoxAscent)) + PAD;
  const width = left + Math.ceil(Math.max(0, m.actualBoundingBoxRight)) + PAD;
  const height = top + Math.ceil(Math.max(0, m.actualBoundingBoxDescent)) + PAD;
  if (!(m.width > 0) || width > 8192 || height > 1024) return undefined;
  // Setting the size also clears the canvas and its state.
  if (canvas.width < width || canvas.height < height) {
    canvas.width = Math.max(canvas.width, width);
    canvas.height = Math.max(canvas.height, height);
  }
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.font = font;
  ctx.fillStyle = '#000';
  ctx.fillText(text, left, top);
  const { data } = ctx.getImageData(0, 0, width, height);
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3]! > 200 && data[i]! + data[i + 1]! + data[i + 2]! > 60) return { width: m.width };
  }
  const loops = traceMask((x, y) => data[(y * width + x) * 4 + 3]!, width, height)
    .map(loop => simplifyLoop(loop, 0.2)).filter(loop => loop.length > 2)
    .map(loop => loop.map(({ x, y }) => ({ x: x - left, y: y - top })));
  return loops.length ? { loops, width: m.width } : undefined;
}

export async function drawText(doc: Web2FigmaDocument, groups: DrawnText, signal: AbortSignal) {
  if (!groups.size) return;
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return;
  canvas.lang = document.documentElement?.lang ?? '';
  const started = Date.now();
  let bytes = 0, id = 0, rested = started;

  const draw = (font: string, text: string): { path: string; advance: number } | undefined => {
    ctx.font = font;
    if (text === ' ') return { path: SPACE, advance: ctx.measureText(text).width / EM };
    const traced = traceText(ctx, font, text);
    if (!traced) return undefined;
    const advance = traced.width / EM;
    if (!traced.loops) return { path: '', advance };
    const commands = traced.loops.flatMap(loop =>
      [...loop.map(({ x, y }, i) => ({ type: i ? 'L' as const : 'M' as const, x, y })), { type: 'Z' as const }]);
    return { path: uint8ArrayToBase64(encodePathCommandsBlob(commands, EM)), advance };
  };

  for (const group of groups.values()) {
    const faceIds = new Set([...group.styles].map(t => t.fontFaceId));
    const own = faceIds.size === 1 ? doc.fontOutlines?.[[...faceIds][0] ?? ''] : undefined;
    const glyphs: Record<string, { path: string; advance: number }> = {};
    for (const [text, kind] of group.tokens) {
      if (signal.aborted || bytes > MAX_BYTES || Date.now() - started > MAX_MS) break;
      if (own?.[text]) continue;
      if (Date.now() - rested > 40) { await breathe(); rested = Date.now(); }
      let glyph;
      try { glyph = draw(group.font, text); } catch { continue; }
      if (!glyph || (!glyph.path && kind === 'word')) continue;
      glyphs[text] = glyph;
      bytes += glyph.path.length;
    }
    const sample = [...group.tokens].filter(([, kind]) => kind === 'word' || kind === 'cluster').map(([text]) => text).join(' ').slice(0, 60);
    const family = sample ? coveringFamily(ctx, group, sample) : undefined;
    if (!Object.keys(glyphs).length) continue;
    const drawnFaceId = `drawn-${id++}`;
    (doc.fontOutlines ??= {})[drawnFaceId] = glyphs;
    for (const t of group.styles) {
      t.drawnFaceId = drawnFaceId;
      if (family) t.scriptFontFamily = family;
    }
  }
}

/** The family of the page's stack that draws the script, when Figma serves it too ("Hind Siliguri" after "Inter"). */
function coveringFamily(ctx: CanvasRenderingContext2D, { stack, prefix }: Group, sample: string): string | undefined {
  const width = (family: string) => { ctx.font = prefix + JSON.stringify(family); return ctx.measureText(sample).width; };
  const none = width('figmafy-no-such-font');
  const drawing = stack.find(family => !isGenericFamily(family) && Math.abs(width(family) - none) > 0.01);
  return drawing && scriptFontFamily(drawing);
}
