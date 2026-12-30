import { encodePathCommandsBlob } from '@open-pencil/fig/node-change';
import { base64ToUint8Array, uint8ArrayToBase64 } from '@web2figma/asset-manager';
import type { DesignNode, TypographyStyle, Web2FigmaDocument } from '@web2figma/shared-schema';
import faces from 'virtual:figmafy-outlines';
import { INTER_FALLBACK_FACE } from '../utils/fontFallback.js';
import { baseRtl, casedText, mirrored, styleBreaks, textTokens, visualOrder } from '../utils/textTokens.js';

function nearestInter(weight = 400) {
  const best = Object.keys(faces).map(Number)
    .reduce((a, b) => Math.abs(b - weight) < Math.abs(a - weight) ? b : a, 400);
  return faces[best];
}

// Figma draws an emoji glyph from its own picture set; the outline is only its box.
const EMOJI_BOX = uint8ArrayToBase64(encodePathCommandsBlob(
  [{ type: 'M', x: 0, y: -0.8 }, { type: 'L', x: 1, y: -0.8 }, { type: 'L', x: 1, y: 0.2 }, { type: 'L', x: 0, y: 0.2 }, { type: 'Z' }], 1));

type Style = (type?: TypographyStyle) => { fontName: { family: string; style: string; postscript: string } };

// Figma uses the cached glyph paths to paint pasted text before editing.
// Keep the source string, style runs and UTF-16 indices on the native TEXT layer.
/** What the paste export could draw for its text layers. */
export interface TextReport {
  texts: number;
  /** Layers with cached glyphs: visible even where Figma lacks the font. */
  cached: number;
  /** Layers Figma draws with its own fonts (complex scripts, fonts it ships). */
  native: number;
  /** Layers given a Noto font for a script Figma must shape itself. */
  scriptFonts: number;
  /** Symbols no captured face could draw, left as empty slots. */
  missingGlyphs: string[];
}

export function emptyTextReport(): TextReport {
  return { texts: 0, cached: 0, native: 0, scriptFonts: 0, missingGlyphs: [] };
}

/** True for a one-line label made only of symbols no captured face can draw: an emoji or arrow used as an icon. */
export function isSymbolOnly(node: DesignNode, outlines?: Web2FigmaDocument['fontOutlines']): boolean {
  const text = node.text?.trim() ?? '';
  const t = node.typography;
  if (node.type !== 'TEXT' || !text || !t || text.includes('\n')) return false;
  if (node.height >= 2 * (t.lineHeightPx || t.fontSize * 1.2)) return false;
  const face = t.fontFaceId ? outlines?.[t.fontFaceId] : undefined;
  const drawn = t.drawnFaceId ? outlines?.[t.drawnFaceId] : undefined;
  // Digits, letters and marks are text even when the font is missing.
  const symbols = [...text].filter(char => !/[\s\p{Cf}\ufe0f]/u.test(char));
  return symbols.length > 0 && symbols.every(char =>
    /[\p{S}\p{Extended_Pictographic}]/u.test(char) && !face?.[char] && !faces[400]?.[char] && !drawn?.[char]?.path);
}

export function createGlyphWriter(blobs: { bytes: Uint8Array }[], outlines?: Web2FigmaDocument['fontOutlines'],
  report?: TextReport) {
  const cache = new Map<string, number>();
  /** `source` is the layer before its script characters got their own font runs. */
  return (node: DesignNode, style: Style, source = node) => {
    const text = node.text ?? '';
    const t = node.typography;
    const size = t?.fontSize ?? 16;
    const lineHeight = t?.lineHeightPx || size * (t?.lineHeightPercent ?? 120) / 100;
    const fonts = new Map<string, object>();
    const missing: string[] = [];
    const items: Array<{ index: number; char: string; fontSize: number; width: number; cluster: boolean;
      outline: { path: string; advance: number }; emoji?: number[]; raise: number }> = [];
    for (const { index, text: char, kind } of textTokens(text, styleBreaks(source.textRuns))) {
      const range = node.textRuns?.find(r => index >= r.start && index < r.end);
      const run = range?.typography ?? t;
      const key = style(run).fontName;
      // Figma lays out pasted text only when it loads the font for it. Text in
      // a font the file already uses (always so for Inter) stays blank until
      // someone edits it, so text without its own outlines gets Inter's.
      const own = source.textRuns?.find(r => index >= r.start && index < r.end)?.typography ?? source.typography;
      const face = own?.fontFaceId && own.fontFaceId !== INTER_FALLBACK_FACE ? outlines?.[own.fontFaceId]
        : nearestInter(run?.fontWeight);
      // Without the requested face let Figma resolve the native TEXT style.
      if (!face) return undefined;
      const letter = casedText(char, run?.textTransform, text[index - 1]);
      // Invisible format characters (word joiner, zero-width space, soft
      // hyphen) take no room. Without an outline for them the whole layer
      // would lose its cached glyphs and vanish where Figma lacks the font.
      const blank = /^\p{Cf}+$/u.test(char) ? face[' '] ?? nearestInter(run?.fontWeight)?.[' '] : undefined;
      // A character the captured subset lacks is drawn from Inter rather than
      // dropping the cached glyphs of the whole text.
      const drawn = own?.drawnFaceId ? outlines?.[own.drawnFaceId]?.[/\s/.test(char) ? ' ' : letter] : undefined;
      const emoji = kind === 'emoji' || drawn?.path === '' ? [...char].map(c => c.codePointAt(0)!) : undefined;
      // Joined letters and accents without a drawing need Figma's own shaper.
      if (kind !== 'char' && !drawn && !emoji && !face[letter]) return undefined;
      const found = emoji ? { path: EMOJI_BOX, advance: drawn?.advance ?? 1.2 } : blank ? { ...blank, advance: 0 } : drawn ?? face[/\s/.test(char) ? ' ' : letter] ??
        nearestInter(run?.fontWeight)?.[letter] ?? faces[400]?.[letter];
      // A symbol no captured face draws (an arrow, an emoji, an icon-font
      // glyph) leaves an empty slot of its own width. The rest of the label
      // stays visible, and Figma draws the symbol itself once it has the font.
      const empty = face[' '] ?? nearestInter(run?.fontWeight)?.[' '];
      const outline = found ?? (empty && { path: empty.path, advance: /\p{Extended_Pictographic}/u.test(char) ? 1.2 : 0.6 });
      if (!outline) return undefined;
      if (!found) missing.push(char);
      fonts.set(key.family + '\0' + key.style, {
        key, fontLineHeight: 1.2, fontWeight: run?.fontWeight ?? 400, fontStyle: run?.fontStyle ?? 'NORMAL',
      });
      const fontSize = run?.fontSize ?? size;
      const width = outline.advance * fontSize + (run?.letterSpacingPx ?? 0);
      items.push({ index, char, fontSize, width, outline, cluster: kind === 'cluster', emoji, raise: range?.raisePx ?? 0 });
    }
    if (!items.length) return undefined;
    if (report) {
      for (const char of missing) if (!report.missingGlyphs.includes(char)) report.missingGlyphs.push(char);
    }
    const lines: { start: number; end: number; width: number; scale: number; x?: number }[] = [];
    // Preserve Chrome's soft breaks and measured widths, including kerning.
    const measured = t?.measuredLines;
    // A forced break must be one of the measured line starts.
    const breaksMeasured = [...text.matchAll(/\n/g)].every(m => measured?.some(l => l.start === m.index + 1));
    if (measured?.length && breaksMeasured && measured[0]?.start === 0) {
      const indices = new Map(items.map((item, i) => [item.index, i]));
      indices.set(text.length, items.length);
      for (const [i, line] of measured.entries()) {
        const start = indices.get(line.start);
        const end = indices.get(measured[i + 1]?.start ?? text.length);
        if (start === undefined || end === undefined || end <= start || !(line.width > 0)) break;
        let visibleEnd = end;
        while (visibleEnd > start && /\s/.test(items[visibleEnd - 1]!.char)) visibleEnd--;
        const natural = items.slice(start, visibleEnd).reduce((sum, item) => sum + item.width, 0);
        const scale = line.width / natural;
        if (!(scale >= 0.5 && scale <= 2)) break;
        lines.push({ start, end, width: line.width, scale, x: line.x });
      }
      if (lines.length !== measured.length) lines.length = 0;
    }
    const wrap = !t?.isSingleLine && t?.expectedLineCount !== 1 && t?.whiteSpace !== 'nowrap';
    for (let start = lines.length ? items.length : 0; start < items.length;) {
      let end = start, width = 0, lastBreak = start, breakWidth = 0;
      while (end < items.length) {
        const item = items[end]!;
        if (item.char === '\n') { end++; break; }
        if (/\s/.test(item.char)) {
          lastBreak = end + 1;
          breakWidth = width;
        } else if (wrap && item.cluster && end > start && width <= node.width + 1) {
          // Chinese, Japanese and Thai break between characters.
          lastBreak = end;
          breakWidth = width;
        }
        if (!/\s/.test(item.char) && wrap && width + item.width > node.width + 1 && lastBreak > start) {
          end = lastBreak;
          width = breakWidth;
          break;
        }
        width += item.width;
        end++;
      }
      lines.push({ start, end, width, scale: 1 });
      start = end;
    }

    const rtlBase = t?.direction === 'RTL' || baseRtl(text);
    const offsets = new Array<number>(text.length).fill(0);
    const glyphs = [];
    const space = node.height - lines.length * lineHeight;
    const top = t?.textAlignVertical === 'CENTER' ? space / 2 : t?.textAlignVertical === 'BOTTOM' ? space : 0;
    const baselines = [];
    const decorations: { rects: { x: number; y: number; w: number; h: number }[]; styleID: number }[] = [];
    for (const [i, line] of lines.entries()) {
      const free = node.width - line.width;
      // A centered inline fragment can share the last line with another
      // span. Centering that fragment independently makes the words overlap.
      const x = line.x ?? (t?.textAlignHorizontal === 'CENTER' ? free / 2 : t?.textAlignHorizontal === 'RIGHT' ? free
        : i === 0 ? t?.paragraphIndentPx ?? 0 : 0);
      const lineY = top + i * lineHeight;
      const lineAscent = lineHeight / 2 + size * (t?.baselineRatio ?? 0.36);
      const y = lineY + lineAscent;
      baselines.push({
        firstCharacter: items[line.start]!.index, endCharacter: items[line.end]?.index ?? text.length,
        position: { x, y }, lineY, lineHeight, lineAscent, width: line.width,
      });
      let cursor = 0;
      let rule: { x: number; y: number; w: number; h: number } | undefined;
      let ruleStyle = '';
      for (const { item, rtl } of visualOrder(items.slice(line.start, line.end), rtlBase)) {
        offsets.fill(cursor, item.index, item.index + item.char.length);
        if (item.char === '\n') continue;
        const { path, advance } = rtl && mirrored(item.char) !== item.char
          ? { path: faces[400]?.[mirrored(item.char)]?.path ?? item.outline.path, advance: item.outline.advance } : item.outline;
        let commandsBlob = cache.get(path);
        if (commandsBlob === undefined) {
          commandsBlob = blobs.push({ bytes: base64ToUint8Array(path) }) - 1;
          cache.set(path, commandsBlob);
        }
        glyphs.push({ commandsBlob, position: { x: x + cursor, y: y - item.raise }, advance: advance * line.scale,
          firstCharacter: item.index, fontSize: item.fontSize, rotation: 0,
          ...(item.emoji && { emojiCodePoints: item.emoji, emojiImageSet: 'APPLE' }) });
        const styleID = (node.textRuns?.findIndex(run => item.index >= run.start && item.index < run.end) ?? -1) + 1;
        const own = (styleID ? node.textRuns![styleID - 1]!.typography : t)?.textDecoration;
        const step = item.width * line.scale;
        if (own === 'UNDERLINE' || own === 'STRIKETHROUGH') {
          if (rule && ruleStyle === own + styleID) rule.w += step;
          else {
            ruleStyle = own + styleID;
            const h = Math.max(1, item.fontSize / 16);
            rule = { x: x + cursor, y: own === 'UNDERLINE' ? y + item.fontSize * 0.11 : y - item.fontSize * 0.3, w: step, h };
            decorations.push({ rects: [rule], styleID });
          }
        } else rule = undefined;
        cursor += step;
      }
    }
    return {
      layoutSize: { x: node.width, y: node.height }, glyphs, baselines, ...(decorations.length && { decorations }), fontMetaData: [...fonts.values()],
      logicalIndexToCharacterOffsetMap: offsets, derivedLines: lines.map(() => ({ directionality: rtlBase ? 'RTL' : 'LTR' })),
      truncationStartIndex: -1, truncatedHeight: -1,
    };
  };
}
