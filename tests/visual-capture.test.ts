import { describe, expect, it, vi } from 'vitest';
import { decodeFigmaData, parseClipboardHtml } from '@figit/fig-kiwi';
import { unzipSync } from 'fflate';
import { figmaClipboard, figmaFile } from '../apps/chrome-extension/src/export/figma.js';
import { CaptureStateMachine } from '../apps/chrome-extension/src/capture/stateMachine.js';
import { exportDesignToZip, importDesignFromZip, parseDataUri } from '@web2figma/asset-manager';
import { encodeMotion, motionBounds } from '../apps/chrome-extension/src/popup/visualCapture.js';
import { attachVisualLayers, recordMotion, requestVisual } from '../apps/chrome-extension/src/capture/visualLayers.js';
import { isPlaceholderImageUrl } from '../apps/chrome-extension/src/assets/mediaExtractor.js';
import { makeMinimalValidDoc } from './fixtures/design.js';

describe('Browser reference and motion', () => {
  it('uses an active-tab screenshot when the popup listener disappears', async () => {
    const sendMessage = vi.fn().mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ frame: 'data:image/png;base64,AA==' });
    const drawImage = vi.fn();
    const bitmap = { width: 200, height: 160, close: vi.fn() };
    vi.stubGlobal('window', { innerWidth: 100, innerHeight: 80 });
    vi.stubGlobal('document', { createElement: () => ({
      getContext: () => ({ drawImage }), toDataURL: () => 'tile',
    }) });
    vi.stubGlobal('createImageBitmap', async () => bitmap);
    vi.stubGlobal('chrome', { runtime: { sendMessage } });
    vi.useFakeTimers();
    try {
      const pending = requestVisual('tile', 20, 60);
      await vi.advanceTimersByTimeAsync(600);
      expect(await pending).toMatchObject({ width: 100, height: 60, dataUri: 'tile' });
      expect(drawImage).toHaveBeenCalledWith(bitmap, 0, 40, 200, 120, 0, 0, 100, 60);
      expect(bitmap.close).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('retries an offscreen animation after a static first screen and restores scroll', async () => {
    const viewport = { scrollX: 0, scrollY: 40, innerHeight: 800, innerWidth: 1200,
      scrollTo: ({ top }: { top: number }) => { viewport.scrollY = top; } };
    const target = { getBoundingClientRect: () => ({ left: 5, top: 1200, width: 10, height: 10 }) };
    const sendMessage = vi.fn().mockResolvedValueOnce({ slice: null })
      .mockResolvedValueOnce({ slice: { x: 5, y: 200 } });
    vi.stubGlobal('window', viewport);
    vi.stubGlobal('document', { querySelectorAll: () => [],
      getAnimations: () => [{ playState: 'running', effect: { target } }] });
    vi.stubGlobal('chrome', { runtime: { sendMessage } });
    try {
      expect(await recordMotion(new CaptureStateMachine(), true, [])).toMatchObject({ x: 5, y: 1240 });
      expect(viewport.scrollY).toBe(40);
      expect(sendMessage).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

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
    const archive = unzipSync((await figmaFile(doc, { png: bytes, width: 1, height: 1 })).bytes);
    const file = decodeFigmaData(archive['canvas.fig']!).message;
    const paste = decodeFigmaData(parseClipboardHtml((await figmaClipboard(doc)).html).fig).message;
    for (const message of [file, paste]) {
      const paint = message.nodeChanges!.at(-1)!.fillPaints![0]!;
      const gif = paint.animatedImage!;
      const path = 'images/' + Buffer.from(gif.hash!).toString('hex');
      expect(message === file ? archive[path] : message.blobs![gif.dataBlob!]!.bytes).toEqual(bytes);
    }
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
