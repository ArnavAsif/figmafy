/**
 * The units text is drawn in. Latin letters are drawn one by one; joined
 * scripts (Bangla, Arabic) only as whole words, since their letters change
 * shape next to each other; other scripts and accented letters per cluster.
 */
export type TokenKind = 'char' | 'word' | 'cluster' | 'emoji';
export interface TextToken { index: number; text: string; kind: TokenKind }

const scripts = (names: string) => new RegExp(names.split(' ').map(n => `\\p{Script_Extensions=${n}}`).join('|'), 'u');
const JOINED = scripts('Bengali Devanagari Gujarati Gurmukhi Oriya Tamil Telugu Kannada Malayalam Sinhala Arabic Hebrew');
const CLUSTERED = scripts('Thai Lao Myanmar Khmer Ethiopic Hiragana Katakana Hangul Han');
const EMOJI = /\p{Emoji_Presentation}|\p{Extended_Pictographic}\ufe0f|\p{Regional_Indicator}|\u20e3/u;
const RTL = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/;

let segmenter: Intl.Segmenter | undefined;

/** Splits text into drawing units; `breaks` are offsets no unit may cross (style runs). */
export function textTokens(text: string, breaks: readonly number[] = []): TextToken[] {
  const out: TextToken[] = [];
  const cuts = [...new Set([0, ...breaks.filter(b => b > 0 && b < text.length), text.length])].sort((a, b) => a - b);
  // Plain Latin needs no segmenter.
  const simple = !/[\p{Mark}\p{Cf}\p{Emoji_Presentation}\p{Regional_Indicator}]/u.test(text) && !JOINED.test(text) && !CLUSTERED.test(text);
  for (let c = 1; c < cuts.length; c++) {
    const start = cuts[c - 1]!;
    const part = text.slice(start, cuts[c]);
    if (simple) {
      let index = start;
      for (const char of part) { out.push({ index, text: char, kind: 'char' }); index += char.length; }
      continue;
    }
    segmenter ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    let first = true;
    for (const { segment, index } of segmenter.segment(part)) {
      const last = out[out.length - 1];
      const at = start + index;
      if (JOINED.test(segment)) {
        if (!first && last?.kind === 'word') last.text += segment;
        else out.push({ index: at, text: segment, kind: 'word' });
      } else if (EMOJI.test(segment)) out.push({ index: at, text: segment, kind: 'emoji' });
      else if (CLUSTERED.test(segment) || (/\p{Mark}/u.test(segment) && /[^\p{Mark}\p{Cf}\s]/u.test(segment))) {
        out.push({ index: at, text: segment, kind: 'cluster' });
      } else {
        let offset = at;
        for (const char of segment) { out.push({ index: offset, text: char, kind: 'char' }); offset += char.length; }
      }
      first = false;
    }
  }
  return out;
}

/** Text as `text-transform` shows it. `before` is the character it follows, for `capitalize`. */
export function casedText(text: string, transform: string | undefined, before = ''): string {
  if (transform === 'UPPER') return text.toUpperCase();
  if (transform === 'LOWER') return text.toLowerCase();
  if (transform !== 'TITLE') return text;
  let inWord = /[\p{L}\p{N}\p{M}'\u2019]$/u.test(before);
  return Array.from(text, char => {
    const shown = inWord ? char : char.toUpperCase();
    inWord = /[\p{L}\p{N}\p{M}'\u2019]/u.test(char);
    return shown;
  }).join('');
}

/** Offsets where a layer's style changes. */
export function styleBreaks(runs: ReadonlyArray<{ start: number; end: number }> | undefined): number[] {
  return (runs ?? []).flatMap(r => [r.start, r.end]);
}

const MIRROR: Readonly<Record<string, string>> = { '(': ')', ')': '(', '[': ']', ']': '[', '{': '}', '}': '{', '<': '>', '>': '<', '\u00ab': '\u00bb', '\u00bb': '\u00ab' };
export const mirrored = (char: string) => MIRROR[char] ?? char;
export const isRtl = (text: string) => RTL.test(text);

/** True when the first letter reads right to left. */
export function baseRtl(text: string): boolean {
  const strong = /[\p{L}]/u.exec(text);
  return !!strong && isRtl(strong[0]);
}

/** Left-to-right drawing order of one line's units, for lines that mix directions. */
export function visualOrder<T extends { char: string }>(items: readonly T[], rtlBase: boolean): Array<{ item: T; rtl: boolean }> {
  if (!items.some(i => isRtl(i.char))) return items.map(item => ({ item, rtl: false }));
  const strong = items.map(i => isRtl(i.char) ? true : /[\p{L}\p{N}]/u.test(i.char) ? false : undefined);
  const dirs = strong.map((d, i) => {
    if (d !== undefined) return d;
    const before = strong.slice(0, i).reverse().find(v => v !== undefined) ?? rtlBase;
    const after = strong.slice(i + 1).find(v => v !== undefined) ?? rtlBase;
    return before === after ? before : rtlBase;
  });
  const runs: Array<Array<{ item: T; rtl: boolean }>> = [];
  items.forEach((item, i) => {
    const rtl = dirs[i]!;
    const last = runs[runs.length - 1];
    if (last && last[0]!.rtl === rtl) last.push({ item, rtl });
    else runs.push([{ item, rtl }]);
  });
  for (const run of runs) if (run[0]!.rtl) run.reverse();
  return (rtlBase ? runs.reverse() : runs).flat();
}
