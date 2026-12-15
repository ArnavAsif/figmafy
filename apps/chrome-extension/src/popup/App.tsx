import { startVisualCapture } from './visualCapture.js';
import { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ChevronDown,
  ChevronUp,
  Crosshair,
  Eye,
  Globe,
  Layers,
  Maximize2,
  Scan,
  Settings,
  XCircle,
} from 'lucide-react';
import {
  APP_NAME,
  APP_VERSION,
  DEFAULT_CAPTURE_OPTIONS,
  type CaptureInteractiveState,
  type CaptureMode,
  type CaptureOptions,
  type ViewportPreset,
  type Web2FigmaDocument,
} from '@web2figma/shared-schema';
import type {
  ActiveTabInfo,
  CaptureProgressEvent,
  ExtensionMessage,
  StoredCaptureState,
} from '../utils/messages.js';
import { CapturePreview } from './components/CapturePreview.js';
import { Logo } from './components/Logo.js';
import { SettingsPanel } from './components/SettingsPanel.js';

const STORAGE_OPTIONS_KEY = 'web2figma_options_v1';
const STORAGE_THEME_KEY = 'web2figma_theme_v1';

const VIEWPORT_OPTIONS: Array<{ id: ViewportPreset; label: string }> = [
  { id: 'current', label: 'Current Tab' },
  { id: 'desktop', label: 'Desktop 1440px' },
  { id: 'laptop', label: 'Laptop 1280px' },
  { id: 'tablet', label: 'Tablet 768px' },
  { id: 'mobile', label: 'Mobile 390px' },
  { id: 'custom', label: 'Custom' },
];

const OPTION_TOGGLES: Array<{ key: keyof CaptureOptions; label: string }> = [
  { key: 'highFidelityMode', label: 'High fidelity mode' },
  { key: 'pauseAnimations', label: 'Pause animations' },
  { key: 'waitForFontsAndImages', label: 'Wait fonts & images' },
  { key: 'preserveEditableText', label: 'Preserve editable text' },
  { key: 'generateAutoLayoutHints', label: 'Smart Auto Layout' },
  { key: 'includeImages', label: 'Include images' },
  { key: 'includeSvgs', label: 'Include SVGs' },
  { key: 'includeBackgroundImages', label: 'Background images' },
  { key: 'includeBordersAndShadows', label: 'Borders & shadows' },
  { key: 'includeShadowDom', label: 'Shadow DOM' },
];

const CAPTURE_STATE_OPTIONS: Array<{ id: CaptureInteractiveState; label: string }> = [
  { id: 'current', label: 'Current Visual State' },
  { id: 'hover', label: 'Hover State (3s prep)' },
  { id: 'dropdown-open', label: 'Open Dropdown (3s prep)' },
  { id: 'menu-open', label: 'Open Nav Menu (3s prep)' },
  { id: 'modal-open', label: 'Open Modal (3s prep)' },
  { id: 'accordion-open', label: 'Expanded Accordion (3s prep)' },
  { id: 'tab-selected', label: 'Selected Tab (3s prep)' },
];

export function App() {
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const [showSettings, setShowSettings] = useState(false);
  const [showOptions, setShowOptions] = useState(true);
  const [tabInfo, setTabInfo] = useState<ActiveTabInfo | null>(null);
  const [options, setOptions] = useState<CaptureOptions>(DEFAULT_CAPTURE_OPTIONS);
  const [status, setStatus] = useState<StoredCaptureState['status']>('idle');
  const [progress, setProgress] = useState<CaptureProgressEvent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [capturedDoc, setCapturedDoc] = useState<Web2FigmaDocument | null>(null);

  const visualController = useRef<AbortController | null>(null);
  const canRecord = options.viewportPreset === 'current' &&
    (options.mode === 'full-page' || options.mode === 'visible-viewport');

  // Sync theme to document root
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  // Load persisted settings, active tab info, and any completed background capture (e.g. from section picker)
  useEffect(() => {
    chrome.storage.local
      .get([STORAGE_OPTIONS_KEY, STORAGE_THEME_KEY])
      .then((res) => {
        if (res[STORAGE_OPTIONS_KEY]) {
          const merged = { ...DEFAULT_CAPTURE_OPTIONS, ...res[STORAGE_OPTIONS_KEY] };
          // Automatically upgrade legacy v1.0-v1.7 default limits so existing users capture 100% of long pages
          if (merged.maxNodes === 4000) merged.maxNodes = DEFAULT_CAPTURE_OPTIONS.maxNodes;
          if (merged.maxScrollSteps === 25 || merged.maxScrollSteps === 45) {
            merged.maxScrollSteps = DEFAULT_CAPTURE_OPTIONS.maxScrollSteps;
          }
          if (merged.maxDepth === 32) merged.maxDepth = DEFAULT_CAPTURE_OPTIONS.maxDepth;
          setOptions(merged);
        }
        if (res[STORAGE_THEME_KEY] === 'dark' || res[STORAGE_THEME_KEY] === 'light') {
          setTheme(res[STORAGE_THEME_KEY]);
        }
      })
      .catch(() => {});

    chrome.runtime
      .sendMessage({ type: 'GET_ACTIVE_TAB_INFO' } satisfies ExtensionMessage)
      .then((resp) => {
        if (resp?.ok && resp.info) setTabInfo(resp.info);
      })
      .catch(() => {});

    chrome.runtime
      .sendMessage({ type: 'GET_CAPTURE_STATE' } satisfies ExtensionMessage)
      .then((resp) => {
        if (resp?.ok && resp.state) {
          const st = resp.state as StoredCaptureState;
          setStatus(st.status);
          if (st.progress) setProgress(st.progress);
          if (st.error) setError(st.error);
          if (st.document) setCapturedDoc(st.document);
        }
      })
      .catch(() => {});

    const listener = (msg: ExtensionMessage) => {
      if (msg.type === 'CAPTURE_PROGRESS') {
        // The capture is exportable only after the complete document has arrived.
        setProgress(msg.progress.stage === 'COMPLETED'
          ? { ...msg.progress, message: 'Receiving captured layers and images...' }
          : msg.progress);
      } else if (msg.type === 'CAPTURE_READY' && !visualController.current) {
        // The popup may have reopened in the middle of a full-page capture.
        chrome.runtime.sendMessage({ type: 'GET_CAPTURE_STATE' } satisfies ExtensionMessage)
          .then(({ state }) => {
            if (state?.document && state.status === 'completed') {
              setCapturedDoc(state.document);
              setStatus('completed');
            }
          }).catch(() => {});
      } else if (msg.type === 'SECTION_CAPTURE_COMPLETE') {
        setCapturedDoc(msg.document);
        setStatus('completed');
        setError(null);
      } else if (msg.type === 'SECTION_CAPTURE_ERROR') {
        setStatus('error');
        setError(msg.error);
      }
    };
    chrome.runtime.onMessage.addListener(listener);
    return () => chrome.runtime.onMessage.removeListener(listener);
  }, []);

  const persistOptions = (next: CaptureOptions) => {
    setOptions(next);
    chrome.storage.local.set({ [STORAGE_OPTIONS_KEY]: next }).catch(() => {});
  };

  const toggleTheme = () => {
    const next = theme === 'light' ? 'dark' : 'light';
    setTheme(next);
    chrome.storage.local.set({ [STORAGE_THEME_KEY]: next }).catch(() => {});
  };

  const handleModeChange = (mode: CaptureMode) => {
    // Section pickers always operate on the active live tab
    const nextViewport =
      mode === 'selected-section' || mode === 'multi-section' ? 'current' : options.viewportPreset;
    persistOptions({ ...options, mode, viewportPreset: nextViewport });
  };

  const handleStartCapture = async () => {
    if (!tabInfo || !tabInfo.accessible) return;
    setError(null);

    if (options.mode === 'selected-section' || options.mode === 'multi-section') {
      setStatus('selecting');
      const resp = await chrome.runtime.sendMessage({
        type: 'START_SECTION_PICKER',
        tabId: tabInfo.tabId,
        options,
      } satisfies ExtensionMessage);

      if (!resp?.ok) {
        setStatus('error');
        setError(resp?.error ?? 'Failed to start section picker.');
        return;
      }

      // Close popup so user can hover and click desired section(s) directly on the page
      window.close();
      return;
    }

    setStatus('capturing');
    setProgress({ stage: 'PREPARING', percent: 3, message: 'Starting capture...' });

    const controller = new AbortController();
    visualController.current = controller;
    try {
      if (canRecord && (options.recordMotion || options.browserReference)) {
        await startVisualCapture(tabInfo.tabId, controller.signal);
      }
      if (controller.signal.aborted) return;
      const resp = await chrome.runtime.sendMessage({
        type: 'REQUEST_CAPTURE',
        tabId: tabInfo.tabId,
        options,
      } satisfies ExtensionMessage);

      if (controller.signal.aborted) return;
      if (!resp?.ok || !resp.document) {
        setStatus('error');
        setError(resp?.error ?? 'Capture failed.');
        return;
      }

      setCapturedDoc(resp.document);
      setStatus('completed');
    } catch (err) {
      if (controller.signal.aborted) return;
      setStatus('error');
      setError(err instanceof Error ? err.message : 'Unexpected capture error.');
    } finally {
      controller.abort();
      if (visualController.current === controller) visualController.current = null;
    }
  };

  const handleCancel = async () => {
    visualController.current?.abort();
    await chrome.runtime.sendMessage({
      type: 'CANCEL_CAPTURE',
      tabId: tabInfo?.tabId,
    } satisfies ExtensionMessage);
    setStatus('idle');
    setProgress(null);
    setError(null);
  };

  const handleReset = async () => {
    await chrome.runtime.sendMessage({ type: 'CLEAR_CAPTURE_STATE' } satisfies ExtensionMessage);
    setCapturedDoc(null);
    setStatus('idle');
    setProgress(null);
    setError(null);
  };

  const statusText =
    status === 'capturing'
      ? 'Capturing'
      : status === 'selecting'
        ? 'Selecting'
        : status === 'completed'
          ? 'Ready to Export'
          : status === 'error'
            ? 'Error'
            : 'Ready';

  const statusDotClass =
    status === 'capturing' || status === 'selecting'
      ? 'status-dot busy'
      : status === 'error'
        ? 'status-dot error'
        : 'status-dot';

  const displayVersion =
    (typeof chrome !== 'undefined' && chrome.runtime?.getManifest?.()?.version) || APP_VERSION;

  return (
    <div className="app-shell">
      <header className="header">
        <div className="brand">
          <Logo size={24} />
          <span className="brand-name">
            {APP_NAME} {displayVersion}
          </span>
        </div>
        <div className="header-actions">
          <span className="status-pill">
            <span className={statusDotClass} />
            {statusText}
          </span>
          <button
            type="button"
            className={`icon-btn ${showSettings ? 'active' : ''}`}
            title="Settings"
            onClick={() => setShowSettings((v) => !v)}
          >
            <Settings size={15} />
          </button>
        </div>
      </header>

      <main className="content">
        {showSettings ? (
          <SettingsPanel
            theme={theme}
            onToggleTheme={toggleTheme}
            options={options}
            onChangeOptions={persistOptions}
            onClose={() => setShowSettings(false)}
          />
        ) : capturedDoc && status === 'completed' ? (
          <CapturePreview document={capturedDoc} onRecapture={handleReset} />
        ) : (
          <>
            {/* Current Website Card */}
            <section className="card">
              <div className="section-label">
                <span>Current Website</span>
                {tabInfo && (
                  <span className={`badge ${tabInfo.accessible ? 'ok' : 'blocked'}`}>
                    {tabInfo.accessible ? 'Accessible' : 'Restricted'}
                  </span>
                )}
              </div>
              <div className="site-row">
                <div className="site-favicon">
                  {tabInfo?.favIconUrl ? (
                    <img src={tabInfo.favIconUrl} alt="" />
                  ) : (
                    <Globe size={15} color="var(--text-muted)" />
                  )}
                </div>
                <div className="site-meta">
                  <div className="site-title" title={tabInfo?.title}>
                    {tabInfo?.title ?? 'Detecting active tab...'}
                  </div>
                  <div className="site-domain" title={tabInfo?.url}>
                    {tabInfo?.domain ?? '—'}
                    {tabInfo?.windowWidth ? ` · ${tabInfo.windowWidth}px wide` : ''}
                  </div>
                </div>
              </div>
              {tabInfo && !tabInfo.accessible && tabInfo.restrictedReason && (
                <div className="alert danger" style={{ marginTop: 9 }}>
                  <AlertCircle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
                  <span>{tabInfo.restrictedReason}</span>
                </div>
              )}
            </section>

            {/* Capture Modes */}
            <section className="card">
              <div className="section-label">
                <span>Capture Mode</span>
              </div>
              <div className="mode-grid" style={{ gridTemplateColumns: 'repeat(4, 1fr)' }}>
                <button
                  type="button"
                  className={`mode-btn ${options.mode === 'full-page' ? 'selected' : ''}`}
                  onClick={() => handleModeChange('full-page')}
                >
                  <Maximize2 size={15} />
                  <span>Full Page</span>
                </button>
                <button
                  type="button"
                  className={`mode-btn ${options.mode === 'selected-section' ? 'selected' : ''}`}
                  onClick={() => handleModeChange('selected-section')}
                >
                  <Crosshair size={15} />
                  <span>Section</span>
                </button>
                <button
                  type="button"
                  className={`mode-btn ${options.mode === 'multi-section' ? 'selected' : ''}`}
                  onClick={() => handleModeChange('multi-section')}
                >
                  <Layers size={15} />
                  <span>Multi</span>
                </button>
                <button
                  type="button"
                  className={`mode-btn ${options.mode === 'visible-viewport' ? 'selected' : ''}`}
                  onClick={() => handleModeChange('visible-viewport')}
                >
                  <Eye size={15} />
                  <span>Viewport</span>
                </button>
              </div>
            </section>

            {/* Responsive Viewport Options */}
            <section className="card">
              <div className="section-label">
                <span>Viewport Width</span>
                {options.viewportPreset !== 'current' && (
                  <span className="badge warn">Simulated Window</span>
                )}
              </div>
              <div className="viewport-pills">
                {VIEWPORT_OPTIONS.map((vp) => {
                  const disabled =
                    (options.mode === 'selected-section' || options.mode === 'multi-section') &&
                    vp.id !== 'current';
                  return (
                    <button
                      key={vp.id}
                      type="button"
                      disabled={disabled}
                      className={`pill-btn ${options.viewportPreset === vp.id ? 'selected' : ''}`}
                      style={disabled ? { opacity: 0.45, cursor: 'not-allowed' } : undefined}
                      onClick={() => persistOptions({ ...options, viewportPreset: vp.id })}
                    >
                      {vp.label}
                    </button>
                  );
                })}
              </div>

              {options.viewportPreset === 'custom' && (
                <div className="custom-width-row">
                  <label htmlFor="custom-vp-width" style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                    Custom width (px):
                  </label>
                  <input
                    id="custom-vp-width"
                    type="number"
                    className="input"
                    min={320}
                    max={2560}
                    value={options.customViewportWidth ?? 1440}
                    onChange={(e) =>
                      persistOptions({
                        ...options,
                        customViewportWidth: Math.max(
                          320,
                          Math.min(2560, Number(e.target.value) || 1440),
                        ),
                      })
                    }
                  />
                </div>
              )}

              <p className="hint-text">
                {options.viewportPreset === 'current'
                  ? 'Captures the active tab exactly as currently rendered in Chrome.'
                  : 'Opens a temporary Chrome window resized to this width so CSS responsive breakpoints genuinely re-render before capture.'}
              </p>
            </section>

            {/* Interactive State & Animation Stability */}
            <section className="card">
              <div className="section-label">
                <span>State & Animation Mode</span>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
                <select
                  className="input"
                  style={{ width: '100%' }}
                  value={options.animationMode ?? (options.pauseAnimations === false ? 'current-state' : 'stable')}
                  onChange={(e) => {
                    const mode = e.target.value as 'stable' | 'current-state';
                    persistOptions({
                      ...options,
                      animationMode: mode,
                      pauseAnimations: mode === 'stable',
                    });
                  }}
                >
                  <option value="stable">Stable Capture Mode (Pause Animations)</option>
                  <option value="current-state">Current Animation State (Live Frame)</option>
                </select>
                <select
                  className="input"
                  style={{ width: '100%' }}
                  value={options.captureState ?? 'current'}
                  onChange={(e) => {
                    const nextState = e.target.value as CaptureInteractiveState;
                    persistOptions({
                      ...options,
                      captureState: nextState,
                      stateCaptureDelayMs: nextState === 'current' ? 0 : 3000,
                    });
                  }}
                >
                  {CAPTURE_STATE_OPTIONS.map((st) => (
                    <option key={st.id} value={st.id}>
                      {st.label}
                    </option>
                  ))}
                </select>
              </div>
              {canRecord && (
                <div style={{ marginTop: 10 }}>
                  <label className="checkbox-item">
                    <input type="checkbox" checked={!!options.recordMotion}
                      onChange={(e) => persistOptions({ ...options, recordMotion: e.target.checked })} />
                    Record motion - 4s GIF of visible changes
                  </label>
                  <label className="checkbox-item">
                    <input type="checkbox" checked={!!options.browserReference}
                      onChange={(e) => persistOptions({ ...options, browserReference: e.target.checked })} />
                    Browser reference - screenshot over editable layers
                  </label>
                  <p className="hint-text">
                    Keep this popup open. Motion records one area. Full Page checks another animated section if the first view is still.
                    Hide the reference layer to edit. Use Present in Figma for playback.
                  </p>
                </div>
              )}
              {!canRecord && (
                <p className="hint-text">For motion recording, choose Current Tab with Full Page or Viewport.</p>
              )}
              {options.captureState && options.captureState !== 'current' && (
                <p className="hint-text">
                  Gives a 3-second countdown so you can safely open/hover the element on the page
                  without executing untrusted scripts.
                </p>
              )}
            </section>

            {/* Capture Options */}
            <section className="card">
              <button
                type="button"
                className="accordion-trigger"
                onClick={() => setShowOptions((v) => !v)}
              >
                <span>Capture Options</span>
                {showOptions ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
              </button>
              {showOptions && (
                <div className="options-grid">
                  {OPTION_TOGGLES.map(({ key, label }) => (
                    <label key={key} className="checkbox-item">
                      <input
                        type="checkbox"
                        checked={Boolean(options[key])}
                        onChange={(e) => {
                          const checked = e.target.checked;
                          if (key === 'pauseAnimations') {
                            persistOptions({
                              ...options,
                              pauseAnimations: checked,
                              animationMode: checked ? 'stable' : 'current-state',
                            });
                          } else {
                            persistOptions({
                              ...options,
                              [key]: checked,
                            });
                          }
                        }}
                      />
                      <span>{label}</span>
                    </label>
                  ))}
                </div>
              )}
            </section>

            {error && (
              <div className="alert danger">
                <AlertCircle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
                <span>{error}</span>
              </div>
            )}

            {status === 'selecting' && (
              <div className="alert info">
                <Crosshair size={15} style={{ flexShrink: 0, marginTop: 1 }} />
                <span>
                  Section picker is active on the page. Click any section to capture it, then reopen
                  {APP_NAME} to export.
                </span>
              </div>
            )}

            {/* Progress or Primary Action */}
            {status === 'capturing' ? (
              <div className="card progress-box">
                <div className="progress-row">
                  <span>{progress?.message ?? 'Capturing webpage...'}</span>
                  <strong>{progress?.percent ?? 10}%</strong>
                </div>
                <div className="progress-track">
                  <div
                    className="progress-fill"
                    style={{ width: `${Math.max(4, progress?.percent ?? 10)}%` }}
                  />
                </div>
                <button type="button" className="btn btn-danger-ghost" onClick={handleCancel}>
                  <XCircle size={15} />
                  Cancel Capture
                </button>
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={!tabInfo?.accessible}
                  onClick={handleStartCapture}
                >
                  {options.mode === 'selected-section' ? (
                    <>
                      <Crosshair size={15} />
                      Pick Section on Page
                    </>
                  ) : options.mode === 'multi-section' ? (
                    <>
                      <Layers size={15} />
                      Pick Multiple Sections on Page
                    </>
                  ) : (
                    <>
                      <Scan size={15} />
                      Capture Website
                    </>
                  )}
                </button>
                {status === 'selecting' && (
                  <button type="button" className="btn btn-secondary" onClick={handleCancel}>
                    Cancel Section Picker
                  </button>
                )}
              </div>
            )}
          </>
        )}
      </main>
    </div>
  );
}
