import { expect, it, vi } from 'vitest';

it('only handles Figmafy packages on canvas and sends them to the plugin in order', async () => {
  const postMessage = vi.fn();
  const on = vi.fn();
  vi.stubGlobal('__html__', '');
  vi.stubGlobal('figma', { on, ui: { postMessage }, showUI: vi.fn() });
  try {
    await import('../apps/figma-plugin/src/code.js');
    const drop = on.mock.calls.find(([name]) => name === 'drop')![1];
    expect(drop({ files: [] })).toBe(true);
    expect(drop({ files: [{ name: 'project.zip' }] })).toBe(true);
    const files = ['figmafy-one.zip', 'figmafy-two.zip'].map((name, i) => ({
      name, getBytesAsync: async () => new Uint8Array([i]),
    }));
    expect(drop({ files })).toBe(false);
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledTimes(2));
    expect(postMessage.mock.calls.map(([m]) => m.name)).toEqual(files.map(f => f.name));
  } finally {
    vi.unstubAllGlobals();
  }
});
