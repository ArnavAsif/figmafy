import { splitFontName } from '@web2figma/shared-schema';

/**
 * fontFaceId for text in a page web font whose outlines could not be read.
 * The paste export draws it with the bundled Inter outlines so it stays
 * visible in Figma, while the layer keeps the website's font name.
 */
export const INTER_FALLBACK_FACE = 'inter-fallback';

// Fonts every Figma has: its Google Fonts library. Operating system fonts (Arial, Helvetica,
// Georgia...) are not on this list: Figma only has them where they are
// installed and its font helper runs, and pasted text in a missing font is
// invisible without cached glyphs.
export const FIGMA_FONTS = new Set([
  'inter', 'roboto', 'open sans', 'lato', 'montserrat', 'poppins', 'noto sans', 'source sans pro',
  'source sans 3', 'source code pro', 'nunito', 'nunito sans', 'raleway', 'oswald', 'work sans', 'dm sans', 'rubik',
  'ibm plex sans', 'ibm plex mono', 'manrope', 'plus jakarta sans', 'roboto mono', 'roboto slab',
  'roboto condensed', 'merriweather', 'playfair display', 'pt sans', 'pt serif', 'ubuntu', 'mulish',
  'karla', 'fira sans', 'fira code', 'outfit', 'lexend', 'space grotesk', 'space mono', 'jetbrains mono',
  'barlow', 'quicksand', 'archivo', 'figtree', 'sora', 'urbanist', 'lora', 'libre baskerville', 'cabin',
  'arimo', 'heebo', 'josefin sans', 'noto serif', 'eb garamond', 'cormorant garamond', 'bebas neue',
]);

// Google fonts for other scripts, spelled as Figma lists them.
const SCRIPT_FAMILIES = [
  'Hind Siliguri', 'Baloo Da 2', 'Noto Serif Bengali', 'Noto Sans Bengali', 'Tiro Bangla', 'Anek Bangla', 'Galada', 'Atma', 'Mina',
  'Hind', 'Mukta', 'Baloo 2', 'Poppins', 'Noto Sans Devanagari', 'Noto Serif Devanagari', 'Tiro Devanagari Hindi', 'Rajdhani',
  'Cairo', 'Tajawal', 'Almarai', 'Amiri', 'IBM Plex Sans Arabic', 'Noto Kufi Arabic', 'Noto Naskh Arabic', 'Noto Sans Arabic',
  'Readex Pro', 'El Messiri', 'Changa', 'Lalezar', 'Vazirmatn', 'Markazi Text',
  'Heebo', 'Assistant', 'Rubik', 'Noto Sans Hebrew', 'Frank Ruhl Libre', 'Secular One',
  'Kanit', 'Prompt', 'Sarabun', 'Mitr', 'Noto Sans Thai', 'IBM Plex Sans Thai',
  'Noto Sans JP', 'Noto Serif JP', 'Zen Kaku Gothic New', 'M PLUS Rounded 1c', 'M PLUS 1p', 'Kosugi Maru', 'Sawarabi Gothic',
  'Noto Sans KR', 'Noto Serif KR', 'Nanum Gothic', 'Nanum Myeongjo', 'IBM Plex Sans KR', 'Gothic A1',
  'Noto Sans SC', 'Noto Serif SC', 'Noto Sans TC', 'Noto Serif TC', 'Noto Sans HK',
];

/** The Figma name of a page font for a non-Latin script, or undefined when Figma does not serve it. */
export function scriptFontFamily(family: string): string | undefined {
  const plain = (name: string) => name.toLowerCase().replace(/[\s_-]+/g, '');
  const wanted = plain(splitFontName(family).family);
  return SCRIPT_FAMILIES.find(name => plain(name) === wanted);
}

/** "SourceCodePro" and "DMSans" are the Google fonts "Source Code Pro" and "DM Sans"; other names stay as they are. */
export function figmaFamily(family: string): string {
  const spaced = family.replace(/([a-z0-9])(?=[A-Z])|([A-Z])(?=[A-Z][a-z])/g, '$& ').replace(/^Jet Brains/, 'JetBrains');
  return FIGMA_FONTS.has(spaced.toLowerCase()) ? spaced : family;
}
