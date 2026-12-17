import { describe, expect, it, vi } from 'vitest';
import { decodeFigmaData, parseClipboardHtml } from '@figit/fig-kiwi';
import { unzipSync } from 'fflate';
import { figmaClipboard, figmaFile } from '../apps/chrome-extension/src/export/figma.js';
import { CaptureStateMachine } from '../apps/chrome-extension/src/capture/stateMachine.js';
import { exportDesignToZip, importDesignFromZip, parseDataUri } from '@web2figma/asset-manager';
import { encodeMotion, hasPageMotion, motionBounds, motionStart } from '../apps/chrome-extension/src/popup/visualCapture.js';
import { attachVisualLayers, recordMotion, requestVisual } from '../apps/chrome-extension/src/capture/visualLayers.js';
import { isPlaceholderImageUrl } from '../apps/chrome-extension/src/assets/mediaExtractor.js';
import { makeMinimalValidDoc } from './fixtures/design.js';

function frameDelays(bytes: Uint8Array) {
  // Graphics control extensions in these small synthetic GIFs store 10 ms ticks.
  const data = Buffer.from(bytes);
  const marker = Buffer.from([0x21, 0xf9, 0x04]);
  const delays: number[] = [];
  for (let i = data.indexOf(marker); i >= 0; i = data.indexOf(marker, i + 8)) {
    delays.push(data.readUInt16LE(i + 4) * 10);
  }
  return delays;
}

describe('Browser reference and motion', () => {
  it('skips static pages and checks offscreen effects only for full-page auto recording', async () => {
    const target = { getBoundingClientRect: () => ({
      left: 50, right: 150, top: 900, bottom: 980, width: 100, height: 80,
    }) };
    const animations: object[] = [];
    vi.stubGlobal('document', { getAnimations: () => animations, querySelectorAll: () => [] });
    vi.stubGlobal('getComputedStyle', () => ({ visibility: 'visible' }));
    vi.stubGlobal('innerWidth', 1200);
    vi.stubGlobal('innerHeight', 800);
    try {
      expect(await hasPageMotion(true)).toBe(false);
      animations.push({ playState: 'running', effect: { target } });
      expect(await hasPageMotion(false)).toBe(false);
      expect(await hasPageMotion(true)).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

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

  it('includes screenshot processing in the fallback sampling interval and encodes four seconds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const starts: number[] = [];
    const sendMessage = vi.fn(async ({ type }) => {
      if (type === 'CAPTURE_VISUAL') return undefined;
      starts.push(performance.now());
      await new Promise(resolve => setTimeout(resolve, 300));
      return { frame: 'data:image/png;base64,AA==' };
    });
    vi.stubGlobal('window', { innerWidth: 8, innerHeight: 8 });
    vi.stubGlobal('document', { createElement: () => ({
      getContext: () => ({
        drawImage: vi.fn(),
        getImageData: () => ({ data: new Uint8ClampedArray(8 * 8 * 4).fill(starts.length * 20) }),
      }),
    }) });
    vi.stubGlobal('createImageBitmap', async () => ({ width: 8, height: 8, close: vi.fn() }));
    vi.stubGlobal('chrome', { runtime: { sendMessage } });
    try {
      const pending = requestVisual('motion');
      await vi.advanceTimersByTimeAsync(8000);
      const clip = await pending;
      expect(starts.map(t => t - starts[0]!)).toEqual([0, 550, 1100, 1650, 2200, 2750, 3300, 3850]);
      expect(frameDelays(parseDataUri(clip!.dataUri)!.bytes)).toEqual([550, 550, 550, 550, 550, 550, 550, 150]);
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
      .mockResolvedValueOnce({ slice: { x: 5, y: 200, width: 10, height: 10, dataUri: 'gif' } });
    vi.stubGlobal('window', viewport);
    vi.stubGlobal('document', { querySelectorAll: () => [],
      getAnimations: () => [{ playState: 'running', effect: { target } }] });
    vi.stubGlobal('chrome', { runtime: { sendMessage } });
    try {
      expect(await recordMotion(new CaptureStateMachine(), true, [])).toMatchObject([{ x: 5, y: 1240 }]);
      expect(viewport.scrollY).toBe(40);
      expect(sendMessage).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps the first clip and groups multiple moving elements in the next section', async () => {
    const viewport = { scrollX: 0, scrollY: 0, innerHeight: 800, innerWidth: 1200,
      scrollTo: ({ top }: { top: number }) => { viewport.scrollY = top; } };
    const canvases = [1500, 1560].map(top => ({
      getBoundingClientRect: () => ({ left: 10, right: 110, top, bottom: top + 100, width: 100, height: 100 }),
    }));
    const sendMessage = vi.fn(async () => ({ slice: { x: 10, y: 200, width: 100, height: 100, dataUri: 'gif' } }));
    vi.stubGlobal('window', viewport);
    vi.stubGlobal('document', { querySelectorAll: (tag: string) => tag === 'canvas' ? canvases : [] });
    vi.stubGlobal('chrome', { runtime: { sendMessage } });
    try {
      const clips = await recordMotion(new CaptureStateMachine(), true, []);
      expect(clips.map(c => c.y)).toEqual([200, 1500]);
      expect(viewport.scrollY).toBe(0);
      expect(sendMessage).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('ignores static frames and tiny video color changes', () => {
    expect(motionBounds([new Uint8ClampedArray(16), new Uint8ClampedArray(16).fill(3)], 2, 2)).toBeNull();
  });

  it('starts a blank entrance on a detailed frame and preserves all frame delays', async () => {
    const blank = new Uint8ClampedArray(32 * 32 * 4).fill(255);
    const drawn = blank.slice();
    for (let i = 0; i < drawn.length; i += 8) drawn[i] = 0;
    const frames = [blank, drawn, blank];
    expect(motionStart(frames, 32, motionBounds(frames, 32, 32)!)).toBe(1);
    const gif = await encodeMotion(frames, 32, 32, [0, 500, 2500], new AbortController().signal);
    expect(frameDelays(parseDataUri(gif!.dataUri)!.bytes)).toEqual([2000, 1500, 500]);
  });

  it('encodes a cropped loop and carries the original bytes through the ZIP alongside editable layers', async () => {
    const frames = [5, 6, 7].map((x) => {
      const data = new Uint8ClampedArray(16 * 16 * 4).fill(255);
      data[(16 * 8 + x) * 4] = 0;
      return data;
    });
    const clips = await Promise.all([0, 1, 2].map(async i => {
      const ordered = [...frames.slice(i), ...frames.slice(0, i)];
      const clip = await encodeMotion(ordered, 16, 16, [11, 1307, 2683], new AbortController().signal);
      return { ...clip!, y: clip!.y + i * 100 };
    }));
    const motion = clips[0]!;
    expect(motion).toMatchObject({ x: 2, y: 5, width: 9, height: 7 });
    expect(isPlaceholderImageUrl(motion.dataUri)).toBe(false);
    const doc = makeMinimalValidDoc();
    const editable = { ...doc.root, id: 'text', type: 'TEXT' as const, text: 'Edit me', children: [] };
    doc.root.children.push(editable);
    attachVisualLayers(doc, [{ x: 0, y: 0, width: 16, height: 16, dataUri: 'data:image/jpeg;base64,/9j/AA==' }],
      clips);
    const bundle = await importDesignFromZip(await exportDesignToZip(doc));
    const bytes = bundle.binaryAssets['browser-motion']!;
    expect(bytes).toEqual(parseDataUri(motion.dataUri)!.bytes);
    expect(new TextDecoder().decode(bytes.slice(0, 6))).toBe('GIF89a');
    expect(frameDelays(bytes)).toEqual([1300, 1370, 1330]);
    expect(bundle.document.root.children.map((node) => node.id)).toEqual([
      'text', 'browser-reference', 'browser-motion', 'browser-motion-2', 'browser-motion-3',
    ]);
    expect(bundle.document.root.children[0]?.text).toBe('Edit me');
    const archive = unzipSync((await figmaFile(doc, { png: bytes, width: 1, height: 1 })).bytes);
    const file = decodeFigmaData(archive['canvas.fig']!).message;
    const paste = decodeFigmaData(parseClipboardHtml((await figmaClipboard(doc)).html).fig).message;
    for (const message of [file, paste]) {
      const layers = message.nodeChanges!.filter(n => n.fillPaints?.[0]?.animatedImage);
      expect(layers).toHaveLength(3);
      for (const [i, layer] of layers.entries()) {
        const gif = layer.fillPaints![0]!.animatedImage!;
        const path = 'images/' + Buffer.from(gif.hash!).toString('hex');
        const expected = parseDataUri(clips[i]!.dataUri)!.bytes;
        expect(message === file ? archive[path] : message.blobs![gif.dataBlob!]!.bytes).toEqual(expected);
      }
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
