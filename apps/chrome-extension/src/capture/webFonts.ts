import { casedText } from '../utils/textTokens.js';
import { create, type Font } from 'fontkit';
import { woff2Decode } from 'woff-lib/woff2/decode';
import { encodePathCommandsBlob } from '@open-pencil/fig/node-change';
import { uint8ArrayToBase64 } from '@web2figma/asset-manager';
import { isGenericFamily } from '@web2figma/converter';
import {
  figmaStyleName, parseStyleName, renderedWeight, splitFontName,
  type DesignNode, type FaceRange, type TypographyStyle, type Web2FigmaDocument,
} from '@web2figma/shared-schema';
import { collectDrawnText, drawText } from './drawnText.js';
import { FIGMA_FONTS, INTER_FALLBACK_FACE, figmaFamily } from '../utils/fontFallback.js';

type Face = { family: string; min: number; max: number; italic: boolean };
type FontRequest = {
  sample: TypographyStyle;
  styles: Set<TypographyStyle>;
  chars: Set<string>;
  /** The weight the browser draws, which differs from CSS when that face is not declared. */
  weight: number;
};
type GlyphMap = NonNullable<Web2FigmaDocument['fontOutlines']>[string];

function normalize(family: string) {
  return family.trim().replace(/^["']|["']$/g, '').toLowerCase();
}

// FontFaceSet.check can succeed for an unknown local family. A missing family
// leaves the text width dependent on which generic font comes after it.
function createStackMatcher() {
  let canvas: CanvasRenderingContext2D | null | undefined;
  const loaded = new Set(Array.from(document.fonts ?? [])
    .filter(face => face.status === 'loaded').map(face => normalize(face.family)));
  return (t: TypographyStyle, text: string) => {
    if (!document.fonts?.check || !t.fontFallbacks.some(f => !isGenericFamily(f))) return;
    const sample = Array.from(text.trim().slice(0, 48)).slice(0, 24).join('');
    if (!sample) return;
    if (canvas === undefined) canvas = document.createElement('canvas').getContext('2d');
    const ctx = canvas;
    if (!ctx) return;
    const prefix = (t.fontStyle === 'ITALIC' ? 'italic ' : '') + t.fontWeight + ' 48px ';
    const width = (family: string) => {
      ctx.font = prefix + family;
      return ctx.measureText(sample).width;
    };
    const mono = width('monospace');
    const serif = width('serif');
    if (mono === serif) return;
    const stack = [t.fontFamily, ...t.fontFallbacks];
    for (const family of stack) {
      if (isGenericFamily(family)) continue;
      const name = JSON.stringify(family);
      // Duplicate @font-face rules can make check() return false even for a
      // rendered face. Measure loaded families before trying the next name.
      try {
        if (!loaded.has(normalize(family)) && !document.fonts.check(prefix + name, sample)) continue;
      } catch { return; }
      const a = width(name + ', monospace');
      const b = width(name + ', serif');
      if (a === mono && b === serif) continue;
      // Mixed glyph coverage is ambiguous. Keep the declared family.
      if (a === b && family !== t.fontFamily) {
        t.fontFamily = family;
        t.fontFallbacks = stack.filter(f => f !== family);
      }
      return;
    }
  };
}

function collectText(root: DesignNode) {
  const requests = new Map<string, FontRequest>();
  const matchStack = createStackMatcher();
  function add(t: TypographyStyle | undefined, text: string) {
    if (!t) return;
    const value = casedText(text, t.textTransform);
    matchStack(t, value);
    const key = JSON.stringify([normalize(t.fontFamily), t.fontWeight, t.fontStyle, t.fontVariationSettings]);
    const request = requests.get(key) ?? { sample: t, styles: new Set<TypographyStyle>(), chars: new Set<string>(), weight: t.fontWeight };
    request.styles.add(t);
    for (const char of value) {
      if (request.chars.size >= 512) break;
      request.chars.add(/\s/.test(char) ? ' ' : char);
    }
    requests.set(key, request);
  }
  function visit(node: DesignNode) {
    if (node.type === 'TEXT' && node.text) {
      add(node.typography, node.text);
      for (const run of node.textRuns ?? []) add(run.typography, node.text.slice(run.start, run.end));
    }
    node.children.forEach(visit);
  }
  visit(root);
  return requests;
}

export type TextFetcher = (url: string) => Promise<string | undefined>;

function weights(value: string | undefined): [number, number] {
  const [min, max] = (value || 'normal').trim().split(/\s+/).map(w => w === 'bold' ? 700 : Number(w) || 400);
  return [min!, max ?? min!];
}

/** The font files of an @font-face source, without formats Chrome skips. */
function fontUrls(src: string, base: string): string[] {
  return [...src.matchAll(/url\(\s*["']?([^"')]+)/gi)].flatMap(match => {
    try {
      const url = new URL(match[1]!, base).href;
      return /\.(eot|svg)([?#]|$)/i.test(url) ? [] : [url];
    } catch { return []; }
  });
}

/** Code point ranges of a unicode-range; an empty list means every character. */
function ranges(value: string | undefined): Array<[number, number]> {
  return (value ?? '').split(',').flatMap((part): Array<[number, number]> => {
    const match = /U\+([0-9a-f?]+)(?:-([0-9a-f]+))?/i.exec(part);
    if (!match) return [];
    const from = parseInt(match[1]!.replace(/\?/g, '0'), 16);
    return [[from, match[2] ? parseInt(match[2], 16) : parseInt(match[1]!.replace(/\?/g, 'f'), 16)]];
  }).filter(([from, to]) => from > 0 || to < 0x10ffff);
}

function coversLatin(range: string | undefined): boolean {
  const list = ranges(range);
  return !list.length || list.some(([from, to]) => from <= 0x61 && to >= 0x61);
}

/** Tells whether the browser downloaded the file of a face, by the face's descriptors. */
function loadedFaces() {
  const key = (family: string, weight: string | undefined, style: string | undefined, range: string | undefined) =>
    [normalize(family), weights(weight).join('-'), /italic|oblique/.test(style ?? ''), ranges(range).map(r => r.join('-')).join()].join('|');
  const loaded = new Set(Array.from(document.fonts ?? []).filter(face => face.status === 'loaded')
    .map(face => key(face.family, face.weight, face.style, face.unicodeRange)));
  return (family: string, weight?: string, style?: string, range?: string) => loaded.has(key(family, weight, style, range));
}

interface SheetFace { family: string; weight: string; style: string; range: string; urls: string[] }

/** The @font-face rules in the text of a stylesheet whose rules the browser hides. */
async function stylesheetFaces(href: string, signal: AbortSignal, fetchText?: TextFetcher, depth = 0): Promise<SheetFace[]> {
  let css: string | undefined;
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(4000)]);
  try {
    const response = await fetch(href, { signal: timeout, credentials: 'omit' });
    if (response.ok) css = await response.text();
  } catch { /* The server does not allow other sites to read it. */ }
  if (css === undefined && !signal.aborted) css = await fetchText?.(href).catch(() => undefined);
  if (!css || css.length > 8_000_000) return [];
  css = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const faces = [...css.matchAll(/@font-face\s*\{([^}]*)\}/gi)].map(([, body]) => {
    const value = (name: string) => new RegExp('(?:^|[;\\s])' + name + '\\s*:\\s*([^;]+)', 'i').exec(body!)?.[1]?.trim() ?? '';
    const src = [...body!.matchAll(/(?:^|[;\s])src\s*:\s*((?:url\([^)]*\)|[^;])+)/gi)].map(m => m[1]).join(',');
    return { family: value('font-family').replace(/^["']|["']$/g, ''), weight: value('font-weight'), style: value('font-style'),
      range: value('unicode-range'), urls: fontUrls(src, href) };
  });
  if (depth < 2) {
    const imports = [...css.matchAll(/@import\s+(?:url\(\s*)?["']?([^"')\s;]+)/gi)].slice(0, 6);
    for (const [, url] of imports) {
      try { faces.push(...await stylesheetFaces(new URL(url!, href).href, signal, fetchText, depth + 1)); } catch { /* Invalid URL. */ }
    }
  }
  return faces;
}

// Only consider font resources already requested by the browser. CSS aliases
// provide the link from a hashed file URL to its family, style and weight.
async function sources(signal: AbortSignal, fetchText?: TextFetcher) {
  const urls = new Set(performance.getEntriesByType('resource').map(entry => entry.name));
  const isLoaded = loadedFaces();
  const latin = new Set<string>();
  const hidden = new Set<string>();
  const rules = new Map<string, Face[]>();
  const visited = new Set<CSSStyleSheet>();
  function scan(list: CSSRuleList, base: string) {
    for (const rule of list) {
      if (rule instanceof CSSFontFaceRule) {
        const style = rule.style;
        const [min, max] = weights(style.fontWeight);
        const files = fontUrls(style.getPropertyValue('src'), base);
        // The browser's list of requests holds 250 entries. A font past those
        // is still known from its loaded face.
        const range = style.getPropertyValue('unicode-range');
        if (!files.some(url => urls.has(url)) && files[0] && isLoaded(style.fontFamily, style.fontWeight, style.fontStyle, range)) urls.add(files[0]);
        for (const url of files) {
          if (coversLatin(range)) latin.add(url);
          // Icon fonts (rating stars) are often inlined as data: URIs, which
          // never appear as network requests.
          const inline = /^data:/i.test(url) && url.length < 6_000_000;
          if (!inline && (!urls.has(url) || !/^https?:/i.test(url))) continue;
          const entries = rules.get(url) ?? [];
          entries.push({ family: normalize(style.fontFamily), min, max,
            italic: /italic|oblique/.test(style.fontStyle) });
          rules.set(url, entries);
        }
      } else if (rule instanceof CSSImportRule && rule.styleSheet) visit(rule.styleSheet);
      else if (rule instanceof CSSGroupingRule) scan(rule.cssRules, base);
    }
  }
  function visit(sheet: CSSStyleSheet) {
    if (visited.has(sheet) || sheet.disabled) return;
    visited.add(sheet);
    try { scan(sheet.cssRules, sheet.href || document.baseURI); } catch { if (sheet.href) hidden.add(sheet.href); }
  }
  for (const sheet of [...document.styleSheets, ...(document.adoptedStyleSheets ?? [])]) visit(sheet);
  // The browser hides the rules of another site's stylesheet (Google Fonts, a
  // CDN) and the font files it requested. Read the stylesheet itself instead.
  await Promise.all([...hidden].slice(0, 12).map(async href => {
    for (const face of await stylesheetFaces(href, signal, fetchText)) {
      if (!isLoaded(face.family, face.weight, face.style, face.range)) continue;
      const url = face.urls.find(u => urls.has(u)) ?? face.urls[0];
      if (!url || !/^https?:/i.test(url)) continue;
      const [min, max] = weights(face.weight);
      const entries = rules.get(url) ?? [];
      entries.push({ family: normalize(face.family), min, max, italic: /italic|oblique/.test(face.style) });
      rules.set(url, entries);
      if (coversLatin(face.range)) latin.add(url);
    }
  }));
  // A cross-origin stylesheet may hide its rules while the font itself is CORS accessible.
  for (const url of urls) {
    if (/^https?:.*\.(woff2?|otf|ttf)(?:[?#]|$)/i.test(url) && !rules.has(url)) rules.set(url, []);
  }
  // Chinese and Japanese fonts come in a hundred files. Latin ones go first.
  return [...rules].sort(([a], [b]) => Number(latin.has(b)) - Number(latin.has(a)));
}

/** How far browsers lean upright letters when a font has no italic (`font-synthesis`). */
const LEAN = 0.25;

function outline(font: Font, char: string, lean = 0) {
  const code = char.codePointAt(0)!;
  if (!font.hasGlyphForCodePoint(code)) return;
  const glyph = font.glyphForCodePoint(code);
  // Fontkit paths use a Y-up baseline. The encoder expects screen coordinates.
  const commands = glyph.path.commands.map(({ command, args }) => {
    const [a, b, c, d, e, f] = args.map((v, i) => i % 2 ? v : v + lean * args[i + 1]!);
    switch (command) {
      case 'moveTo': return { type: 'M', x: a, y: -b! };
      case 'lineTo': return { type: 'L', x: a, y: -b! };
      case 'quadraticCurveTo': return { type: 'Q', x1: a, y1: -b!, x: c, y: -d! };
      case 'bezierCurveTo': return { type: 'C', x1: a, y1: -b!, x2: c, y2: -d!, x: e, y: -f! };
      case 'closePath': return { type: 'Z' };
    }
  });
  if (!commands.length && char !== ' ') return;
  const bytes = encodePathCommandsBlob(commands.length ? commands : [{ type: 'Z' }], font.unitsPerEm);
  return { path: uint8ArrayToBase64(bytes), advance: glyph.advanceWidth / font.unitsPerEm };
}

/** Weights the page declares per family and slant. Also known for cross-origin stylesheets. */
function declaredFaces() {
  const faces = new Map<string, FaceRange[]>();
  for (const face of Array.from(document.fonts ?? [])) {
    if (!face.weight) continue;
    const [min, max] = face.weight.split(/\s+/).map(w => w === 'bold' ? 700 : Number(w) || 400);
    const key = normalize(face.family) + (/italic|oblique/.test(face.style) ? '/italic' : '');
    const ranges = faces.get(key) ?? [];
    ranges.push({ min: min!, max: max ?? min! });
    faces.set(key, ranges);
  }
  return (t: TypographyStyle) => {
    const key = normalize(t.fontFamily);
    // The browser slants the upright face when there is no italic one.
    return (t.fontStyle === 'ITALIC' ? faces.get(key + '/italic') : undefined) ?? faces.get(key) ?? [];
  };
}

function variation(font: Font, t: TypographyStyle, weight: number) {
  const axes = font.variationAxes;
  const values: Record<string, number> = {};
  if (axes.wght) values.wght = weight;
  if (axes.ital) values.ital = t.fontStyle === 'ITALIC' ? 1 : 0;
  for (const match of (t.fontVariationSettings ?? '').matchAll(/["'](\w{4})["']\s+(-?[\d.]+)/g)) {
    if (axes[match[1]!]) values[match[1]!] = Number(match[2]);
  }
  return Object.keys(values).length ? font.getVariation(values) : font;
}

function decodeDataUrl(url: string): Uint8Array | undefined {
  const comma = url.indexOf(',');
  if (comma < 0) return undefined;
  const meta = url.slice(5, comma);
  const body = url.slice(comma + 1);
  if (!/;base64$/i.test(meta)) return new TextEncoder().encode(decodeURIComponent(body));
  const binary = atob(body.replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function load(url: string, signal: AbortSignal) {
  const limit = 4 * 1024 * 1024;
  let bytes: Uint8Array;
  if (/^data:/i.test(url)) {
    const decoded = decodeDataUrl(url);
    if (!decoded) return;
    bytes = decoded;
  } else {
    const response = await fetch(url, { signal, credentials: 'omit', cache: 'force-cache' });
    if (!response.ok || Number(response.headers.get('content-length')) > limit) return;
    bytes = new Uint8Array(await response.arrayBuffer());
  }
  if (!bytes.length || bytes.length > limit) return;
  // fontkit accepts Uint8Array in browsers, its Node typings require Buffer.
  const original = create(bytes as Buffer);
  if ('fonts' in original || !original.unitsPerEm || !original.familyName) return;
  let font = original;
  // fontkit's getVariation reads an SFNT directory. A decoded WOFF2 table
  // stream has no such directory, even when the base face is readable.
  if (original.type === 'WOFF2' && Object.keys(original.variationAxes).length) {
    const sfntSize = new DataView(bytes.buffer).getUint32(16);
    if (sfntSize <= 16 * 1024 * 1024) {
      try {
        const sfnt = create(await woff2Decode(bytes) as Buffer);
        if (!('fonts' in sfnt) && sfnt.unitsPerEm && sfnt.familyName) font = sfnt;
      } catch { /* Keep the original face if reconstruction fails. */ }
    }
  }
  // Decode the optional tables here, inside the per-resource error boundary.
  const variable = Boolean(font.variationAxes.wght);
  const preferred = font.getName('preferredFamily', 'en') || font.familyName;
  const subfamily = font.getName('preferredSubfamily', 'en') || font.subfamilyName;
  // Some foundries put a localized weight in the desktop family name and
  // expose the same word as a typographic subfamily. Keep that full family
  // and let the numeric CSS weight supply the standard Figma style.
  const separateFace = !variable && normalize(font.familyName) === normalize(preferred + ' ' + subfamily) &&
    !/^(?:(?:extra|ultra|semi|demi)?\s*(?:light|bold|black)|thin|regular|normal|medium|heavy)(?: italic)?$/i.test(subfamily);
  const postscript = font.postscriptName;
  // Weights are often part of the family record: Google's Poppins Medium file
  // is the family "Poppins Medium", its variable Figtree is "Figtree Light".
  const parts = splitFontName(preferred);
  const drawn = parseStyleName(subfamily)?.weight;
  const named = parts.weight !== undefined && (variable || (drawn !== undefined && drawn !== 400) ||
    font['OS/2']?.usWeightClass === parts.weight || parseStyleName(postscript?.split('-')[1] ?? '')?.weight === parts.weight);
  const base = named || parts.weight === undefined ? parts.family : preferred;
  const family = separateFace ? font.familyName : base;
  // "Regular" says little: many converted bold files keep it.
  const weight = variable || separateFace ? undefined
    : drawn !== undefined && drawn !== 400 ? drawn : named ? parts.weight : undefined;
  // Only a name Figma cannot derive from the weight ("Condensed", "L Regular").
  // Sites also wipe the records down to one control character.
  const style = separateFace || variable || parseStyleName(subfamily) || !readable(subfamily) ? undefined : subfamily;
  return { font, bytes, family, stem: parts.family, preferred: separateFace ? preferred : base, style, weight, variable,
    postscript, cssName: !readable(family) };
}

/** Whether a font file's name record holds an actual name. */
function readable(name: string) {
  return /[\p{L}\p{N}]/u.test(name);
}

// Compares names without case, spaces, dashes or underscores ("Source Code Pro"
// and "SourceCodePro" name the same family).
function loose(family: string) {
  return normalize(family).replace(/[\s_-]+/g, '');
}

let probes = 0;

/**
 * Finds the CSS families this font file renders when the page's stylesheets
 * are cross-origin and the file's own name differs from the CSS name (Stripe
 * serves "sohne-var" from a file named "Copyright Klim Type Foundry"). The file
 * is loaded under a private name and measured against each family: identical
 * advance widths for the same text mean the browser drew that family with it.
 */
async function probeFamilies(bytes: Uint8Array, variable: boolean, italic: boolean, weight: number,
  requests: FontRequest[]): Promise<Set<string>> {
  const found = new Set<string>();
  if (typeof FontFace === 'undefined' || !document.fonts || !requests.length) return found;
  const name = `figmafy-probe-${++probes}`;
  const face = new FontFace(name, bytes.slice().buffer, {
    weight: variable ? '1 1000' : String(weight), style: italic ? 'italic' : 'normal',
  });
  try {
    await face.load();
    document.fonts.add(face);
    const ctx = document.createElement('canvas').getContext('2d');
    if (!ctx) return found;
    for (const request of requests) {
      const t = request.sample;
      if (found.has(normalize(t.fontFamily))) continue;
      const sample = ([...request.chars].join('').trim() + 'Hamburgefonstiv 0123').slice(0, 40);
      const prefix = (t.fontStyle === 'ITALIC' ? 'italic ' : '') + t.fontWeight + ' 48px ';
      const width = (family: string) => {
        ctx.font = prefix + JSON.stringify(family) + ', monospace';
        return ctx.measureText(sample).width;
      };
      const probe = width(name);
      ctx.font = prefix + 'monospace';
      if (Math.abs(probe - ctx.measureText(sample).width) < 0.01) continue;
      if (Math.abs(probe - width(t.fontFamily)) < 0.05) found.add(normalize(t.fontFamily));
    }
  } catch { /* Fonts the browser rejects cannot be matched this way. */ } finally {
    document.fonts.delete(face);
  }
  return found;
}


/**
 * Text in a font Figma may lack gets cached Inter outlines, so it stays
 * visible after a paste. This covers page web fonts and system fonts that only
 * one platform ships (Segoe UI, Avenir, SF Pro, Helvetica Neue).
 */
export function needsFallbackOutlines(family: string, webFamilies: ReadonlySet<string>): boolean {
  const name = normalize(family);
  if (!name || isGenericFamily(name)) return false;
  return webFamilies.has(name) || !FIGMA_FONTS.has(name);
}

export async function captureWebFonts(doc: Web2FigmaDocument, signal: AbortSignal, fetchText?: TextFetcher) {
  if (typeof CSSFontFaceRule === 'undefined' || !performance.getEntriesByType) return;
  const requests = collectText(doc.root);
  if (!requests.size) return;
  const drawn = collectDrawnText(doc.root);
  // Families the page itself loaded. Figma rarely has these installed.
  const webFamilies = new Set(Array.from(document.fonts ?? [])
    .filter(face => face.status === 'loaded').map(face => normalize(face.family)));
  const facesOf = declaredFaces();
  for (const request of requests.values()) request.weight = renderedWeight(request.sample.fontWeight, facesOf(request.sample));
  const matched = new Set<FontRequest>();
  try {
    await matchWebFonts(doc, signal, requests, matched, fetchText);
  } finally {
    for (const request of requests.values()) {
      const fallback = needsFallbackOutlines(request.sample.fontFamily, webFamilies);
      for (const item of request.styles) {
        if (!matched.has(request)) {
          // No readable file: the CSS name is all there is ("Inter-Bold", "__Inter_a1b2c3").
          const css = splitFontName(item.fontFamily);
          rename(item, figmaFamily(css.family));
          item.fontWeight = keepsBold(item.fontWeight, css.weight) ? item.fontWeight : css.weight ?? request.weight;
          if (css.italic) item.fontStyle = 'ITALIC';
        }
        if (fallback) item.fontFaceId ??= INTER_FALLBACK_FACE;
      }
    }
    try { await drawText(doc, drawn, signal); } catch { /* The text keeps its Inter outlines. */ }
    doc.metadata.fontsDetected = [...new Set([...requests.values()].map(r => r.sample.fontFamily))];
  }
}

/** Bold text on a lighter face is emboldened by the browser, so it stays bold. */
function keepsBold(css: number, face: number | undefined) {
  return css >= 600 && face !== undefined && face < 600;
}

function rename(item: TypographyStyle, family: string, ...alternatives: string[]) {
  if (!family || family === item.fontFamily) return;
  item.fontFallbacks = [...new Set([...alternatives, item.fontFamily, ...item.fontFallbacks])].filter(f => f !== family);
  item.fontFamily = family;
}

async function matchWebFonts(doc: Web2FigmaDocument, signal: AbortSignal, requests: Map<string, FontRequest>,
  matched: Set<FontRequest>, fetchText?: TextFetcher) {
  const names = () => [...new Set([...requests.values()].map(r => r.sample.fontFamily))];
  const families = new Set(names().map(normalize));
  const entries = (await sources(signal, fetchText))
    .filter(([, faces]) => !faces.length || faces.some(f => families.has(f.family))).slice(0, 32);
  if (!entries.length) return;
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(4000)]);
  type Source = NonNullable<Awaited<ReturnType<typeof load>>>;
  const matches = new Map<FontRequest, { distance: number; fonts: Source[] }>();
  for (let i = 0; i < entries.length && !timeout.aborted; i += 4) {
    await Promise.all(entries.slice(i, i + 4).map(async ([url, faces]) => {
      try {
        const source = await load(url, timeout);
        if (!source) return;
        const { font } = source;
        if (!faces.length) {
          const weight = font['OS/2']?.usWeightClass || 400;
          const range = { min: font.variationAxes.wght?.min ?? weight, max: font.variationAxes.wght?.max ?? weight };
          const italic = Boolean(font.italicAngle);
          const byName = names().filter(f => [source.preferred, source.family, source.stem].some(n => loose(n) === loose(f)));
          const families = byName.length ? new Set(byName.map(normalize))
            : await probeFamilies(source.bytes, source.variable, italic, weight,
              [...requests.values()].filter(r => !matches.has(r) && !isGenericFamily(r.sample.fontFamily)));
          // Keep the CSS name for the layer when the file's name differs.
          source.cssName ||= families.size > 0;
          if (!families.size) families.add(normalize(source.preferred));
          for (const family of families) faces.push({ family, ...range, italic });
        }
        for (const request of requests.values()) {
          const t = request.sample;
          for (const face of faces) {
            if (face.family !== normalize(t.fontFamily)) continue;
            const distance = Math.max(face.min - request.weight, request.weight - face.max, 0)
              + (face.italic === (t.fontStyle === 'ITALIC') ? 0 : 1000);
            const best = matches.get(request);
            if (!best || distance < best.distance) matches.set(request, { distance, fonts: [source] });
            else if (distance === best.distance) best.fonts.push(source);
          }
        }
      } catch { /* An unavailable or unsupported font must not interrupt capture. */ }
    }));
  }
  let index = 0;
  let remaining = 4 * 1024 * 1024;
  for (const [request, match] of matches) {
    if (signal.aborted) return;
    const t = request.sample;
    const glyphs: GlyphMap = {};
    const id = 'face-' + index++;
    for (const source of match.fonts) {
      try {
        const font = source.font.type === 'WOFF2' ? source.font : variation(source.font, t, request.weight);
        const flags = font['OS/2']?.fsType;
        if (flags?.noEmbedding || flags?.bitmapOnly || flags?.noSubsetting) continue;
        for (const char of request.chars) {
          if (glyphs[char] || remaining <= 0) continue;
          const glyph = outline(font, char, t.fontStyle === 'ITALIC' && match.distance >= 1000 ? LEAN : 0);
          if (!glyph) continue;
          remaining -= glyph.path.length;
          glyphs[char] = glyph;
        }
      } catch { /* A broken subset can still have usable naming records. */ }
    }
    const source = match.fonts[0]!;
    const hasGlyphs = Object.keys(glyphs).length > 0;
    if (hasGlyphs) (doc.fontOutlines ??= {})[id] = glyphs;
    matched.add(request);
    const css = splitFontName(t.fontFamily);
    css.family = figmaFamily(css.family);
    // The page's own name wins when it is a font Figma ships or the file has
    // no better one. Otherwise the CSS name is an alias for the file's family.
    const family = FIGMA_FONTS.has(normalize(css.family)) || source.cssName ? css.family
      : loose(css.family) === loose(source.stem) ? source.stem : source.family;
    // Trust the file's weight only for the face the browser picked.
    const named = source.variable || match.distance % 1000 !== 0 ? undefined : source.weight ?? css.weight;
    const weight = named === undefined ? request.weight : keepsBold(t.fontWeight, named) ? t.fontWeight : named;
    const styleName = figmaStyleName('', weight, t.fontStyle === 'ITALIC');
    for (const item of request.styles) {
      rename(item, family, ...(readable(source.preferred) ? [source.preferred] : []));
      item.fontWeight = weight;
      if (source.style) item.fontStyleName = source.style;
      if (!source.variable && (source.style || loose(source.postscript ?? '') === loose(family + styleName))) {
        item.fontPostscript = source.postscript;
      }
      if (hasGlyphs) item.fontFaceId = id;
    }
  }
}
