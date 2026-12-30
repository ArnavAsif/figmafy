/**
 * Font names on the web carry the weight in many places: the CSS family
 * ("Inter-Bold"), the family record inside the font file ("Poppins Medium",
 * "Figtree Light" for a whole variable font) or a bundler's hashed alias
 * ("__Inter_a1b2c3"). Figma knows one family ("Inter") with a list of styles
 * ("Bold"), so any other spelling shows up there as a new, missing font.
 */

const WEIGHT_WORDS: ReadonlyArray<readonly [RegExp, number]> = [
  [/^(?:hairline|thin)$/, 100],
  [/^(?:extra|ultra)light$/, 200],
  [/^light$/, 300],
  [/^(?:regular|normal|roman)$/, 400],
  [/^medium$/, 500],
  [/^(?:semi|demi)bold$/, 600],
  [/^bold$/, 700],
  [/^(?:extra|ultra)bold$/, 800],
  [/^(?:black|heavy)$/, 900],
];

/** Families whose own name ends in a weight word. */
const WHOLE_NAMES = new Set([
  'arial black', 'archivo black', 'franklin gothic medium', 'franklin gothic heavy', 'yu gothic medium',
  'yu gothic light', 'copperplate gothic bold', 'copperplate gothic light', 'berlin sans fb demi bold',
]);

export interface FontNameParts {
  family: string;
  /** Weight named by the family, when it named one. */
  weight?: number;
  italic?: boolean;
}

function clean(name: string): string {
  return name.trim().replace(/^["']|["']$/g, '').trim();
}

/** The weight a style name stands for ("SemiBold Italic" is 600), or undefined for names such as "Condensed". */
export function parseStyleName(style: string): { weight: number; italic: boolean } | undefined {
  const words = clean(style).toLowerCase().replace(/[\s_-]+/g, '');
  const italic = /(?:italic|oblique)$/.test(words);
  const rest = words.replace(/(?:italic|oblique)$/, '');
  if (!rest) return italic ? { weight: 400, italic } : undefined;
  const weight = WEIGHT_WORDS.find(([re]) => re.test(rest))?.[1];
  return weight === undefined ? undefined : { weight, italic };
}

// Lazy first group, so "Inter Extra Bold" gives "Extra Bold" and not "Bold".
const SEPARATED = new RegExp('^(.*?[^\\s_-])[\\s_-]+((?:(?:extra|ultra|semi|demi)[\\s_-]*)?(?:light|bold)|' +
  'hairline|thin|regular|normal|roman|medium|black|heavy|italic|oblique)$', 'i');
// "InterBold", but not the "light" of "Highlight".
const CAMEL = /^(.*?[a-z0-9])((?:Extra|Ultra|Semi|Demi)?(?:Light|Bold)|Hairline|Thin|Regular|Medium|Black|Heavy|Italic|Oblique)$/;

/**
 * Splits a family into its base name and the weight written into it:
 * "Inter-SemiBold" is Inter 600, "__Inter_a1b2c3" is Inter, "Figtree Light" is
 * Figtree 300. "Arial Black" and "Archivo Black" are families of their own.
 */
export function splitFontName(name: string): FontNameParts {
  // next/font: __Family_Name_a1b2c3 and __Family_Name_Fallback_a1b2c3.
  let family = clean(name);
  const hashed = /^__(.+?)(?:_Fallback)?_[a-f0-9]{5,}$/i.exec(family);
  if (hashed) family = hashed[1]!.replace(/_/g, ' ');
  let weight: number | undefined;
  let italic: boolean | undefined;
  // "Inter Bold Italic" ends in two words, "Nunito ExtraLight SemiBold" too.
  for (let i = 0; i < 3 && !WHOLE_NAMES.has(family.toLowerCase().replace(/[_-]+/g, ' ')); i++) {
    const match = SEPARATED.exec(family) ?? CAMEL.exec(family);
    if (!match) break;
    const style = parseStyleName(match[2]!);
    if (!style) break;
    if (/^(?:italic|oblique)$/i.test(match[2]!)) italic = true;
    // The last weight is the face; one before it is a variable font's default.
    else weight ??= style.weight;
    family = match[1]!;
  }
  // Variable builds and optical sizes: "Inter Variable", "Inter var", "DM Sans 9pt".
  if (!/^segoe ui variable/i.test(family)) family = family.replace(/(?:[\s_-]+variable|(?<=[a-z])Variable|\s+var|\s+vf|\s+\d+pt)$/i, '') || family;
  return { family, ...(weight !== undefined && { weight }), ...(italic && { italic }) };
}

const JOINED = ['Thin', 'ExtraLight', 'Light', 'Regular', 'Medium', 'SemiBold', 'Bold', 'ExtraBold', 'Black'];

// Figma ships Inter 3, which writes these names with a space. Every other
// Google font joins them ("Poppins SemiBold"). Figma matches names exactly.
const SPACED: Readonly<Record<string, string>> = {
  ExtraLight: 'Extra Light', SemiBold: 'Semi Bold', ExtraBold: 'Extra Bold',
};

// Operating system fonts that only come in regular and bold.
const TWO_WEIGHTS = new Set([
  'arial', 'helvetica', 'georgia', 'times', 'times new roman', 'verdana', 'tahoma', 'trebuchet ms',
  'courier', 'courier new', 'calibri', 'cambria', 'consolas', 'candara', 'corbel', 'constantia',
]);

// Google fonts whose copy in Figma lacks some weights, as hundreds. Read from
// Figma Desktop in December 2026; a style it does not list is a missing font.
const LISTED_WEIGHTS: Readonly<Record<string, string>> = {
  'open sans': '34678', 'source sans pro': '234679', 'source sans 3': '23456789', nunito: '23456789',
  'nunito sans': '23456789', oswald: '234567', rubik: '3456789', 'ibm plex sans': '1234567', 'ibm plex mono': '1234567',
  manrope: '2345678', 'plus jakarta sans': '2345678', 'playfair display': '456789', 'pt sans': '47', 'pt serif': '47',
  ubuntu: '3457', mulish: '23456789', karla: '2345678', 'fira code': '34567', 'space grotesk': '3457', 'space mono': '47',
  'jetbrains mono': '1234578', quicksand: '34567', sora: '1234678', lora: '4567', 'libre baskerville': '4567',
  cabin: '4567', arimo: '47', 'josefin sans': '1234567', 'eb garamond': '45678', 'cormorant garamond': '34567',
  'bebas neue': '4',
};

/** Figma's name for the face of a family at a CSS weight. */
export function figmaStyleName(family: string, weight: number, italic: boolean): string {
  const key = clean(family).toLowerCase();
  const listed = LISTED_WEIGHTS[key];
  if (listed) weight = nearestWeight(weight, [...listed].map(w => ({ min: Number(w) * 100, max: Number(w) * 100 }))) ?? weight;
  let name = JOINED[Math.min(9, Math.max(1, Math.round(weight / 100))) - 1]!;
  if (key === 'inter') name = SPACED[name] ?? name;
  else if (key === 'arial black') name = 'Regular';
  else if (TWO_WEIGHTS.has(key)) name = weight >= 600 ? 'Bold' : 'Regular';
  else if (key === 'segoe ui') {
    name = weight >= 850 ? 'Black' : weight >= 650 ? 'Bold' : weight >= 550 ? 'Semibold' : weight <= 300 ? 'Light' : 'Regular';
  }
  return !italic ? name : name === 'Regular' ? 'Italic' : name + ' Italic';
}

export interface FaceRange {
  min: number;
  max: number;
}

/** CSS Fonts 4 weight matching: the closest declared weight, or undefined without faces. */
function nearestWeight(wanted: number, faces: readonly FaceRange[]): number | undefined {
  if (faces.some(f => wanted >= f.min && wanted <= f.max)) return wanted;
  const below = faces.filter(f => f.max < wanted).map(f => f.max).sort((a, b) => b - a);
  const above = faces.filter(f => f.min > wanted).map(f => f.min).sort((a, b) => a - b);
  if (wanted >= 400 && wanted <= 500) return above.find(w => w <= 500) ?? below[0] ?? above[0];
  return wanted < 400 ? below[0] ?? above[0] : above[0] ?? below[0];
}

/**
 * The weight the browser draws for a requested weight, given the faces the
 * page declares (CSS Fonts 4 matching): with only 400 and 700 loaded, 500 is
 * drawn at 400 and 600 at 700. Bold text without a bold face is emboldened by
 * the browser, so it keeps its CSS weight.
 */
export function renderedWeight(wanted: number, faces: readonly FaceRange[]): number {
  const drawn = nearestWeight(wanted, faces);
  if (drawn === undefined || (wanted >= 600 && drawn < 600)) return wanted;
  return drawn;
}
