import type { DesignNode, TextStyleRange, TypographyStyle } from '@web2figma/shared-schema';
import { FIGMA_FONTS } from '../utils/fontFallback.js';

/**
 * Scripts that cannot be drawn from per-character outlines: joined letters,
 * vowel signs and conjuncts (Bangla, Devanagari), right-to-left shaping
 * (Arabic, Hebrew) and ideographs a Latin face lacks (CJK). Figma must shape
 * these itself, which only works with a font it has. Each maps to the Noto
 * family Figma serves from Google Fonts.
 */
const SCRIPT_FONTS: Array<[RegExp, string]> = [
  [/\p{Script_Extensions=Bengali}/u, 'Noto Sans Bengali'],
  [/\p{Script_Extensions=Devanagari}/u, 'Noto Sans Devanagari'],
  [/\p{Script_Extensions=Gujarati}/u, 'Noto Sans Gujarati'],
  [/\p{Script_Extensions=Gurmukhi}/u, 'Noto Sans Gurmukhi'],
  [/\p{Script_Extensions=Oriya}/u, 'Noto Sans Oriya'],
  [/\p{Script_Extensions=Tamil}/u, 'Noto Sans Tamil'],
  [/\p{Script_Extensions=Telugu}/u, 'Noto Sans Telugu'],
  [/\p{Script_Extensions=Kannada}/u, 'Noto Sans Kannada'],
  [/\p{Script_Extensions=Malayalam}/u, 'Noto Sans Malayalam'],
  [/\p{Script_Extensions=Sinhala}/u, 'Noto Sans Sinhala'],
  [/\p{Script_Extensions=Arabic}/u, 'Noto Sans Arabic'],
  [/\p{Script_Extensions=Hebrew}/u, 'Noto Sans Hebrew'],
  [/\p{Script_Extensions=Thai}/u, 'Noto Sans Thai'],
  [/\p{Script_Extensions=Lao}/u, 'Noto Sans Lao'],
  [/\p{Script_Extensions=Myanmar}/u, 'Noto Sans Myanmar'],
  [/\p{Script_Extensions=Khmer}/u, 'Noto Sans Khmer'],
  [/\p{Script_Extensions=Ethiopic}/u, 'Noto Sans Ethiopic'],
  [/[\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}]/u, 'Noto Sans JP'],
  [/\p{Script_Extensions=Hangul}/u, 'Noto Sans KR'],
  [/\p{Script_Extensions=Han}/u, 'Noto Sans SC'],
];

const COMPLEX = new RegExp(SCRIPT_FONTS.map(([re]) => re.source).join('|'), 'u');

/**
 * True when the text needs Figma's own shaper. Script extensions count
 * shared signs too, such as the danda (।) of Bangla and Hindi.
 */
export function needsNativeShaping(text: string): boolean {
  return COMPLEX.test(text);
}

function familyKey(family: string) {
  return family.replace(/["']/g, '').trim().toLowerCase();
}

/** The script font for a character, or undefined for Latin, digits, marks and spaces. */
function scriptFamily(char: string, kana: boolean, current?: string): string | undefined {
  // Shared signs (the danda of Bangla and Hindi) stay with the script around them.
  if (SCRIPT_FONTS.some(([re, family]) => family === current && re.test(char))) return current;
  for (const [re, family] of SCRIPT_FONTS) {
    if (!re.test(char)) continue;
    // Japanese text uses Han ideographs too.
    return family === 'Noto Sans SC' && kana ? 'Noto Sans JP' : family;
  }
  return undefined;
}

function retarget(typography: TypographyStyle, family: string): TypographyStyle {
  const { fontFaceId: _face, fontStyleName: _style, fontPostscript: _postscript, ...rest } = typography;
  return { ...rest, fontFamily: family, fontFallbacks: [typography.fontFamily, ...(typography.fontFallbacks ?? [])] };
}

/**
 * Gives complex-script characters a font Figma can shape and keeps the rest
 * of the text in its own font where Figma ships that font. Text in a font
 * Figma may lack goes to Noto Sans, since the layer then has no cached
 * glyphs to show it. The characters, UTF-16 offsets, links and fills of
 * every run are kept. Returns the node unchanged when no script needs this.
 * With `drawn`, the layer has outlines for all its text, so the Latin part
 * keeps the page's font.
 */
export function withScriptFonts(node: DesignNode, drawn = false): DesignNode {
  const text = node.text ?? '';
  const base = node.typography;
  if (!base || !needsNativeShaping(text)) return node;
  const kana = /[\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}]/u.test(text);
  const runs: TextStyleRange[] = node.textRuns?.length ? node.textRuns : [{ start: 0, end: text.length, typography: base }];
  const out: TextStyleRange[] = [];
  let current: string | undefined;
  let script: string | undefined;
  let lastRun: TextStyleRange | undefined;
  for (const run of runs) {
    const keep = drawn || FIGMA_FONTS.has(familyKey(run.typography.fontFamily));
    let index = run.start;
    for (const char of text.slice(run.start, run.end)) {
      // Marks, joiners and spaces stay with the script before them.
      const noto = scriptFamily(char, kana, script);
      if (noto) script = noto;
      const own = noto && (run.typography.scriptFontFamily ?? noto);
      const neutral = !own && /[\p{Mark}\p{Cf}\s]/u.test(char);
      const family = own ?? (neutral && current ? current : keep ? run.typography.fontFamily : 'Noto Sans');
      const last = out[out.length - 1];
      if (last && lastRun === run && last.end === index && current === family) {
        last.end = index + char.length;
      } else {
        out.push({ ...run, start: index, end: index + char.length,
          typography: family === run.typography.fontFamily ? run.typography : retarget(run.typography, family) });
      }
      current = family;
      lastRun = run;
      index += char.length;
    }
  }
  const first = out[0]?.typography ?? base;
  // Only the font: the line breaks and alignment belong to the whole paragraph.
  const { fontFamily, fontFallbacks, fontWeight, fontStyle, fontStyleName, fontPostscript, fontFaceId, color } = first;
  return { ...node, typography: { ...base, fontFamily, fontFallbacks, fontWeight, fontStyle, fontStyleName, fontPostscript, fontFaceId, color }, textRuns: out };
}

/**
 * Last resort for a text layer that has no cached glyphs (combining accents,
 * a lone script sign): runs the capture found in a font Figma may lack would
 * be invisible, so they use Noto Sans, which Figma serves.
 */
export function withFigmaFonts(node: DesignNode): DesignNode {
  const base = node.typography;
  if (!base) return node;
  // Only runs the capture marked as needing cached glyphs (fontFaceId) are
  // swapped; a font name without that mark is kept for Figma to resolve.
  const swap = (t: TypographyStyle) => !t.fontFaceId || FIGMA_FONTS.has(familyKey(t.fontFamily)) ||
    /^noto sans/i.test(familyKey(t.fontFamily)) ? t : retarget(t, 'Noto Sans');
  const typography = swap(base);
  const textRuns = node.textRuns?.map(run => ({ ...run, typography: swap(run.typography) }));
  if (typography === base && (node.textRuns ?? []).every((run, i) => run.typography === textRuns![i]!.typography)) return node;
  return { ...node, typography: { ...base, ...typography }, ...(textRuns && { textRuns }) };
}
