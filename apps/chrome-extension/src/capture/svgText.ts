import { needsNativeShaping } from '../export/scriptFonts.js';
import { traceText } from './drawnText.js';

const EM = 192;
const MAX_CHARS = 600;

/** The characters SVG counts: collapsed white space has no position. */
function shownText(text: SVGTextElement): Array<{ char: string; el: Element }> {
  const chars: Array<{ char: string; el: Element }> = [];
  const walker = document.createTreeWalker(text, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node.parentElement!;
    const style = getComputedStyle(el);
    if (style.display === 'none' || /^(title|desc)$/.test(el.localName)) continue;
    const keeps = /^(pre|pre-wrap|break-spaces)$/.test(style.whiteSpace);
    for (const char of (node as Text).data.split('')) {
      if (keeps) chars.push({ char, el });
      else if (!/[\s\u200b]/.test(char) || char === '\u00a0') chars.push({ char, el });
      else if (chars.length && chars.at(-1)!.char !== ' ') chars.push({ char: ' ', el });
    }
  }
  return chars;
}

/**
 * The text of an SVG as shapes, one path per style, drawn with the page's own
 * fonts at the places the browser gives its letters. An SVG that leaves its
 * page has no web fonts, and Figma knows no text on a path: a round badge came
 * out in Times, cut off at its box. Undefined for text without such shapes
 * (emoji, joined scripts), and for text Figma can keep as text.
 */
export function outlineSvgText(text: SVGTextElement): SVGPathElement[] | undefined {
  if (typeof text.getStartPositionOfChar !== 'function' || !text.textContent?.trim()) return undefined;
  const web = new Set(Array.from(document.fonts ?? []).filter(face => face.status === 'loaded')
    .map(face => face.family.replace(/["']/g, '').toLowerCase()));
  const isWeb = (el: Element) => getComputedStyle(el).fontFamily.split(',').some(name => web.has(name.trim().replace(/["']/g, '').toLowerCase()));
  const chars = shownText(text);
  if (!text.querySelector('textPath') && !chars.some(({ el }) => isWeb(el))) return undefined;
  const count = text.getNumberOfChars();
  if (count > MAX_CHARS || needsNativeShaping(chars.map(c => c.char).join(''))) return undefined;
  // Trailing white space is counted by some versions of Chrome.
  if (chars.length !== count && !(chars.length === count + 1 && chars.at(-1)!.char === ' ')) return undefined;
  const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  if (!ctx) return undefined;

  const shapes = new Map<Element, string[]>();
  const glyphs = new Map<string, ReturnType<typeof traceText>>();
  for (let i = 0; i < count; i++) {
    const { el } = chars[i]!;
    let { char } = chars[i]!;
    if (!char.trim() || /[\udc00-\udfff]/.test(char)) continue;
    if (/[\ud800-\udbff]/.test(char)) char += chars[i + 1]?.char ?? '';
    const style = getComputedStyle(el);
    const size = parseFloat(style.fontSize);
    // Letters past the end of the path are not drawn.
    if (!size || style.visibility !== 'visible' || !text.getExtentOfChar(i).width) continue;
    if (style.textTransform === 'uppercase') char = char.toUpperCase();
    else if (style.textTransform === 'lowercase') char = char.toLowerCase();
    const font = `${style.fontStyle} ${style.fontWeight} ${EM}px ${style.fontFamily}`;
    const key = font + char;
    if (!glyphs.has(key)) glyphs.set(key, traceText(ctx, font, char));
    const loops = glyphs.get(key)?.loops;
    if (!loops) return undefined;
    const { x, y } = text.getStartPositionOfChar(i);
    const angle = text.getRotationOfChar(i) * Math.PI / 180;
    const cos = Math.cos(angle) * size / EM, sin = Math.sin(angle) * size / EM;
    const d = loops.map(loop => 'M' + loop.map(p =>
      `${(x + p.x * cos - p.y * sin).toFixed(3)} ${(y + p.x * sin + p.y * cos).toFixed(3)}`).join('L') + 'Z').join('');
    shapes.set(el, [...(shapes.get(el) ?? []), d]);
  }
  return [...shapes].map(([el, d]) => {
    const style = getComputedStyle(el);
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d.join(''));
    for (const key of ['fill', 'fill-opacity', 'stroke', 'stroke-width', 'stroke-opacity', 'opacity']) {
      const value = style.getPropertyValue(key);
      if (value && !(key === 'opacity' && el === text)) path.setAttribute(key, value.replace(/url\(\s*"?[^"#)]*#([^")]+)"?\s*\)/, 'url(#$1)'));
    }
    return path;
  });
}
