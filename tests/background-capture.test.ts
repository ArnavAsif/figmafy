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
  // What Chrome shows: the active tab, the page in tab 7 and the website it frames.
  const page = { active: 7, id: 'A', path: 'https://example.org/', frame: null as object | null, popups: 0 };
  const executeScript = vi.fn(async ({ target, func }: { target: { allFrames?: boolean }; func: { name: string } }) =>
    target.allFrames ? [] : [{ documentId: page.id, result: func.name === 'findSiteFrame' ? page.frame
      : String(func).includes('devicePixelRatio') ? { width: 1904, height: 928 } : page.path }]);
  const chromeMock = {
    scripting: { executeScript },
    offscreen: { createDocument: vi.fn(async () => { page.popups = 0; }), Reason: {} },
    tabCapture: { getMediaStreamId: (_options: object, reply: (id: string) => void) => reply('stream') },
    runtime: { onMessage: event('message'), sendMessage: vi.fn(async (msg: ExtensionMessage) => msg.type === 'OFFSCREEN_RECORD' ? { ok: true } : undefined),
      getContexts: async ({ contextTypes }: { contextTypes: string[] }) => contextTypes[0] === 'POPUP' ? Array(page.popups).fill({}) : [],
      getPlatformInfo: vi.fn(), getURL: (path: string) => path, ContextType: { POPUP: 'POPUP', OFFSCREEN_DOCUMENT: 'OFFSCREEN_DOCUMENT' } },
    action: { setBadgeText: vi.fn(async () => {}), setBadgeBackgroundColor: vi.fn(async () => {}), setTitle: vi.fn(async () => {}), openPopup: vi.fn() },
    permissions: { contains: async () => true },
    debugger: { attach: vi.fn(attach), detach: vi.fn(async () => {}), sendCommand, onDetach: event('detach'), onEvent: event('event') },
    tabs: {
      get: async (id: number) => tabs[id], query: async () => [{ id: page.active, windowId: 1 }], sendMessage,
      create: vi.fn(async (data: { url: string }) => (tabs[9] = { id: 9, url: data.url, status: 'complete', windowId: 1, index: 4 })),
      update: vi.fn(async (id: number, data: { url: string }) => { tabs[id]!.url = data.url; }),
      remove: vi.fn(async (id: number) => { delete tabs[id]; }),
    },
    windows: { get: async () => ({ focused: false }), create: vi.fn(async () => { throw new Error('no window expected'); }) },
  };
  vi.stubGlobal('chrome', chromeMock);
  vi.resetModules();
  await import('../apps/chrome-extension/src/background/index.js');
  const dispatch = (msg: ExtensionMessage, tab?: object) => new Promise<{ ok: boolean; error?: string; state?: { status: string } }>(resolve =>
    (events.message as unknown as (m: object, s: object, r: Reply) => void)(msg, { tab, frameId: 0 }, resolve as Reply));
  const request = (viewportPreset: 'current' | 'custom', more: object = {}) => dispatch({
    type: 'REQUEST_CAPTURE', tabId: 7, options: { ...DEFAULT_CAPTURE_OPTIONS, viewportPreset, customViewportWidth: 2560, ...more },
    workArea: { left: 0, top: 0, width: 1536, height: 824, frameWidth: 16 },
  });
  return { chrome: chromeMock, page, dispatch, request, events, finish: (value: unknown) => finish(value) };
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
    expect(chrome.action.setBadgeText).toHaveBeenLastCalledWith({ text: 'OK', tabId: 7 });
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
    expect(chrome.action.setBadgeText).toHaveBeenLastCalledWith({ text: '!', tabId: 7 });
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

  it('opens the website of a theme preview, which the page only shows in a frame', async () => {
    const { chrome, page, request, finish } = await setup();
    page.frame = { url: 'https://theme.example/', width: 1904, height: 875 };
    const pending = request('current', { recordMotion: true });
    await vi.advanceTimersByTimeAsync(1500);
    expect(chrome.tabs.update).toHaveBeenCalledWith(9, { url: 'https://theme.example/', muted: true });
    expect(chrome.debugger.sendCommand).toHaveBeenCalledWith({ tabId: 9 }, 'Emulation.setDeviceMetricsOverride',
      expect.objectContaining({ width: 1904 }));
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(9, expect.objectContaining({
      type: 'RUN_CAPTURE_IN_CONTENT', options: expect.objectContaining({ recordMotion: false }),
    }));
    finish({ ok: true, document: document() });
    expect(await pending).toMatchObject({ ok: true });
  });
});

describe('the finished capture', () => {
  async function finished() {
    const all = await setup();
    const pending = all.request('current');
    await vi.advanceTimersByTimeAsync(100);
    all.finish({ ok: true, document: document() });
    await pending;
    await vi.advanceTimersByTimeAsync(100);
    const status = async (watching?: boolean) => (await all.dispatch({ type: 'GET_CAPTURE_STATE', watching })).state?.status;
    return { ...all, status };
  }

  it('shows on its own page only, and is still there after a look at another tab', async () => {
    const { page, status } = await finished();
    expect(await status()).toBe('completed');
    page.active = 55;
    expect(await status()).toBe('idle');
    // This popup followed the capture from there.
    expect(await status(true)).toBe('completed');
    page.active = 7;
    expect(await status()).toBe('completed');
  });

  it.each([['a reload', { id: 'B' }], ['a new page of a single-page app', { path: 'https://example.org/shop' }]])(
    'is gone after %s', async (_name, change) => {
      const { page, status, chrome } = await finished();
      Object.assign(page, change);
      expect(await status()).toBe('idle');
      expect(await status(true)).toBe('idle');
      expect(chrome.action.setBadgeText).toHaveBeenLastCalledWith({ text: null, tabId: 7 });
    });
});

describe('motion recording', () => {
  it('runs outside the popup and brings the popup back when Chrome closed it', async () => {
    const { chrome, page, request, finish } = await setup();
    page.popups = 1;
    const pending = request('current', { recordMotion: true });
    await vi.advanceTimersByTimeAsync(300);
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({ type: 'OFFSCREEN_RECORD', tabId: 7, streamId: 'stream', width: 1904, height: 928 });
    expect(chrome.action.openPopup).toHaveBeenCalledTimes(1);
    finish({ ok: true, document: document() });
    await pending;
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({ type: 'OFFSCREEN_RECORD' });
  });

  it('leaves the popup closed when it was not open', async () => {
    const { chrome, request } = await setup();
    void request('current', { recordMotion: true });
    await vi.advanceTimersByTimeAsync(2000);
    expect(chrome.action.openPopup).not.toHaveBeenCalled();
  });
});
