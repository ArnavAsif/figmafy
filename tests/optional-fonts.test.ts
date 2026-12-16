import { expect, it, vi } from 'vitest';
import { activateOptionalFonts } from '../apps/chrome-extension/src/capture/captureState.js';

it('temporarily activates downloaded optional fonts without loading unused weights', async () => {
  class Face {
    status = 'unloaded';
    display = 'optional';
    weight = '500';
    style = 'normal';
    unicodeRange = 'U+0-10FFFF';
    constructor(public family: string, public src: string, descriptors?: FontFaceDescriptors) {
      Object.assign(this, descriptors);
    }
    async load() { this.status = 'loaded'; }
  }
  class Rule {
    constructor(public weight: string) {}
    get style() {
      return {
        fontFamily: 'Inter', fontWeight: this.weight,
        getPropertyValue: (key: string) => key === 'src' ? 'url("https://example.org/inter.woff2")'
          : key === 'font-display' ? 'optional' : '',
      };
    }
  }
  const original = new Face('Inter', '');
  await original.load();
  const fonts = new Set([original]);
  vi.stubGlobal('FontFace', Face);
  vi.stubGlobal('CSSFontFaceRule', Rule);
  vi.stubGlobal('document', { fonts, styleSheets: [{ cssRules: [new Rule('500'), new Rule('700')] }] });
  try {
    const restore = await activateOptionalFonts();
    expect([...fonts]).toEqual([original, expect.objectContaining({ display: 'swap', weight: '500' })]);
    restore();
    expect([...fonts]).toEqual([original]);
    expect(original.display).toBe('optional');
  } finally {
    vi.unstubAllGlobals();
  }
});
