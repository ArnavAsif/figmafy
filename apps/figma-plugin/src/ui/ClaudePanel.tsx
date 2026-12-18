import { useEffect, useState } from 'react';
import { CheckCircle2, FileText, Link2, PlugZap, Power, RefreshCw, Unlink } from 'lucide-react';
import type { PluginBridge, PluginBridgeState } from './bridge.js';

const STATE_TEXT: Record<PluginBridgeState['state'], { text: string; tone: 'ok' | 'warn' | 'bad' }> = {
  disabled: { text: 'Off', tone: 'warn' },
  unpaired: { text: 'Not paired', tone: 'warn' },
  connecting: { text: 'Connecting…', tone: 'warn' },
  connected: { text: 'Connected', tone: 'ok' },
  disconnected: { text: 'Disconnected', tone: 'bad' },
  error: { text: 'Server not found', tone: 'bad' },
};

export function useBridgeState(bridge: PluginBridge): PluginBridgeState | null {
  const [state, setState] = useState<PluginBridgeState | null>(null);
  useEffect(() => bridge.subscribe(setState), [bridge]);
  return state;
}

/** Connection, pairing and import controls for Claude automation in this file. */
export function ClaudePanel({ bridge, state, onClose }: { bridge: PluginBridge; state: PluginBridgeState; onClose: () => void }) {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; tone: 'success' | 'danger' } | null>(null);

  const run = async (work: () => Promise<string | void>) => {
    setBusy(true);
    setNote(null);
    try {
      const message = await work();
      if (message) setNote({ text: message, tone: 'success' });
    } catch (error) {
      setNote({ text: error instanceof Error ? error.message : String(error), tone: 'danger' });
    } finally {
      setBusy(false);
    }
  };

  const status = STATE_TEXT[state.state];
  const showPair = state.enabled && (!state.paired || state.state === 'unpaired');

  return (
    <section className="card claude-panel" aria-labelledby="claude-title">
      <div className="section-label">
        <span id="claude-title">Claude automation</span>
        <button type="button" className="pill-btn" onClick={onClose}>Done</button>
      </div>
      <p className="panel-desc">
        Let Claude import website captures into this file through the Figmafy MCP server on your computer. Imports add new frames; existing layers are never changed.
      </p>

      <div className="claude-row">
        <span>Connection</span>
        <span className={`status-chip ${status.tone}`} role="status">{status.text}</span>
      </div>

      <label className="checkbox-row">
        <input type="checkbox" checked={state.enabled} disabled={busy}
          onChange={e => void run(() => bridge.setEnabled(e.target.checked))} />
        <span>Enable Claude automation</span>
      </label>

      {state.enabled && (
        <>
          <label className="checkbox-row">
            <input type="checkbox" checked={state.acceptImports} disabled={busy}
              onChange={e => void run(() => bridge.setAcceptImports(e.target.checked))} />
            <span>Accept imports from Claude in this file</span>
          </label>

          {state.file && (
            <div className="file-box">
              <FileText size={15} aria-hidden="true" />
              <div>
                <strong>{state.file.fileName}</strong>
                <div className="muted">Page: {state.file.currentPageName}{state.file.fileKey ? ' · link available to Claude' : ' · Claude cannot read this file\u2019s link'}</div>
              </div>
            </div>
          )}

          {showPair && (
            <div className="pair-box">
              <label htmlFor="pair-code" className="field-label">Pairing code</label>
              <div className="muted">Ask Claude for a pairing code, or run <code>npx -y @figmafy/mcp pair</code>.</div>
              <div className="pair-row">
                <input id="pair-code" className="text-input" placeholder="ABCD-2345" autoComplete="off" spellCheck={false}
                  maxLength={12} value={code} onChange={e => setCode(e.target.value)} />
                <button type="button" className="btn btn-primary" style={{ width: 'auto' }}
                  disabled={busy || code.replace(/[^a-z0-9]/gi, '').length < 8}
                  onClick={() => void run(async () => {
                    await bridge.pair(code);
                    setCode('');
                    return 'Paired with Figmafy MCP.';
                  })}>
                  <Link2 size={14} /> Pair
                </button>
              </div>
            </div>
          )}

          {state.activity && (
            <div className="alert info" role="status">
              <div style={{ flex: 1 }}>
                <div>{state.activity.label}</div>
                <div className="progress-track"><div className="progress-fill" style={{ width: `${Math.max(4, state.activity.percent)}%` }} /></div>
              </div>
            </div>
          )}

          {state.recent.length > 0 && (
            <div>
              <div className="field-label">Recent imports</div>
              <div className="list-box">
                {state.recent.map(r => (
                  <div key={`${r.at}-${r.frameName}`} className="list-item">
                    <CheckCircle2 size={12} aria-hidden="true" /> {r.frameName} on “{r.pageName}”{r.skipped ? ' (already there)' : ''}
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="claude-row">
            <label htmlFor="bridge-port" className="field-label" style={{ margin: 0 }}>Server port</label>
            <select id="bridge-port" className="text-input" style={{ width: 'auto' }} value={String(state.port)} disabled={busy}
              onChange={e => void run(() => bridge.setPort(e.target.value === 'auto' ? 'auto' : Number(e.target.value)))}>
              <option value="auto">Automatic</option>
              {[3847, 3848, 3849, 3850].map(p => <option key={p} value={p}>{p}</option>)}
            </select>
          </div>

          <div className="muted diag">
            {state.state === 'connected'
              ? `localhost:${state.connectedPort} · server ${state.serverVersion}${state.lastTestMs !== undefined ? ` · ${state.lastTestMs} ms` : ''}`
              : state.error ?? 'Claude must be running with Figmafy configured.'}
          </div>

          <div className="claude-actions">
            <button type="button" className="btn btn-secondary" disabled={busy}
              onClick={() => void run(async () => `Connection works (${await bridge.test()} ms).`)}>
              <PlugZap size={14} /> Test
            </button>
            <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => void run(() => bridge.reconnect())}>
              <RefreshCw size={14} /> Reconnect
            </button>
            <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => void run(() => bridge.setEnabled(false))}>
              <Power size={14} /> Disconnect
            </button>
            {state.paired && (
              <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => void run(() => bridge.forget())}>
                <Unlink size={14} /> Forget pairing
              </button>
            )}
          </div>
        </>
      )}

      {note && <div className={`alert ${note.tone}`} role="status">{note.text}</div>}
      <p className="muted" style={{ marginTop: 10 }}>
        Keep this plugin open while Claude works. Figma does not let other software open files or start plugins.
      </p>
    </section>
  );
}
