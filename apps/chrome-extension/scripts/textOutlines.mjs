import { createRequire } from 'node:module';
import opentype from 'opentype.js';

const require = createRequire(import.meta.url);

// Precompute normalized outlines at build time. No font downloads or font parser in Chrome.
export function textOutlines() {
  const id = 'virtual:figmafy-outlines';
  return {
    name: 'figmafy-outlines',
    resolveId(name) { if (name === id) return '\0' + name; },
    async load(name) {
      if (name !== '\0' + id) return;
      const { encodePathCommandsBlob } = await import('@open-pencil/fig/node-change');
      const faces = {};
      for (const weight of [400, 500, 600, 700]) {
        const font = opentype.loadSync(require.resolve('@fontsource/inter/files/inter-latin-' + weight + '-normal.woff'));
        const face = faces[weight] = {};
        for (const code of Object.keys(font.tables.cmap.glyphIndexMap)) {
          const char = String.fromCodePoint(Number(code));
          const glyph = font.charToGlyph(char);
          const commands = glyph.getPath(0, 0, font.unitsPerEm).commands;
          const bytes = encodePathCommandsBlob(commands.length ? commands : [{ type: 'Z' }], font.unitsPerEm);
          face[char] = { path: Buffer.from(bytes).toString('base64'), advance: glyph.advanceWidth / font.unitsPerEm };
        }
      }
      return 'export default ' + JSON.stringify(faces);
    },
  };
}
