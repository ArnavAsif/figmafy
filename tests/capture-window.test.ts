import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CAPTURE_OPTIONS } from '@web2figma/shared-schema';
import { openCaptureWindow, takeCaptureLaunch, workArea } from '../apps/chrome-extension/src/popup/captureWindow.js';
import type { ExtensionMessage } from '../apps/chrome-extension/src/utils/messages.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('Capture Website windows', () => {
  it('hands off the original tab and one-shot options exactly once on the same display', async () => {
    const launch = {
      tabInfo: { tabId: 7, title: 'Page', url: 'https://example.org/', domain: 'example.org', accessible: true },
      options: { ...DEFAULT_CAPTURE_OPTIONS, viewportPreset: 'custom' as const, customViewportWidth: 375 },
    };
    const storage: Record<string, unknown> = {};
    const create = vi.fn();
    vi.stubGlobal('screen', { availLeft: -1600, availTop: 30, availWidth: 1600, availHeight: 720 });
    vi.stubGlobal('window', { outerWidth: 448, innerWidth: 430 });
    vi.stubGlobal('chrome', {
      windows: { create }, runtime: { getURL: (url: string) => url },
      storage: { session: {
        set: (data: object) => Object.assign(storage, data),
        get: () => ({ ...storage }),
        remove: (key: string) => delete storage[key],
      } },
    });
    await openCaptureWindow(launch);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      focused: true, type: 'popup', left: -448, top: 30, height: 720,
    }));
    vi.stubGlobal('location', new URL(create.mock.calls[0]![0].url, 'https://example.org/'));
    vi.stubGlobal('history', { replaceState: vi.fn() });
    expect(await takeCaptureLaunch()).toEqual(launch);
    expect(await takeCaptureLaunch()).toBeUndefined();
    expect(workArea().frameWidth).toBe(18);
  });

  it('opens a focused 375px viewport beside the progress window and closes it on cancel', async () => {
    vi.useFakeTimers();
    const create = vi.fn().mockResolvedValue({ id: 3, tabs: [{ id: 9 }] });
    const remove = vi.fn().mockResolvedValue(undefined);
    const sendMessage = vi.fn().mockResolvedValue(undefined);
    const addListener = vi.fn();
    vi.stubGlobal('chrome', {
      runtime: { onMessage: { addListener }, sendMessage },
      action: { setBadgeText: vi.fn(), setBadgeBackgroundColor: vi.fn() },
      tabs: { get: async () => ({ url: 'https://example.org/', status: 'complete' }), sendMessage },
      windows: { create, remove, get: async () => ({ id: 2, left: 1152 }) },
    });
    await import('../apps/chrome-extension/src/background/index.js');
    const dispatch = (msg: ExtensionMessage) => new Promise(resolve =>
      addListener.mock.calls[0]![0](msg, { tab: { id: 8, windowId: 2 } }, resolve));
    const pending = dispatch({
      type: 'REQUEST_CAPTURE', tabId: 7,
      options: { ...DEFAULT_CAPTURE_OPTIONS, viewportPreset: 'custom', customViewportWidth: 375 },
      workArea: { left: 0, top: 0, width: 1600, height: 1000, frameWidth: 18 },
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      focused: true, width: 393, left: 379, url: 'https://example.org/',
    }));
    await dispatch({ type: 'CANCEL_CAPTURE', tabId: 7 });
    expect(remove).toHaveBeenCalledWith(3);
    expect(sendMessage).toHaveBeenCalledWith(9, { type: 'CONTENT_CANCEL_CAPTURE' });
    await vi.advanceTimersByTimeAsync(600);
    expect(await pending).toMatchObject({ ok: false });
    expect(await dispatch({ type: 'GET_CAPTURE_STATE' })).toMatchObject({ state: { status: 'idle' } });
  });
});
