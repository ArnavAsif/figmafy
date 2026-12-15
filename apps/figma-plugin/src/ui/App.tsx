import { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ClipboardPaste,
  FileUp,
  Layers,
  RefreshCw,
  XCircle,
} from 'lucide-react';
import { importDesignFromZip } from '@web2figma/asset-manager';
import {
  APP_NAME,
  APP_VERSION,
  SCHEMA_VERSION,
  countDesignNodes,
  validateWeb2FigmaDocument,
  type Web2FigmaDocument,
} from '@web2figma/shared-schema';
import {
  DEFAULT_FIGMA_IMPORT_OPTIONS,
  type FigmaImportOptions,
  type ImportProgressPayload,
  type ImportSummaryReport,
  type PluginToUiMessage,
  type UiToPluginMessage,
} from '../messages.js';

interface LoadedPackage {
  sourceLabel: string;
  document: Web2FigmaDocument;
  binaryAssets: Record<string, Uint8Array>;
  svgAssets: Record<string, string>;
  parseWarnings: string[];
  totalNodes: number;
}

async function readCapture(file: File): Promise<LoadedPackage> {
  const sourceLabel = file.name;
  if (/\.zip$/i.test(sourceLabel)) {
    const bundle = await importDesignFromZip(await file.arrayBuffer());
    return {
      ...bundle, sourceLabel, parseWarnings: bundle.warnings,
      totalNodes: countDesignNodes(bundle.document.root),
    };
  }
  if (!/\.json$/i.test(sourceLabel)) {
    throw new Error('Choose a Figmafy ZIP or JSON. Use Drafts for .fig files.');
  }
  const result = validateWeb2FigmaDocument(JSON.parse(await file.text()));
  if (!result.valid || !result.sanitized) throw new Error(result.errors[0]?.message ?? 'Invalid design.');
  return {
    sourceLabel, document: result.sanitized, binaryAssets: {}, svgAssets: {},
    parseWarnings: result.warnings.map((warning) => warning.message),
    totalNodes: countDesignNodes(result.sanitized.root),
  };
}

const SCALE_PRESETS = [0.5, 0.75, 1, 1.5, 2];

function postToPlugin(msg: UiToPluginMessage): void {
  parent.postMessage({ pluginMessage: msg }, '*');
}

export function App() {
  const [tab, setTab] = useState<'file' | 'paste'>('file');
  const [dragOver, setDragOver] = useState(false);
  const [pastedJson, setPastedJson] = useState('');
  const [loaded, setLoaded] = useState<LoadedPackage | null>(null);
  const [options, setOptions] = useState<FigmaImportOptions>(DEFAULT_FIGMA_IMPORT_OPTIONS);
  const [error, setError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [progress, setProgress] = useState<ImportProgressPayload | null>(null);
  const [report, setReport] = useState<ImportSummaryReport | null>(null);

  const [queue, setQueue] = useState<File[]>([]);
  const [queueErrors, setQueueErrors] = useState<string[]>([]);
  const [reading, setReading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const msg = event.data?.pluginMessage as PluginToUiMessage | undefined;
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'CANVAS_CAPTURE') {
        const file = new File([new Uint8Array(msg.bytes)], msg.name);
        setQueue((pending) => [...pending, file]);
      } else if (msg.type === 'IMPORT_PROGRESS') {
        setProgress(msg.payload);
      } else if (msg.type === 'IMPORT_COMPLETE') {
        setImporting(false);
        setReport(msg.report);
      } else if (msg.type === 'IMPORT_ERROR') {
        setImporting(false);
        setQueueErrors((prev) => [...prev, msg.error]);
      } else if (msg.type === 'IMPORT_CANCELLED') {
        setQueue([]);
        setImporting(false);
        setProgress(null);
      }
    };

    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  const handleStartImport = (bundle: LoadedPackage, quick = false) => {
    setError(null);
    setReport(null);
    setImporting(true);
    setProgress({
      processed: 0, total: bundle.totalNodes, created: 0, failed: 0,
      message: 'Importing ' + bundle.sourceLabel,
    });
    postToPlugin({
      type: 'IMPORT_DESIGN',
      document: bundle.document,
      binaryAssets: bundle.binaryAssets,
      svgAssets: bundle.svgAssets,
      options: quick ? { ...options, applyAutoLayout: false } : options,
    });
  };

  const handleFile = async (file: File, immediate: boolean) => {
    setReading(true);
    setError(null);
    try {
      const bundle = await readCapture(file);
      setLoaded(bundle);
      setReport(null);
      if (immediate) handleStartImport(bundle, true);
    } catch (err) {
      const message = file.name + ' - ' + (err instanceof Error ? err.message : 'Unable to load capture.');
      if (immediate) setQueueErrors((prev) => [...prev, message]);
      else setError(message);
    } finally {
      setReading(false);
    }
  };

  // Start the next file only when the sandbox has acknowledged the previous one.
  useEffect(() => {
    const next = queue[0];
    if (next && !reading && !importing) {
      setQueue((pending) => pending.slice(1));
      void handleFile(next, true);
    }
  }, [queue, reading, importing]);

  const handleReset = () => {
    setQueueErrors([]);
    setLoaded(null);
    setReport(null);
    setProgress(null);
    setError(null);
    setPastedJson('');
  };

  const assetEntries = loaded ? Object.values(loaded.document.assets) : [];
  const embeddedAssetCount = assetEntries.filter(
    (a) => a.status === 'embedded' || a.status === 'inline-svg',
  ).length;

  return (
    <div
      className="plugin-shell"
      onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false); }}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        const files = Array.from(e.dataTransfer.files);
        setQueue((pending) => [...pending, ...files]);
      }}
    >
      <header className="header">
        <div className="brand">
          <svg width="24" height="24" viewBox="0 0 28 28" fill="none" aria-hidden="true">
            <rect width="28" height="28" rx="7" fill="#2563EB" />
            <rect x="6.5" y="6.5" width="15" height="15" rx="2.5" stroke="white" strokeWidth="2" />
            <rect x="11" y="11" width="6" height="6" rx="1.2" fill="white" />
            <circle cx="21" cy="21" r="2.2" fill="#93C5FD" />
          </svg>
          <div>
            <div className="brand-title">
              {APP_NAME} {APP_VERSION}
            </div>
            <div className="brand-sub">Editable Website Importer · 100% Local</div>
          </div>
        </div>
        {loaded && !importing && !reading && (
          <button type="button" className="pill-btn" onClick={handleReset}>
            Change File
          </button>
        )}
      </header>

      <main className="main">
        <div className={dragOver ? 'alert success' : 'alert info'}>
          {reading ? 'Reading capture...' : 'Drop ZIPs here or drop figmafy-*.zip on the canvas while this plugin is open.'}
          {queue.length > 0 && ' Queued ' + queue.length}
        </div>
        {queueErrors.length > 0 && (
          <div className="alert danger">
            <span>{queueErrors.join(' | ')}</span>
            <button className="pill-btn" onClick={() => setQueueErrors([])}>Dismiss</button>
          </div>
        )}
        {error && (
          <div className="alert danger">
            <AlertCircle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
            <span>{error}</span>
          </div>
        )}

        {/* Import Summary Report */}
        {report && (
          <section className="card">
            <div className="section-label">
              <span>Import Complete</span>
              <span className="badge">{(report.durationMs / 1000).toFixed(1)}s</span>
            </div>

            <div className="alert success" style={{ marginBottom: 10 }}>
              <CheckCircle2 size={16} style={{ flexShrink: 0, marginTop: 1 }} />
              <span>
                Created editable frame <strong>{report.rootFrameName}</strong> on the current page.
              </span>
            </div>

            <div className="stats-grid">
              <div className="stat-tile">
                <div className="stat-val">{report.createdCount}</div>
                <div className="stat-lbl">Created</div>
              </div>
              <div className="stat-tile">
                <div className="stat-val">{report.importedAssetsCount}</div>
                <div className="stat-lbl">Assets Imported</div>
              </div>
              <div className="stat-tile">
                <div className="stat-val">{report.missingAssets.length}</div>
                <div className="stat-lbl">Missing Assets</div>
              </div>
              <div className="stat-tile">
                <div className="stat-val">{report.failedCount}</div>
                <div className="stat-lbl">Node Errors</div>
              </div>
              <div className="stat-tile">
                <div className="stat-val">{report.fontFallbacks.length}</div>
                <div className="stat-lbl">Font Swaps</div>
              </div>
              <div className="stat-tile">
                <div className="stat-val">{report.textWrappingMismatches.length}</div>
                <div className="stat-lbl">Wrap Alerts</div>
              </div>
            </div>

            <p>{report.prototypeReady ? 'Open the prototype with Present.' : report.warnings.join(' ')}</p>
            {report.importErrors.length > 0 && (
              <div style={{ marginTop: 10 }}>
                <div className="section-label">Import Errors</div>
                <div className="list-box">
                  {report.importErrors.map((ie, i) => (
                    <div key={i} className="list-item">
                      <strong>{ie.nodeType} · {ie.nodeName}</strong>
                      {ie.assetId ? ` (${ie.assetId})` : ''}: {ie.reason}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {report.fontFallbacks.length > 0 && (
              <div style={{ marginTop: 10 }}>
                <div className="section-label">Font Fallbacks Used</div>
                <div className="list-box">
                  {report.fontFallbacks.map((fb, i) => (
                    <div key={i} className="list-item">
                      {fb.requested} → <strong>{fb.used}</strong> ({fb.count}×)
                    </div>
                  ))}
                </div>
              </div>
            )}

            {report.missingAssets.length > 0 && (
              <div style={{ marginTop: 10 }}>
                <div className="section-label">Missing / Unembedded Assets</div>
                <div className="list-box">
                  {report.missingAssets.map((m, i) => (
                    <div key={i} className="list-item">
                      {m}
                    </div>
                  ))}
                </div>
              </div>
            )}

            <button
              type="button"
              className="btn btn-secondary"
              style={{ marginTop: 12 }}
              onClick={handleReset}
            >
              <RefreshCw size={14} />
              Import Another Capture
            </button>
          </section>
        )}

        {/* Active Import Progress */}
        {importing && progress && (
          <section className="card">
            <div className="section-label">
              <span>Generating Editable Layers</span>
              <span>
                {progress.processed} / {progress.total}
              </span>
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{progress.message}</div>
            <div className="progress-track">
              <div
                className="progress-fill"
                style={{
                  width: `${Math.max(4, Math.round((progress.processed / Math.max(1, progress.total)) * 100))}%`,
                }}
              />
            </div>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                fontSize: 11.5,
                color: 'var(--text-muted)',
                marginBottom: 10,
              }}
            >
              <span>Created: {progress.created}</span>
              <span>Failed: {progress.failed}</span>
            </div>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => postToPlugin({ type: 'CANCEL_IMPORT' })}
            >
              <XCircle size={14} />
              Cancel Import
            </button>
          </section>
        )}

        {/* Step 1: Load JSON / ZIP or Paste JSON */}
        {!loaded && !importing && !report && (
          <>
            <div className="tabs">
              <button
                type="button"
                className={`tab-btn ${tab === 'file' ? 'active' : ''}`}
                onClick={() => setTab('file')}
              >
                <FileUp size={14} />
                Upload JSON / ZIP
              </button>
              <button
                type="button"
                className={`tab-btn ${tab === 'paste' ? 'active' : ''}`}
                onClick={() => setTab('paste')}
              >
                <ClipboardPaste size={14} />
                Paste Design JSON
              </button>
            </div>

            {tab === 'file' ? (
              <div
                className={`dropzone ${dragOver ? 'dragover' : ''}`}
                onClick={() => !reading && fileInputRef.current?.click()}
              >
                <FileUp size={26} color="var(--accent)" />
                <div className="dropzone-title">Drop a Figmafy .zip or .json file here</div>
                <div className="dropzone-sub">or click to review a file and adjust import settings</div>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".json,.zip,application/json,application/zip"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) void handleFile(file, false);
                    e.target.value = '';
                  }}
                />
              </div>
            ) : (
              <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div className="section-label">Paste Figmafy Design JSON</div>
                <textarea
                  className="json-textarea"
                  placeholder={`Paste JSON copied from the Figmafy Chrome Extension (starts with {"schemaVersion":"${SCHEMA_VERSION}",...})`}
                  value={pastedJson}
                  onChange={(e) => setPastedJson(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={reading || !pastedJson.trim()}
                  onClick={() => void handleFile(new File([pastedJson], 'Pasted.json'), false)}
                >
                  Validate & Preview Design
                </button>
              </div>
            )}
          </>
        )}

        {/* Step 2: Preview Loaded Capture & Configure Import */}
        {loaded && !importing && !report && (
          <>
            <section className="card">
              <div className="section-label">
                <span>Capture Metadata</span>
                <span className="badge">v{loaded.document.schemaVersion}</span>
              </div>
              <div style={{ fontWeight: 600, fontSize: 13 }}>{loaded.document.metadata.title}</div>
              <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 2 }}>
                {loaded.document.metadata.domain} ·{' '}
                {Math.round(loaded.document.metadata.pageWidth)} ×{' '}
                {Math.round(loaded.document.metadata.pageHeight)}px · {loaded.sourceLabel}
              </div>

              <div className="stats-grid">
                <div className="stat-tile">
                  <div className="stat-val">{loaded.totalNodes}</div>
                  <div className="stat-lbl">Elements</div>
                </div>
                <div className="stat-tile">
                  <div className="stat-val">{loaded.document.stats.textNodes}</div>
                  <div className="stat-lbl">Text Nodes</div>
                </div>
                <div className="stat-tile">
                  <div className="stat-val">
                    {embeddedAssetCount}/{assetEntries.length}
                  </div>
                  <div className="stat-lbl">Assets Ready</div>
                </div>
                <div className="stat-tile">
                  <div className="stat-val">{loaded.document.stats.imageNodes}</div>
                  <div className="stat-lbl">Images</div>
                </div>
                <div className="stat-tile">
                  <div className="stat-val">{loaded.document.stats.vectorNodes}</div>
                  <div className="stat-lbl">SVGs</div>
                </div>
                <div className="stat-tile">
                  <div className="stat-val">{loaded.document.stats.autoLayoutFrames}</div>
                  <div className="stat-lbl">Auto Layouts</div>
                </div>
              </div>

              {loaded.document.qualityReport && (
                <div
                  style={{
                    marginTop: 10,
                    padding: '8px 10px',
                    borderRadius: 7,
                    background: 'var(--bg)',
                    border: '1px solid var(--border)',
                    fontSize: 11.5,
                    color: 'var(--text-secondary)',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                  }}
                >
                  <span>
                    Quality Score:{' '}
                    <strong style={{ color: 'var(--accent)' }}>
                      {loaded.document.qualityReport.estimatedScore}%
                    </strong>{' '}
                    · Editable: {loaded.document.qualityReport.reconstructedEditable} · Fallbacks:{' '}
                    {loaded.document.qualityReport.layoutFallbackCount}
                  </span>
                </div>
              )}

              {(loaded.parseWarnings.length > 0 || loaded.document.warnings.length > 0) && (
                <div className="alert warning" style={{ marginTop: 10 }}>
                  <AlertCircle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
                  <span>
                    {loaded.parseWarnings.length + loaded.document.warnings.length} capture note(s)
                    present (e.g. CORS assets or approximated CSS). Import will safely handle all
                    fallbacks.
                  </span>
                </div>
              )}
            </section>

            <section className="card">
              <div className="section-label">Import Settings</div>
              <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 6 }}>
                Import Scale
              </div>
              <div className="pill-row">
                {SCALE_PRESETS.map((s) => (
                  <button
                    key={s}
                    type="button"
                    className={`pill-btn ${options.scale === s ? 'selected' : ''}`}
                    onClick={() => setOptions({ ...options, scale: s })}
                  >
                    {s}×
                  </button>
                ))}
              </div>

              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={options.applyAutoLayout}
                  onChange={(e) => setOptions({ ...options, applyAutoLayout: e.target.checked })}
                />
                <span>Apply Auto Layout where Flexbox was detected</span>
              </label>

              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={options.createMissingImagePlaceholders}
                  onChange={(e) =>
                    setOptions({ ...options, createMissingImagePlaceholders: e.target.checked })
                  }
                />
                <span>Create labeled placeholder frames for missing/CORS-blocked images</span>
              </label>
            </section>

            <button type="button" className="btn btn-primary" disabled={reading} onClick={() => handleStartImport(loaded)}>
              <Layers size={15} />
              Import Into Current Figma Page
            </button>
          </>
        )}
      </main>
    </div>
  );
}
