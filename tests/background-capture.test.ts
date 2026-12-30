import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CAPTURE_OPTIONS } from '@web2figma/shared-schema';
import type { ExtensionMessage } from '../apps/chrome-extension/src/utils/messages.js';

type Reply = (value: unknown) => void;

/** Chrome with one website tab (7). The capture answers when `finish` is called. */
async function setup({ attach = async () => {} }: { attach?: () => Promise<void> } = {}) {
  let finish: Reply = () => {};
  const events: Record<string, (...args: never[]) => void> = {};
  const event = (name: string) => ({ addListener: (fn: (...args: never[]) => void) => { events[name] = fn; } });
  const tabs: Record<number, { id: number; url: string; status: string; windowId: number; index: number }> = {
    7: { id: 7, url: 'https://example.org/', status: 'complete', windowId: 1, index: 3 },
  };
  const sendCommand = vi.fn(async (_target: object, method: string) => method === 'Page.captureScreenshot' ? { data: 'AAAA' } : {});
  const sendMessage = vi.fn(async (_tab: number, msg: ExtensionMessage) => {
    if (msg.type === 'PING_CONTENT') return { ok: true };
    if (msg.type === 'RUN_CAPTURE_IN_CONTENT') return new Promise(resolve => { finish = resolve; });
    return undefined;
  });
  const chromeMock = {
    runtime: { onMessage: event('message'), sendMessage: vi.fn(async () => undefined), getContexts: async () => [], getPlatformInfo: vi.fn(),
      ContextType: { POPUP: 'POPUP' } },
    action: { setBadgeText: vi.fn(async () => {}), setBadgeBackgroundColor: vi.fn(async () => {}), setTitle: vi.fn(async () => {}), openPopup: vi.fn() },
    permissions: { contains: async () => true },
    debugger: { attach: vi.fn(attach), detach: vi.fn(async () => {}), sendCommand, onDetach: event('detach'), onEvent: event('event') },
    tabs: {
      get: async (id: number) => tabs[id], query: async () => [], sendMessage,
      create: vi.fn(async (data: { url: string }) => (tabs[9] = { id: 9, url: data.url, status: 'complete', windowId: 1, index: 4 })),
      update: vi.fn(async (id: number, data: { url: string }) => { tabs[id]!.url = data.url; }),
      remove: vi.fn(async (id: number) => { delete tabs[id]; }),
    },
    windows: { create: vi.fn(async () => { throw new Error('no window expected'); }) },
  };
  vi.stubGlobal('chrome', chromeMock);
  vi.resetModules();
  await import('../apps/chrome-extension/src/background/index.js');
  const dispatch = (msg: ExtensionMessage, tab?: object) => new Promise<{ ok: boolean; error?: string; state?: { status: string } }>(resolve =>
    (events.message as unknown as (m: object, s: object, r: Reply) => void)(msg, { tab, frameId: 0 }, resolve as Reply));
  const request = (viewportPreset: 'current' | 'custom') => dispatch({
    type: 'REQUEST_CAPTURE', tabId: 7, options: { ...DEFAULT_CAPTURE_OPTIONS, viewportPreset, customViewportWidth: 2560 },
    workArea: { left: 0, top: 0, width: 1536, height: 824, frameWidth: 16 },
  });
  return { chrome: chromeMock, dispatch, request, events, finish: (value: unknown) => finish(value) };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const document = () => ({ metadata: {}, root: {} });

describe('capture at a chosen width', () => {
  it('runs in a background tab at the exact width and cleans up', async () => {
    const { chrome, request, finish, dispatch } = await setup();
    const pending = request('custom');
    await vi.advanceTimersByTimeAsync(1500);
    expect(chrome.tabs.create).toHaveBeenCalledWith({ url: 'about:blank', active: false, windowId: 1, index: 4 });
    expect(chrome.debugger.sendCommand).toHaveBeenCalledWith({ tabId: 9 }, 'Emulation.setDeviceMetricsOverride',
      { width: 2560, height: 900, deviceScaleFactor: 0, mobile: false });
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(9, expect.objectContaining({
      type: 'RUN_CAPTURE_IN_CONTENT', viewportOverride: { preset: 'custom', simulated: false, requestedWidth: 2560 },
    }));
    // Widgets and WebGL are read from the page although its tab is not active.
    expect(await dispatch({ type: 'CAPTURE_ACTIVE_FRAME' }, { id: 9, windowId: 1 })).toEqual({ frame: 'data:image/png;base64,AAAA' });
    finish({ ok: true, document: document() });
    expect(await pending).toMatchObject({ ok: true });
    expect(chrome.debugger.detach).toHaveBeenCalledWith({ tabId: 9 });
    expect(chrome.tabs.remove).toHaveBeenCalledWith(9);
    expect(chrome.windows.create).not.toHaveBeenCalled();
  });

  it('shows the progress on the icon and on the page the user started from', async () => {
    const { chrome, request, finish, events } = await setup();
    const pending = request('custom');
    await vi.advanceTimersByTimeAsync(1500);
    (events.message as unknown as (m: object, s: object, r: Reply) => void)(
      { type: 'CAPTURE_PROGRESS', progress: { stage: 'TRAVERSING', percent: 42, message: 'Reading layers' } }, { tab: { id: 9 } }, () => {});
    expect(chrome.action.setBadgeText).toHaveBeenLastCalledWith({ text: '42%' });
    expect(chrome.tabs.sendMessage).toHaveBeenLastCalledWith(7,
      { type: 'CAPTURE_STATUS', note: { state: 'running', percent: 42, message: 'Reading layers' } });
    finish({ ok: true, document: document() });
    await pending;
    expect(chrome.action.setBadgeText).toHaveBeenLastCalledWith({ text: 'OK' });
    expect(chrome.tabs.sendMessage).toHaveBeenLastCalledWith(7, expect.objectContaining({
      type: 'CAPTURE_STATUS', note: expect.objectContaining({ state: 'done' }),
    }));
  });

  it('cancels the right tab when the popup was reopened on another one', async () => {
    const { chrome, request, dispatch } = await setup();
    void request('current');
    await vi.advanceTimersByTimeAsync(100);
    await dispatch({ type: 'CANCEL_CAPTURE', tabId: 55 });
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(7, { type: 'CONTENT_CANCEL_CAPTURE' });
    expect(await dispatch({ type: 'GET_CAPTURE_STATE' })).toMatchObject({ state: { status: 'idle' } });
  });

  it('reports the end of debugging instead of waiting forever', async () => {
    const { chrome, request, events } = await setup();
    const pending = request('custom');
    await vi.advanceTimersByTimeAsync(1500);
    (events.detach as unknown as (source: object, reason: string) => void)({ tabId: 9 }, 'canceled_by_user');
    expect(await pending).toMatchObject({ ok: false, error: expect.stringContaining('started debugging') });
    expect(chrome.tabs.remove).toHaveBeenCalledWith(9);
    expect(chrome.action.setBadgeText).toHaveBeenLastCalledWith({ text: '!' });
  });

  it('falls back to a visible window when the debugger is not allowed', async () => {
    const { chrome, request } = await setup({ attach: async () => { throw new Error('blocked by policy'); } });
    const pending = request('custom');
    await vi.advanceTimersByTimeAsync(1500);
    expect(chrome.tabs.remove).toHaveBeenCalledWith(9);
    expect(chrome.windows.create).toHaveBeenCalledWith(expect.objectContaining({ url: 'https://example.org/', type: 'popup' }));
    expect(await pending).toMatchObject({ ok: false });
  });

  it('keeps the user\'s own tab rendering when they switch away from it', async () => {
    const { chrome, request, dispatch, finish } = await setup();
    const pending = request('current');
    await vi.advanceTimersByTimeAsync(100);
    expect(chrome.debugger.attach).not.toHaveBeenCalled();
    expect(await dispatch({ type: 'SHOW_CAPTURE_WINDOW' }, { id: 7, windowId: 1 })).toEqual({ ok: true });
    expect(chrome.debugger.attach).toHaveBeenCalledWith({ tabId: 7 }, '1.3');
    finish({ ok: true, document: document() });
    await pending;
    expect(chrome.debugger.detach).toHaveBeenCalledWith({ tabId: 7 });
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
  });
});
