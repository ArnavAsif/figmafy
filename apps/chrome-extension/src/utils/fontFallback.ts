/**
 * fontFaceId for text in a page web font whose outlines could not be read.
 * The paste export draws it with the bundled Inter outlines so it stays
 * visible in Figma, while the layer keeps the website's font name.
 */
export const INTER_FALLBACK_FACE = 'inter-fallback';

// Fonts every Figma has: its Google Fonts library. Their text is left for
// Figma to draw with the real font. Operating system fonts (Arial, Helvetica,
// Georgia...) are not on this list: Figma only has them where they are
// installed and its font helper runs, and pasted text in a missing font is
// invisible without cached glyphs.
export const FIGMA_FONTS = new Set([
  'inter', 'roboto', 'open sans', 'lato', 'montserrat', 'poppins', 'noto sans', 'source sans pro',
  'source sans 3', 'nunito', 'nunito sans', 'raleway', 'oswald', 'work sans', 'dm sans', 'rubik',
  'ibm plex sans', 'ibm plex mono', 'manrope', 'plus jakarta sans', 'roboto mono', 'roboto slab',
  'roboto condensed', 'merriweather', 'playfair display', 'pt sans', 'pt serif', 'ubuntu', 'mulish',
  'karla', 'fira sans', 'fira code', 'outfit', 'lexend', 'space grotesk', 'space mono', 'jetbrains mono',
  'barlow', 'quicksand', 'archivo', 'figtree', 'sora', 'urbanist', 'lora', 'libre baskerville', 'cabin',
  'arimo', 'heebo', 'josefin sans', 'noto serif', 'eb garamond', 'cormorant garamond', 'bebas neue',
]);

