import { useEffect, useState } from 'react';
import { Link2, PlugZap, Power, ShieldCheck, Unlink } from 'lucide-react';
import type {
  ExtensionMessage,
  McpAutomationSettings,
  McpAutomationStatus,
} from '../../utils/messages.js';

const STATE_LABEL: Record<McpAutomationStatus['state'], { text: string; tone: 'ok' | 'warn' | 'blocked' }> = {
  disabled: { text: 'Off', tone: 'warn' },
  unpaired: { text: 'Not paired', tone: 'warn' },
  connecting: { text: 'Connecting…', tone: 'warn' },
  connected: { text: 'Connected', tone: 'ok' },
  disconnected: { text: 'Disconnected', tone: 'blocked' },
  error: { text: 'Not found', tone: 'blocked' },
};

async function send<T>(msg: ExtensionMessage): Promise<T> {
  const response = await chrome.runtime.sendMessage(msg);
  if (!response?.ok) throw new Error(response?.error ?? 'No response from Figmafy.');
  return response.result as T;
}

/** Settings > MCP Automation: lets Claude drive captures through the local Figmafy MCP server. */
export function McpAutomationSection() {
  const [status, setStatus] = useState<McpAutomationStatus | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; tone: 'info' | 'danger' | 'success' } | null>(null);

  useEffect(() => {
    send<McpAutomationStatus>({ type: 'MCP_GET_STATUS' }).then(setStatus).catch(() => {});
    const listener = (msg: ExtensionMessage) => {
      if (msg.type === 'MCP_STATUS') setStatus(msg.status);
    };
    chrome.runtime.onMessage.addListener(listener);
    return () => chrome.runtime.onMessage.removeListener(listener);
  }, []);

  const update = async (settings: Partial<McpAutomationSettings>) => {
    setNote(null);
    try {
      setStatus(await send<McpAutomationStatus>({ type: 'MCP_UPDATE_SETTINGS', settings }));
    } catch (error) {
      setNote({ text: error instanceof Error ? error.message : String(error), tone: 'danger' });
    }
  };

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setNote(null);
    try {
      await work();
    } catch (error) {
      setNote({ text: error instanceof Error ? error.message : String(error), tone: 'danger' });
    } finally {
      setBusy(false);
    }
  };

  const pairDevice = () => run(async () => {
    const result = await send<{ ok: boolean; error?: string; status: McpAutomationStatus }>({ type: 'MCP_PAIR', code });
    setStatus(result.status);
    if (!result.ok) throw new Error(result.error ?? 'Pairing failed.');
    setCode('');
    setNote({ text: 'Paired. Claude can now capture websites through Figmafy.', tone: 'success' });
  });

  const test = () => run(async () => {
    const result = await send<{ ok: boolean; error?: string; ms?: number }>({ type: 'MCP_TEST' });
    if (!result.ok) throw new Error(result.error ?? 'Connection test failed.');
    setNote({ text: `Connection works (${result.ms} ms round trip).`, tone: 'success' });
  });

  // Permission prompts must come from this click, so request it here in the popup.
  const allowAccess = () => run(async () => {
    const granted = await chrome.permissions.request({ origins: ['<all_urls>'] });
    setNote(granted
      ? { text: 'Website access granted. Figmafy only opens pages Claude asks for while automation is on.', tone: 'success' }
      : { text: 'Website access was not granted. Automated captures need it.', tone: 'danger' });
    setStatus(await send<McpAutomationStatus>({ type: 'MCP_GET_STATUS' }));
  });

  if (!status) return null;
  const { settings } = status;
  const label = STATE_LABEL[status.state];
  const showPair = settings.enabled && (!status.paired || status.state === 'unpaired');

  return (
    <section className="mcp-section" aria-labelledby="mcp-title">
      <div className="section-label">
        <span id="mcp-title">MCP Automation</span>
        <span className={`badge ${label.tone}`} role="status">{label.text}</span>
      </div>
      <p className="settings-desc" style={{ marginTop: 0 }}>
        Let Claude capture websites and send them to the Figmafy Figma plugin through the local Figmafy MCP server. Nothing leaves your computer.
      </p>

      <label className="settings-row checkbox-item">
        Enable MCP Automation
        <input type="checkbox" checked={settings.enabled} onChange={e => void update({ enabled: e.target.checked })} />
      </label>

      {settings.enabled && (
        <>
          <div className="settings-row">
            <div>
              <div className="settings-title">MCP server</div>
              <div className="settings-desc">
                {status.state === 'connected'
                  ? `localhost:${status.port} · Figmafy MCP ${status.serverVersion}`
                  : status.error ?? 'Start Claude with Figmafy configured.'}
              </div>
            </div>
          </div>

          <div className="settings-row">
            <div>
              <div className="settings-title">Website access</div>
              <div className="settings-desc">Needed to open and capture the pages Claude requests.</div>
            </div>
            {status.hostPermission ? (
              <span className="badge ok"><ShieldCheck size={12} /> Allowed</span>
            ) : (
              <button type="button" className="btn btn-primary" style={{ width: 'auto' }} disabled={busy} onClick={() => void allowAccess()}>
                Allow website access
              </button>
            )}
          </div>

          {showPair && (
            <div className="settings-row" style={{ alignItems: 'flex-end' }}>
              <div style={{ flex: 1 }}>
                <label className="settings-title" htmlFor="mcp-code">Pairing code</label>
                <div className="settings-desc">Ask Claude for a pairing code, or run <code>npx -y @figmafy/mcp pair</code>.</div>
                <input id="mcp-code" className="input" style={{ marginTop: 6, width: '100%', textTransform: 'uppercase' }}
                  placeholder="ABCD-2345" autoComplete="off" spellCheck={false} maxLength={12}
                  value={code} onChange={e => setCode(e.target.value)} />
              </div>
              <button type="button" className="btn btn-primary" style={{ width: 'auto' }}
                disabled={busy || code.replace(/[^a-z0-9]/gi, '').length < 8} onClick={() => void pairDevice()}>
                <Link2 size={14} /> Pair device
              </button>
            </div>
          )}

          <div className="settings-row">
            <div>
              <div className="settings-title">Server port</div>
              <div className="settings-desc">Automatic tries 3847-3850.</div>
            </div>
            <select className="input" aria-label="Server port" value={String(settings.port)}
              onChange={e => void update({ port: e.target.value === 'auto' ? 'auto' : Number(e.target.value) })}>
              <option value="auto">Automatic</option>
              {[3847, 3848, 3849, 3850].map(p => <option key={p} value={p}>{p}</option>)}
            </select>
          </div>

          <label className="settings-row checkbox-item">
            Reconnect automatically
            <input type="checkbox" checked={settings.autoReconnect} onChange={e => void update({ autoReconnect: e.target.checked })} />
          </label>
          <label className="settings-row checkbox-item">
            Allow batch capture (several pages per request)
            <input type="checkbox" checked={settings.allowBatch} onChange={e => void update({ allowBatch: e.target.checked })} />
          </label>
          <div className="settings-row">
            <div>
              <div className="settings-title">Default viewport</div>
              <div className="settings-desc">Used when Claude does not choose a width.</div>
            </div>
            <select className="input" aria-label="Default viewport" value={settings.defaultViewport}
              onChange={e => void update({ defaultViewport: e.target.value as McpAutomationSettings['defaultViewport'] })}>
              <option value="desktop">Desktop 1440px</option>
              <option value="laptop">Laptop 1280px</option>
              <option value="tablet">Tablet 768px</option>
              <option value="mobile">Mobile 390px</option>
            </select>
          </div>

          {status.activeTask && (
            <div className="alert info" role="status">
              <span>{status.activeTask.message} ({status.activeTask.percent}%)</span>
            </div>
          )}

          <div className="mcp-actions">
            <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => void test()}>
              <PlugZap size={14} /> Test connection
            </button>
            <button type="button" className="btn btn-secondary" disabled={busy}
              onClick={() => void run(async () => setStatus(await send<McpAutomationStatus>({ type: 'MCP_DISCONNECT' })))}>
              <Power size={14} /> Disconnect
            </button>
            {status.paired && (
              <button type="button" className="btn btn-secondary" disabled={busy}
                onClick={() => void run(async () => setStatus(await send<McpAutomationStatus>({ type: 'MCP_FORGET' })))}>
                <Unlink size={14} /> Forget pairing
              </button>
            )}
          </div>
        </>
      )}

      {note && <div className={`alert ${note.tone}`} role="status" style={{ marginTop: 8 }}>{note.text}</div>}
    </section>
  );
}
