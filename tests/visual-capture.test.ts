import { describe, expect, it } from 'vitest';
import { exportDesignToZip, importDesignFromZip, parseDataUri } from '@web2figma/asset-manager';
import { encodeMotion, motionBounds } from '../apps/chrome-extension/src/popup/visualCapture.js';
import { attachVisualLayers } from '../apps/chrome-extension/src/capture/visualLayers.js';
import { isPlaceholderImageUrl } from '../apps/chrome-extension/src/assets/mediaExtractor.js';
import { makeMinimalValidDoc } from './fixtures/design.js';

describe('Browser reference and motion', () => {
  it('ignores static frames and tiny video color changes', () => {
    expect(motionBounds([new Uint8ClampedArray(16), new Uint8ClampedArray(16).fill(3)], 2, 2)).toBeNull();
  });

  it('encodes a cropped loop and carries the original bytes through the ZIP alongside editable layers', async () => {
    const frames = [5, 6, 7].map((x) => {
      const data = new Uint8ClampedArray(16 * 16 * 4).fill(255);
      data[(16 * 8 + x) * 4] = 0;
      return data;
    });
    const motion = await encodeMotion(frames, 16, 16, [0, 100, 200], new AbortController().signal);
    expect(motion).toMatchObject({ x: 2, y: 5, width: 9, height: 7 });
    expect(isPlaceholderImageUrl(motion!.dataUri)).toBe(false);
    const doc = makeMinimalValidDoc();
    const editable = { ...doc.root, id: 'text', type: 'TEXT' as const, text: 'Edit me', children: [] };
    doc.root.children.push(editable);
    attachVisualLayers(doc, [{ x: 0, y: 0, width: 16, height: 16, dataUri: 'data:image/jpeg;base64,/9j/AA==' }], motion);
    const bundle = await importDesignFromZip(await exportDesignToZip(doc));
    const bytes = bundle.binaryAssets['browser-motion']!;
    expect(bytes).toEqual(parseDataUri(motion!.dataUri)!.bytes);
    expect(new TextDecoder().decode(bytes.slice(0, 6))).toBe('GIF89a');
    expect(Buffer.from(bytes).toString('latin1').split('\x21\xf9\x04')).toHaveLength(4);
    expect(bundle.document.root.children.map((node) => node.id)).toEqual([
      'text', 'browser-reference', 'browser-motion',
    ]);
    expect(bundle.document.root.children[0]?.text).toBe('Edit me');
  });

  it('stores repeated SVG data once and leaves the source document unchanged', async () => {
    const doc = makeMinimalValidDoc();
    const svgMarkup = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="12" height="12"/></svg>';
    doc.assets.icon = { id: 'icon', kind: 'svg', status: 'inline-svg', mimeType: 'image/svg+xml', svgMarkup };
    doc.root.children = ['first', 'second'].map((id) => ({
      ...doc.root, id, type: 'VECTOR', svgAssetId: 'icon', svgMarkup, children: [],
    }));
    const bundle = await importDesignFromZip(await exportDesignToZip(doc));
    expect(bundle.svgAssets.icon).toEqual(svgMarkup);
    expect(bundle.document.root.children[0]?.svgMarkup).toBeUndefined();
    expect(doc.root.children[0]?.svgMarkup).toBe(svgMarkup);
  });
});
