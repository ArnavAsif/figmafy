// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { captureReference } from '../apps/chrome-extension/src/capture/visualLayers.js';
import { CaptureStateMachine } from '../apps/chrome-extension/src/capture/stateMachine.js';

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
