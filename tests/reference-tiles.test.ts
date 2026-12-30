// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { AssetRegistry } from '@web2figma/asset-manager';
import type { RawElementNode } from '@web2figma/shared-schema';
import { captureEmbeds } from '../apps/chrome-extension/src/capture/captureEmbeds.js';
import { captureReference } from '../apps/chrome-extension/src/capture/visualLayers.js';
import { CaptureStateMachine } from '../apps/chrome-extension/src/capture/stateMachine.js';

it('skips covered embeds and restores pinned UI and player hit testing after a failed screenshot', async () => {
  vi.useFakeTimers();
  const player = document.createElement('iframe');
  player.style.cssText = 'pointer-events:none!important';
  const pinned = document.createElement('header');
  pinned.style.cssText = 'position:fixed;visibility:visible!important';
  document.body.append(player, pinned);
  const box = new DOMRect(10, 10, 400, 200);
  vi.spyOn(player, 'getBoundingClientRect').mockReturnValue(box);
  vi.spyOn(pinned, 'getBoundingClientRect').mockReturnValue(box);
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  const node = { geometry: box } as unknown as RawElementNode;
  const embeds = new Map([[player, node]]);
  const sendMessage = vi.fn().mockRejectedValue(new Error('Inactive tab'));
  vi.stubGlobal('chrome', { runtime: { sendMessage } });
  const hit = vi.fn().mockReturnValue(document.body);
  Object.defineProperty(document, 'elementFromPoint', { value: hit, configurable: true });
  Object.defineProperty(document, 'elementsFromPoint', { value: () => [hit()], configurable: true });
  try {
    for (const visible of [false, true]) {
      if (visible) hit.mockReturnValue(player);
      const pending = captureEmbeds(embeds, new AssetRegistry(), new CaptureStateMachine());
      expect(pinned.style.visibility).toBe('hidden');
      await vi.runAllTimersAsync();
      expect(await pending).toBe(0);
      expect(sendMessage).toHaveBeenCalledTimes(visible ? 1 : 0);
      expect(pinned.style.visibility).toBe('visible');
      expect(player.style.pointerEvents).toBe('none');
      expect(player.style.getPropertyPriority('pointer-events')).toBe('important');
      expect(node.media).toBeUndefined();
    }
  } finally {
    Reflect.deleteProperty(document, 'elementFromPoint');
    Reflect.deleteProperty(document, 'elementsFromPoint');
    player.remove();
    pinned.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it('excludes scrollbar gutters and suppresses late fixed widgets after the first tile', async () => {
  vi.useFakeTimers();
  const root = document.documentElement;
  vi.spyOn(root, 'clientWidth', 'get').mockReturnValue(980);
  vi.spyOn(root, 'clientHeight', 'get').mockReturnValue(700);
  const chat = document.createElement('iframe');
  chat.style.cssText = 'position:fixed; opacity:0.8!important';
  document.body.append(chat);
  const late = chat.cloneNode() as HTMLElement;
  let scroll = 42;
  vi.spyOn(window, 'scrollY', 'get').mockImplementation(() => scroll);
  vi.spyOn(window, 'scrollTo').mockImplementation((options: ScrollToOptions) => {
    scroll = options.top ?? 0;
    if (scroll === 700) document.body.append(late);
  });
  const samples: string[][] = [];
  const sendMessage = vi.fn(async request => {
    samples.push([chat.style.opacity, late.style.opacity]);
    return { slice: { ...request, dataUri: 'tile' } };
  });
  vi.stubGlobal('chrome', { runtime: { sendMessage } });
  try {
    const pending = captureReference(new CaptureStateMachine(), true, 1400, []);
    await vi.runAllTimersAsync();
    expect(await pending).toHaveLength(2);
    expect(sendMessage.mock.calls[0][0]).toMatchObject({ width: 980, height: 700,
      viewportWidth: window.innerWidth, viewportHeight: window.innerHeight });
    expect(samples).toEqual([['0.8', '0.8'], ['0', '0']]);
    expect(late.style.opacity).toBe('0.8');
    expect(chat.style.getPropertyPriority('opacity')).toBe('important');
    expect(scroll).toBe(42);
  } finally {
    chat.remove();
    late.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
