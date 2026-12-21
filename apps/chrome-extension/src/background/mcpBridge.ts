import {
  BRIDGE_HEALTH_PATH,
  BRIDGE_KEEPALIVE_MS,
  BRIDGE_PORTS,
  BRIDGE_PROTOCOL_VERSION,
  ChunkAssembler,
  chunkPayload,
  parseBridgeMessage,
  type BridgeCaptureParams,
  type BridgeClientInfo,
  type BridgeErrorCode,
  type BridgeMessage,
} from '@web2figma/shared-schema';
import {
  DEFAULT_MCP_SETTINGS,
  VIEWPORT_PRESET_WIDTHS,
  type ExtensionMessage,
  type McpAutomationSettings,
  type McpAutomationStatus,
} from '../utils/messages.js';
import {
  AutomationError,
  automationCapture,
  automationListTabs,
  automationOpenTab,
  automationWindowIds,
  handleAutomationProgress,
  hasHostPermission,
  isAutomationCaptureTab,
} from './automation.js';
import { copyDesignToClipboard } from './clipboard.js';

/**
 * Connects the extension to the local Figmafy MCP server (ws://localhost:3847)
 * so Claude can request captures. Off until the user turns it on and pairs.
 * A keepalive message every 20 seconds keeps the MV3 service worker running
 * while connected (Chrome 116+); an alarm reconnects after the worker restarts.
 */

const SETTINGS_KEY = 'figmafy_mcp_settings_v1';
const TOKEN_KEY = 'figmafy_mcp_token_v1';
const ALARM = 'figmafy-mcp-reconnect';
const CONNECT_TIMEOUT_MS = 4000;

let settings: McpAutomationSettings = { ...DEFAULT_MCP_SETTINGS };
let ws: WebSocket | null = null;
let state: McpAutomationStatus['state'] = 'disabled';
let port: number | undefined;
let serverVersion: string | undefined;
let lastError: string | undefined;
let lastTestMs: number | undefined;
let activeTask: McpAutomationStatus['activeTask'];
let keepalive: ReturnType<typeof setInterval> | undefined;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let backoffMs = 1000;
let connecting: Promise<void> | null = null;
let manualClose = false;
const requests = new Map<string, AbortController>();
// Designs sent by the server for the clipboard. Large pages reach tens of MB.
let incoming = new ChunkAssembler(256 * 1024 * 1024, 2);
let pingWaiter: ((t: number) => void) | null = null;
let loaded: Promise<void> | null = null;

export function isAutomationTab(tabId: number | undefined): boolean {
  return isAutomationCaptureTab(tabId);
}

async function loadSettings(): Promise<void> {
  const stored = await chrome.storage.local.get([SETTINGS_KEY]);
  settings = { ...DEFAULT_MCP_SETTINGS, ...(stored[SETTINGS_KEY] as Partial<McpAutomationSettings> | undefined) };
}

async function getToken(): Promise<string | undefined> {
  const stored = await chrome.storage.local.get([TOKEN_KEY]);
  return typeof stored[TOKEN_KEY] === 'string' ? stored[TOKEN_KEY] : undefined;
}

async function status(): Promise<McpAutomationStatus> {
  return {
    settings,
    state,
    paired: !!(await getToken()),
    hostPermission: await hasHostPermission(),
    port,
    serverVersion,
    error: lastError,
    lastTestMs,
    activeTask,
  };
}

async function broadcast(): Promise<void> {
  try {
    const current = await status();
    await chrome.runtime.sendMessage({ type: 'MCP_STATUS', status: current } satisfies ExtensionMessage);
  } catch {
    // No popup is open.
  }
}

function setState(next: McpAutomationStatus['state'], error?: string): void {
  state = next;
  lastError = error;
  void broadcast();
}

async function clientInfo(): Promise<BridgeClientInfo> {
  return {
    name: 'Figmafy Chrome Extension',
    version: chrome.runtime.getManifest().version,
    hostPermission: await hasHostPermission(),
    allowBatch: settings.allowBatch,
    userAgent: navigator.userAgent.slice(0, 160),
  };
}

function send(msg: BridgeMessage): void {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

async function sendPayload(tid: string, payload: string): Promise<void> {
  for (const frame of chunkPayload(tid, payload)) {
    if (ws?.readyState !== WebSocket.OPEN) throw new Error('Connection closed during transfer.');
    ws.send(JSON.stringify(frame));
    while (ws && ws.bufferedAmount > 8 * 1024 * 1024) await new Promise(resolve => setTimeout(resolve, 25));
  }
}

function portsToTry(): number[] {
  return settings.port === 'auto' ? [...BRIDGE_PORTS] : [settings.port];
}

function stopKeepalive(): void {
  if (keepalive) clearInterval(keepalive);
  keepalive = undefined;
}

function scheduleReconnect(): void {
  if (!settings.enabled || !settings.autoReconnect || manualClose || reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    void connect();
  }, backoffMs);
  backoffMs = Math.min(30_000, backoffMs * 2);
}

/** Opens one socket and authenticates. Resolves with the socket or an error string. */
function tryPort(candidate: number, hello: BridgeMessage): Promise<{ socket: WebSocket; welcome: Extract<BridgeMessage, { type: 'welcome' }> } | { error: string; fatal?: boolean }> {
  return new Promise(resolve => {
    let socket: WebSocket;
    try {
      socket = new WebSocket(`ws://localhost:${candidate}`);
    } catch {
      resolve({ error: 'Could not open a connection.' });
      return;
    }
    const timer = setTimeout(() => {
      socket.close();
      resolve({ error: 'Timed out.' });
    }, CONNECT_TIMEOUT_MS);
    socket.onopen = () => socket.send(JSON.stringify(hello));
    socket.onmessage = event => {
      clearTimeout(timer);
      const msg = parseBridgeMessage(String(event.data));
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      if (msg?.type === 'welcome') resolve({ socket, welcome: msg });
      else {
        socket.close();
        resolve({ error: msg?.type === 'denied' ? msg.message : 'Unexpected reply.', fatal: msg?.type === 'denied' && msg.code === 'UNAUTHORIZED' });
      }
    };
    socket.onerror = () => {
      clearTimeout(timer);
      resolve({ error: 'Figmafy MCP server not found.' });
    };
  });
}

/**
 * Chrome lists every refused WebSocket on the extension's Errors page, and
 * that cannot be caught. A plain HTTP request to the bridge's health path
 * fails quietly, so only ports that answer get a WebSocket.
 */
const PROBE_KEY = 'figmafy_bridge_probe_v1';

async function listening(candidate: number): Promise<boolean> {
  try {
    await fetch(`http://localhost:${candidate}${BRIDGE_HEALTH_PATH}`, {
      mode: 'no-cors', cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(1500),
    });
    return true;
  } catch {
    return false;
  }
}

async function connectWith(makeHello: (info: BridgeClientInfo) => BridgeMessage): Promise<{ ok: boolean; error?: string; token?: string }> {
  const info = await clientInfo();
  const hello = makeHello(info);
  let lastFailure = 'Figmafy MCP server not found. Make sure Claude is running with Figmafy configured.';
  // Trust the quiet probe only after it once found a port that then accepted
  // the WebSocket. Chrome versions that block it keep the direct attempts.
  const trusted = Boolean((await chrome.storage.local.get(PROBE_KEY))[PROBE_KEY]);
  for (const candidate of portsToTry()) {
    const answered = await listening(candidate);
    if (!answered && trusted) continue;
    const outcome = await tryPort(candidate, hello);
    if ('socket' in outcome) {
      if (answered && !trusted) await chrome.storage.local.set({ [PROBE_KEY]: true });
      attach(outcome.socket, candidate, outcome.welcome);
      return { ok: true, token: outcome.welcome.token };
    }
    lastFailure = outcome.error;
    if (outcome.fatal) return { ok: false, error: outcome.error };
  }
  return { ok: false, error: lastFailure };
}

function attach(socket: WebSocket, candidate: number, welcome: Extract<BridgeMessage, { type: 'welcome' }>): void {
  ws = socket;
  port = candidate;
  serverVersion = welcome.serverVersion;
  backoffMs = 1000;
  setState('connected');
  stopKeepalive();
  keepalive = setInterval(() => send({ type: 'ping', t: Date.now() }), BRIDGE_KEEPALIVE_MS);
  socket.onmessage = event => void onMessage(String(event.data));
  socket.onclose = () => {
    if (ws !== socket) return;
    ws = null;
    incoming = new ChunkAssembler(256 * 1024 * 1024, 2);
    stopKeepalive();
    for (const controller of requests.values()) controller.abort();
    requests.clear();
    activeTask = undefined;
    if (manualClose || !settings.enabled) setState(settings.enabled ? 'disconnected' : 'disabled');
    else {
      setState('disconnected', 'Lost connection to the Figmafy MCP server. Reconnecting...');
      scheduleReconnect();
    }
  };
}

export async function connect(): Promise<void> {
  if (connecting) return connecting;
  connecting = (async () => {
    await (loaded ??= loadSettings());
    if (!settings.enabled) {
      setState('disabled');
      return;
    }
    if (ws?.readyState === WebSocket.OPEN) return;
    const token = await getToken();
    if (!token) {
      setState('unpaired', 'Enter a pairing code from Claude or "npx -y @figmafy/mcp pair".');
      return;
    }
    manualClose = false;
    setState('connecting');
    const result = await connectWith(client => ({ type: 'hello', role: 'extension', protocol: BRIDGE_PROTOCOL_VERSION, token, client }));
    if (!result.ok) {
      if (/not paired/i.test(result.error ?? '')) {
        await chrome.storage.local.remove(TOKEN_KEY);
        setState('unpaired', result.error);
        return;
      }
      setState('error', result.error);
      scheduleReconnect();
    }
  })().finally(() => {
    connecting = null;
  });
  return connecting;
}

async function pair(code: string): Promise<{ ok: boolean; error?: string }> {
  await (loaded ??= loadSettings());
  ws?.close();
  manualClose = false;
  settings = { ...settings, enabled: true };
  await chrome.storage.local.set({ [SETTINGS_KEY]: settings });
  setState('connecting');
  const result = await connectWith(client => ({
    type: 'pair',
    role: 'extension',
    protocol: BRIDGE_PROTOCOL_VERSION,
    code: code.trim(),
    label: `Chrome ${navigator.userAgent.match(/Chrome\/(\d+)/)?.[1] ?? ''}`.trim(),
    client,
  }));
  if (result.ok && result.token) {
    await chrome.storage.local.set({ [TOKEN_KEY]: result.token });
    await ensureAlarm();
    void broadcast();
    return { ok: true };
  }
  setState('unpaired', result.error);
  return { ok: false, error: result.error };
}

async function ensureAlarm(): Promise<void> {
  if (settings.enabled) await chrome.alarms.create(ALARM, { periodInMinutes: 1 });
  else await chrome.alarms.clear(ALARM);
}

function respondError(id: string, code: BridgeErrorCode, message: string): void {
  send({ type: 'res', id, ok: false, error: { code, message: message.slice(0, 2000) } });
}

async function onMessage(raw: string): Promise<void> {
  const msg = parseBridgeMessage(raw);
  if (!msg) return;
  if (msg.type === 'pong') {
    pingWaiter?.(msg.t);
    return;
  }
  if (msg.type === 'ping') {
    send({ type: 'pong', t: msg.t });
    return;
  }
  if (msg.type === 'cancel') {
    requests.get(msg.id)?.abort();
    return;
  }
  if (msg.type === 'chunk') {
    const error = incoming.push(msg);
    if (error) incoming.prune(0);
    return;
  }
  if (msg.type !== 'req') return;
  const controller = new AbortController();
  requests.set(msg.id, controller);
  const defaultWidth = VIEWPORT_PRESET_WIDTHS[settings.defaultViewport] ?? 1440;
  try {
    if (msg.method === 'capture') {
      const params = (msg.params ?? {}) as BridgeCaptureParams;
      activeTask = { url: params.url ?? `tab ${params.tabId}`, message: 'Starting capture...', percent: 0 };
      void broadcast();
      const { result, document } = await automationCapture(params, {
        automationId: msg.id,
        signal: controller.signal,
        defaultWidth,
        allowBatch: settings.allowBatch,
        onProgress: progress => {
          activeTask = { url: activeTask?.url ?? '', message: progress.message, percent: progress.percent };
          send({ type: 'event', id: msg.id, name: 'progress', data: progress });
          void broadcast();
        },
      });
      const payload = JSON.stringify(document);
      const tid = `${msg.id}:res`;
      await sendPayload(tid, payload);
      send({ type: 'res', id: msg.id, ok: true, result, transfer: tid });
    } else if (msg.method === 'openTab') {
      const params = (msg.params ?? {}) as { url: string; width?: number; height?: number };
      const result = await automationOpenTab(params, controller.signal, defaultWidth);
      send({ type: 'res', id: msg.id, ok: true, result });
    } else if (msg.method === 'listTabs') {
      send({ type: 'res', id: msg.id, ok: true, result: await automationListTabs() });
    } else if (msg.method === 'copyToClipboard') {
      const document = msg.transfer ? incoming.take(msg.transfer) : undefined;
      if (!document) throw new AutomationError('BAD_REQUEST', 'The design did not arrive completely.');
      const result = await copyDesignToClipboard(document);
      send({ type: 'res', id: msg.id, ok: true, result });
    } else if (msg.method === 'ping') {
      send({ type: 'res', id: msg.id, ok: true, result: { ok: true } });
    } else if (msg.method === 'reloadExtension') {
      // Loads a rebuilt unpacked extension and clears a stuck capture lock.
      send({ type: 'res', id: msg.id, ok: true, result: { version: chrome.runtime.getManifest().version } });
      setTimeout(() => chrome.runtime.reload(), 200);
    } else {
      respondError(msg.id, 'UNSUPPORTED', `The extension does not support ${msg.method}.`);
    }
  } catch (error) {
    if (error instanceof AutomationError) respondError(msg.id, error.code, error.message);
    else respondError(msg.id, controller.signal.aborted ? 'CANCELLED' : msg.method === 'capture' ? 'CAPTURE_FAILED' : 'INTERNAL',
      error instanceof Error ? error.message : String(error));
  } finally {
    requests.delete(msg.id);
    if (msg.method === 'capture') {
      activeTask = undefined;
      void broadcast();
    }
  }
}

async function testConnection(): Promise<{ ok: boolean; error?: string; ms?: number }> {
  await connect();
  if (ws?.readyState !== WebSocket.OPEN) return { ok: false, error: lastError ?? 'Not connected.' };
  const started = Date.now();
  const ok = await new Promise<boolean>(resolve => {
    const timer = setTimeout(() => {
      pingWaiter = null;
      resolve(false);
    }, 3000);
    pingWaiter = () => {
      clearTimeout(timer);
      pingWaiter = null;
      resolve(true);
    };
    send({ type: 'ping', t: started });
  });
  lastTestMs = ok ? Date.now() - started : undefined;
  void broadcast();
  return ok ? { ok: true, ms: lastTestMs } : { ok: false, error: 'The server did not answer.' };
}

async function sendInfo(): Promise<void> {
  if (ws?.readyState === WebSocket.OPEN) send({ type: 'info', client: await clientInfo() });
  void broadcast();
}

/** Handles MCP_* messages from the popup. Returns true when the message was handled. */
export function handleMcpPopupMessage(msg: ExtensionMessage, sendResponse: (response: unknown) => void): boolean {
  const reply = (work: Promise<unknown>) => {
    work.then(result => sendResponse({ ok: true, result }))
      .catch(error => sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }));
  };
  switch (msg.type) {
    case 'MCP_GET_STATUS':
      reply((async () => {
        await (loaded ??= loadSettings());
        return status();
      })());
      return true;
    case 'MCP_UPDATE_SETTINGS':
      reply((async () => {
        await (loaded ??= loadSettings());
        const before = settings;
        settings = { ...settings, ...msg.settings };
        if (settings.port !== 'auto' && !(BRIDGE_PORTS as readonly number[]).includes(settings.port)) settings.port = 'auto';
        await chrome.storage.local.set({ [SETTINGS_KEY]: settings });
        await ensureAlarm();
        if (!settings.enabled) {
          manualClose = true;
          ws?.close();
          setState('disabled');
        } else if (!before.enabled || before.port !== settings.port) {
          manualClose = true;
          ws?.close();
          manualClose = false;
          await connect();
        } else {
          await sendInfo();
        }
        return status();
      })());
      return true;
    case 'MCP_PAIR':
      reply(pair(msg.code).then(async result => ({ ...result, status: await status() })));
      return true;
    case 'MCP_TEST':
      reply(testConnection());
      return true;
    case 'MCP_DISCONNECT':
      reply((async () => {
        settings = { ...settings, enabled: false };
        await chrome.storage.local.set({ [SETTINGS_KEY]: settings });
        await ensureAlarm();
        manualClose = true;
        ws?.close();
        setState('disabled');
        return status();
      })());
      return true;
    case 'MCP_FORGET':
      reply((async () => {
        await chrome.storage.local.remove(TOKEN_KEY);
        manualClose = true;
        ws?.close();
        setState(settings.enabled ? 'unpaired' : 'disabled');
        return status();
      })());
      return true;
    default:
      return false;
  }
}

export function handleAutomationContentProgress(automationId: string, percent: number, message: string): void {
  handleAutomationProgress(automationId, percent, message);
}

/** Registers listeners. Called once when the service worker starts. */
export function initMcpBridge(): void {
  // Only a real extension context has these APIs (the manifest declares "alarms").
  if (!chrome.alarms || !chrome.storage?.local || !chrome.permissions) return;
  chrome.alarms.onAlarm.addListener(alarm => {
    if (alarm.name === ALARM && ws?.readyState !== WebSocket.OPEN) void connect();
  });
  chrome.permissions.onAdded.addListener(() => void sendInfo());
  chrome.permissions.onRemoved.addListener(() => void sendInfo());
  chrome.windows.onRemoved.addListener(windowId => {
    void automationWindowIds().then(ids => {
      if (!ids.has(windowId)) return;
      ids.delete(windowId);
      return chrome.storage.session.set({ figmafy_automation_windows: [...ids] });
    }).catch(() => {});
  });
  connect().catch(() => {});
}
