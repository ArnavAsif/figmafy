import { editableCaptureOptions, restoreCaptureOptions } from './captureOptions.js';
import { workArea } from './captureWindow.js';
import { NumberField } from './components/NumberField.js';
import { hasPageMotion } from './visualCapture.js';
import { framedSite } from '../background/framedSite.js';
import { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Crosshair,
  AppWindow, ArrowRight, Check, Laptop, Monitor, Moon, Smartphone, Sun, Tablet,
  Globe,
  Layers,
  Ruler,
  Scan,
  Settings,
  XCircle,
} from 'lucide-react';
import {
  APP_NAME,
  APP_VERSION,
  DEFAULT_CAPTURE_OPTIONS,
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
import { ModeArt, TabArt } from './components/CaptureArt.js';
import { Logo } from './components/Logo.js';
import { SettingsPanel } from './components/SettingsPanel.js';

const STORAGE_OPTIONS_KEY = 'web2figma_options_v1';
const STORAGE_THEME_KEY = 'web2figma_theme_v1';

const MODES = [
  ['full-page', 'Full Page'], ['selected-section', 'Section'],
  ['multi-section', 'Multi'], ['visible-viewport', 'Viewport'],
] as const;

const VIEWPORT_OPTIONS: Array<{ id: ViewportPreset; label: string; icon: typeof Monitor; width?: number }> = [
  { id: 'current', label: 'Current tab', icon: AppWindow },
  { id: 'desktop', label: 'Desktop', icon: Monitor, width: 1440 },
  { id: 'laptop', label: 'Laptop', icon: Laptop, width: 1280 },
  { id: 'tablet', label: 'Tablet', icon: Tablet, width: 768 },
  { id: 'mobile', label: 'Mobile', icon: Smartphone, width: 390 },
  { id: 'custom', label: 'Custom', icon: Ruler },
];

export function App() {
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const [showSettings, setShowSettings] = useState(false);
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
          const merged = restoreCaptureOptions(res[STORAGE_OPTIONS_KEY]);
          // Automatically upgrade legacy v1.0-v1.7 default limits so existing users capture 100% of long pages
          if ([4000, 12000].includes(merged.maxNodes)) merged.maxNodes = DEFAULT_CAPTURE_OPTIONS.maxNodes;
          if ([25, 45, 70].includes(merged.maxScrollSteps)) {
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
      if (msg.type === 'CAPTURE_PROGRESS' && msg.automationId) {
        // Claude-driven captures run in their own window; keep this popup's state.
        return;
      } else if (msg.type === 'CAPTURE_PROGRESS') {
        // The capture is exportable only after the complete document has arrived.
        setProgress(msg.progress.stage === 'COMPLETED'
          ? { ...msg.progress, message: 'Receiving captured layers and images...' }
          : msg.progress);
      } else if (msg.type === 'CAPTURE_READY' && !visualController.current) {
        // The popup may have reopened in the middle of a full-page capture.
        chrome.runtime.sendMessage({ type: 'GET_CAPTURE_STATE', watching: true } satisfies ExtensionMessage)
          .then(({ state }) => {
            if (state?.document && state.status === 'completed') {
              setCapturedDoc(state.document);
              setStatus('completed');
            } else if (state?.status === 'error') {
              setStatus('error');
              setError(state.error ?? 'Capture failed.');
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
    chrome.storage.local.set({ [STORAGE_OPTIONS_KEY]: editableCaptureOptions(next) }).catch(() => {});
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

    // The current handler retains the selected options for this capture only.
    setOptions(editableCaptureOptions(options));
    setStatus('capturing');
    setProgress({ stage: 'PREPARING', percent: 3, message: 'Starting capture...' });

    // Other widths are captured in a tab of their own, which needs website
    // access. Chrome only asks during this click, and only the first time.
    // So is a website that this page only shows in a frame (theme previews).
    const framed = options.mode === 'full-page' && await framedSite(tabInfo.tabId);
    if (options.viewportPreset !== 'current' || framed) {
      const granted = await chrome.permissions.request({ origins: ['<all_urls>'] }).catch(() => false);
      if (!granted) {
        setStatus('error');
        setError(`${framed ? `This page only shows ${new URL(framed.url).hostname} in a frame. Capturing that website` : 'Capturing at another width'} needs website access. Click Capture Website again and choose Allow.`);
        return;
      }
    }

    const controller = new AbortController();
    visualController.current = controller;
    try {
      let recordMotion = canRecord && options.motionMode === 'always';
      if (canRecord && options.motionMode === 'auto') {
        const results = await chrome.scripting.executeScript({
          target: { tabId: tabInfo.tabId }, func: hasPageMotion, args: [options.mode === 'full-page'],
        }).catch(() => []);
        recordMotion = results[0]?.result === true;
      }
      if (controller.signal.aborted) return;
      const resp = await chrome.runtime.sendMessage({
        type: 'REQUEST_CAPTURE',
        tabId: tabInfo.tabId,
        workArea: workArea(),
        options: canRecord ? { ...options, recordMotion } : editableCaptureOptions(options),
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
          <Logo size={30} />
          <span className="brand-name">{APP_NAME}</span>
          <span className="version">v{displayVersion}</span>
        </div>
        <div className="header-actions">
          <span className="status-pill" role="status">
            <span className={statusDotClass} />
            {statusText}
          </span>
          <button type="button" className="icon-btn" onClick={toggleTheme}
            title={theme === 'dark' ? 'Use light theme' : 'Use dark theme'}>
            {theme === 'dark' ? <Sun size={17} /> : <Moon size={17} />}
          </button>
          <button
            type="button"
            className={`icon-btn ${showSettings ? 'active' : ''}`}
            title="Settings"
            onClick={() => setShowSettings((v) => !v)}
          >
            <Settings size={17} />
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
            <section aria-label="Current website">
              <div className="tab-banner">
                <TabArt />
                <div className="site-meta">
                  <div className="tab-caption">{tabInfo && !tabInfo.accessible ? 'Restricted tab' : 'Active tab'}</div>
                  <div className="site-row">
                    {tabInfo?.favIconUrl ? <img src={tabInfo.favIconUrl} alt="" /> : <Globe size={18} />}
                    <strong title={tabInfo?.url}>{tabInfo?.domain || 'Current website'}</strong>
                  </div>
                  <div className="site-title" title={tabInfo?.title}>
                    {tabInfo?.title ?? 'Detecting active tab?'}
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

            <section>
              <h2>Capture mode</h2>
              <div className="mode-grid" role="group" aria-label="Capture mode">
                {MODES.map(([mode, label]) => (
                  <button type="button" key={mode} className="mode-btn" aria-pressed={options.mode === mode}
                    onClick={() => handleModeChange(mode)}>
                    <ModeArt mode={mode} />
                    {label}
                    {options.mode === mode && <Check aria-hidden="true" className="mode-check" size={14} strokeWidth={3} />}
                  </button>
                ))}
              </div>
            </section>

            <section>
              <h2>
                <span>Viewport width</span>
                {options.viewportPreset !== 'current' && (
                  <span className="badge warn" title="The page opens at the selected width in a background tab, which closes when the capture is done">
                    Background tab
                  </span>
                )}
                {options.viewportPreset === 'current' && tabInfo?.windowWidth && <small>{tabInfo.windowWidth}px</small>}
              </h2>
              <div className="viewport-pills" role="group" aria-label="Viewport width">
                {VIEWPORT_OPTIONS.map((vp) => {
                  const disabled =
                    (options.mode === 'selected-section' || options.mode === 'multi-section') &&
                    vp.id !== 'current';
                  return (
                    <button
                      key={vp.id}
                      type="button"
                      disabled={disabled}
                      className="pill-btn"
                      aria-pressed={options.viewportPreset === vp.id}
                      onClick={() => persistOptions({ ...options, viewportPreset: vp.id })}
                    >
                      <vp.icon size={15} aria-hidden="true" />
                      <span>{vp.label}</span>
                      {vp.width && <small>{vp.width}px</small>}
                    </button>
                  );
                })}
              </div>

              {options.viewportPreset === 'custom' && (
                <div className="custom-width-row">
                  <label htmlFor="custom-vp-width" style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                    Width (320-2560 px)
                  </label>
                  <NumberField id="custom-vp-width" label="Custom width in pixels" min={320} max={2560}
                    value={options.customViewportWidth ?? 1440}
                    onCommit={customViewportWidth => persistOptions({ ...options, customViewportWidth })} />
                </div>
              )}

            </section>

            {options.viewportPreset !== 'current' && (
              <p className="hint-text" style={{ marginTop: 0 }}>
                You can keep working in other tabs and apps. The Figmafy icon shows the progress. Chrome shows a
                &quot;started debugging&quot; bar until the capture is done; leave it open.
              </p>
            )}

            {canRecord && options.motionMode !== 'off' && (
              <p className="hint-text" style={{ marginTop: 0 }}>
                {options.motionMode === 'always' ? 'Motion recording on.' : 'Auto-records detected motion as GIFs.'} Keep this tab active.
              </p>
            )}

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
              <div className="capture-footer">
                <button
                  type="button"
                  className="btn btn-primary capture-action"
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
                      <Scan size={18} />
                      Capture Website
                    </>
                  )}
                  <ArrowRight className="action-arrow" size={18} />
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
