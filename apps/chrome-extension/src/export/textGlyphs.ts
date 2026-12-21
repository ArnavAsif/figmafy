import { base64ToUint8Array } from '@web2figma/asset-manager';
import type { DesignNode, TypographyStyle, Web2FigmaDocument } from '@web2figma/shared-schema';
import faces from 'virtual:figmafy-outlines';
import { INTER_FALLBACK_FACE } from '../utils/fontFallback.js';

function nearestInter(weight = 400) {
  const best = Object.keys(faces).map(Number)
    .reduce((a, b) => Math.abs(b - weight) < Math.abs(a - weight) ? b : a, 400);
  return faces[best];
}

type Style = (type?: TypographyStyle) => { fontName: { family: string; style: string; postscript: string } };

// Figma uses the cached glyph paths to paint pasted text before editing.
// Keep the source string, style runs and UTF-16 indices on the native TEXT layer.
export function createGlyphWriter(blobs: { bytes: Uint8Array }[], outlines?: Web2FigmaDocument['fontOutlines']) {
  const cache = new Map<string, number>();
  return (node: DesignNode, style: Style) => {
    const text = node.text ?? '';
    // Per-character paths cannot represent joined scripts, combining marks
    // or bidi reordering. Keep the editable text for Figma's native shaper.
    if (/[\p{Mark}\u0590-\u109f\u1780-\u17ff\u200c\u200d]/u.test(text)) return undefined;
    const t = node.typography;
    const size = t?.fontSize ?? 16;
    const lineHeight = t?.lineHeightPx || size * (t?.lineHeightPercent ?? 120) / 100;
    const fonts = new Map<string, object>();
    const items = [];
    let index = 0;
    for (const char of text) {
      const run = node.textRuns?.find(r => index >= r.start && index < r.end)?.typography ?? t;
      const key = style(run).fontName;
      const face = run?.fontFaceId === INTER_FALLBACK_FACE ? nearestInter(run.fontWeight)
        : run?.fontFaceId ? outlines?.[run.fontFaceId]
        : key.family.toLowerCase() === 'inter' && run?.fontStyle !== 'ITALIC'
          ? faces[run?.fontWeight ?? 400] : undefined;
      // Without the requested face let Figma resolve the native TEXT style.
      if (!face) return undefined;
      const letter = run?.textTransform === 'UPPER' ? char.toUpperCase()
        : run?.textTransform === 'LOWER' ? char.toLowerCase() : char;
      // Invisible format characters (word joiner, zero-width space, soft
      // hyphen) take no room. Without an outline for them the whole layer
      // would lose its cached glyphs and vanish where Figma lacks the font.
      const blank = /\p{Cf}/u.test(char) ? face[' '] ?? nearestInter(run?.fontWeight)?.[' '] : undefined;
      // A character the captured subset lacks is drawn from Inter rather than
      // dropping the cached glyphs of the whole text.
      const outline = blank ? { ...blank, advance: 0 } : face[/\s/.test(char) ? ' ' : letter] ??
        nearestInter(run?.fontWeight)?.[letter] ?? faces[400]?.[letter];
      // Avoid partial words for scripts that need a different shaper.
      if (!outline) return undefined;
      fonts.set(key.family + '\0' + key.style, {
        key, fontLineHeight: 1.2, fontWeight: run?.fontWeight ?? 400, fontStyle: run?.fontStyle ?? 'NORMAL',
      });
      const fontSize = run?.fontSize ?? size;
      const width = outline.advance * fontSize + (run?.letterSpacingPx ?? 0);
      items.push({ index, char, fontSize, width, outline });
      index += char.length;
    }
    if (!items.length) return undefined;
    const lines: { start: number; end: number; width: number; scale: number; x?: number }[] = [];
    // Preserve Chrome's soft breaks and measured widths, including kerning.
    const measured = t?.measuredLines;
    if (measured?.length && !text.includes('\n') && measured[0]?.start === 0) {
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
        } else if (wrap && width + item.width > node.width + 1 && lastBreak > start) {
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

    const offsets = new Array<number>(text.length).fill(0);
    const glyphs = [];
    const space = node.height - lines.length * lineHeight;
    const top = t?.textAlignVertical === 'CENTER' ? space / 2 : t?.textAlignVertical === 'BOTTOM' ? space : 0;
    const baselines = [];
    for (const [i, line] of lines.entries()) {
      const free = node.width - line.width;
      // A centered inline fragment can share the last line with another
      // span. Centering that fragment independently makes the words overlap.
      const x = line.x ?? (t?.textAlignHorizontal === 'CENTER' ? free / 2 : t?.textAlignHorizontal === 'RIGHT' ? free
        : i === 0 ? t?.paragraphIndentPx ?? 0 : 0);
      const lineY = top + i * lineHeight;
      const lineAscent = lineHeight / 2 + size * 0.36;
      const y = lineY + lineAscent;
      baselines.push({
        firstCharacter: items[line.start]!.index, endCharacter: items[line.end]?.index ?? text.length,
        position: { x, y }, lineY, lineHeight, lineAscent, width: line.width,
      });
      let cursor = 0;
      for (const item of items.slice(line.start, line.end)) {
        offsets[item.index] = cursor;
        if (item.char === '\n') continue;
        const { path, advance } = item.outline;
        let commandsBlob = cache.get(path);
        if (commandsBlob === undefined) {
          commandsBlob = blobs.push({ bytes: base64ToUint8Array(path) }) - 1;
          cache.set(path, commandsBlob);
        }
        glyphs.push({ commandsBlob, position: { x: x + cursor, y }, advance: advance * line.scale,
          firstCharacter: item.index, fontSize: item.fontSize, rotation: 0 });
        cursor += item.width * line.scale;
      }
    }
    return {
      layoutSize: { x: node.width, y: node.height }, glyphs, baselines, fontMetaData: [...fonts.values()],
      logicalIndexToCharacterOffsetMap: offsets, derivedLines: lines.map(() => ({ directionality: 'LTR' })),
      truncationStartIndex: -1, truncatedHeight: -1,
    };
  };
}
