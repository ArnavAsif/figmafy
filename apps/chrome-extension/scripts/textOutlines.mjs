import { createRequire } from 'node:module';
import opentype from 'opentype.js';

const require = createRequire(import.meta.url);

// Symbols web fonts often lack; Chrome borrows them from a system font, which
// a paste cannot do. Drawn in a 1000-unit em, y down, baseline at 0.
const ring = (n, cx, cy, r, inner = r) => Array.from({ length: n }, (_, i) => {
  const a = (i / n) * 2 * Math.PI - Math.PI / 2, d = i % 2 ? inner : r;
  return [cx + d * Math.cos(a), cy + d * Math.sin(a)];
});
const star = (r) => ring(10, 417, -345, r, r * 0.4);
const cross = (w) => {
  const s = [[0, -w], [300 - w, -300], [300, w - 300], [w, 0], [300, 300 - w], [300 - w, 300],
    [0, w], [w - 300, 300], [-300, 300 - w], [-w, 0], [-300, w - 300], [w - 300, -300]];
  return s.map(([x, y]) => [x + 400, y - 345]);
};
const check = (w) => [[90, -330], [90 + w, -330 - w], [310, -110 - w], [650, -640], [650 + w, -640 + w], [310, w - 80]];
const rightArrow = [[80, -310], [745, -310], [520, -535], [590, -605],
  [935, -260], [590, 85], [520, 15], [745, -210], [80, -210]];
const symbols = {
  '→': [1, rightArrow], '←': [1, rightArrow.map(([x, y]) => [1000 - x, y])],
  '★': [0.834, star(410)], '☆': [0.834, star(410), star(320).reverse()],
  '✓': [0.8, check(50)], '✔': [0.8, check(80)], '✕': [0.8, cross(45)], '✖': [0.8, cross(90)],
  '●': [0.8, ring(48, 400, -345, 300)], '■': [0.8, [[110, -635], [690, -635], [690, -55], [110, -55]]],
  '▶': [0.8, [[120, -645], [700, -345], [120, -45]]], '◀': [0.8, [[680, -645], [680, -45], [100, -345]]],
  '▲': [0.8, [[400, -640], [700, -80], [100, -80]]], '▼': [0.8, [[100, -610], [700, -610], [400, -50]]],
};

// Precompute the bundled Inter outlines for captures without a readable Inter file.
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
        for (const [char, [advance, ...shapes]] of Object.entries(symbols)) {
          if (face[char]) continue;
          const commands = shapes.flatMap(points =>
            [...points.map(([x, y], i) => ({ type: i ? 'L' : 'M', x, y })), { type: 'Z' }]);
          face[char] = { path: Buffer.from(encodePathCommandsBlob(commands, 1000)).toString('base64'), advance };
        }
      }
      return 'export default ' + JSON.stringify(faces);
    },
  };
}
