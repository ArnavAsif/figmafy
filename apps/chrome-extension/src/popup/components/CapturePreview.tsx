import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  FileJson,
  RefreshCw,
  Sparkles,
} from 'lucide-react';
import { exportDesignToZip, uint8ArrayToBase64 } from '@web2figma/asset-manager';
import type { PixelComparisonSummary, Web2FigmaDocument } from '@web2figma/shared-schema';
import { computeVisualPixelComparison } from '../../capture/visualDiff.js';
import type { ExtensionMessage } from '../../utils/messages.js';

interface CapturePreviewProps {
  document: Web2FigmaDocument;
  onRecapture: () => void;
}

function buildSafeFilename(domain: string, ext: 'json' | 'zip'): string {
  const cleanDomain = (domain || 'website').replace(/[^a-z0-9.-]/gi, '-').slice(0, 40);
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  return `figmafy-${cleanDomain}-${stamp}.${ext}`;
}

export function CapturePreview({ document: doc, onRecapture }: CapturePreviewProps) {
  const [busyExport, setBusyExport] = useState<'json' | 'zip' | 'copy' | null>(null);
  const [feedback, setFeedback] = useState<{ kind: 'success' | 'danger'; text: string } | null>(
    null,
  );
  const [showWarnings, setShowWarnings] = useState(false);
  const [showQuality, setShowQuality] = useState(false);
  const [pixelDiff, setPixelDiff] = useState<PixelComparisonSummary | null>(
    doc.qualityReport?.pixelComparison ?? null,
  );
  const [hasHostPerm, setHasHostPerm] = useState<boolean>(true);

  useEffect(() => {
    chrome.permissions
      .contains({ origins: ['<all_urls>'] })
      .then(setHasHostPerm)
      .catch(() => {});
  }, []);

  const handleEnableCorsPermission = async () => {
    try {
      const granted = await chrome.permissions.request({ origins: ['<all_urls>'] });
      setHasHostPerm(granted);
      if (granted) {
        setFeedback({
          kind: 'success',
          text: 'Cross-Origin Image Fetch enabled! Click "New Capture / Recapture" to embed all CDN images.',
        });
      }
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    let active = true;
    if (doc.metadata.thumbnailDataUrl && !doc.qualityReport?.pixelComparison) {
      computeVisualPixelComparison(doc)
        .then((res) => {
          if (active) {
            setPixelDiff(res);
            if (doc.qualityReport) {
              doc.qualityReport.pixelComparison = res;
            }
          }
        })
        .catch(() => {});
    }
    return () => {
      active = false;
    };
  }, [doc]);

  const handleDownloadJson = async () => {
    setBusyExport('json');
    setFeedback(null);
    try {
      const jsonStr = JSON.stringify(doc, null, 2);
      const bytes = new TextEncoder().encode(jsonStr);
      const dataUrl = `data:application/json;base64,${uint8ArrayToBase64(bytes)}`;
      const filename = buildSafeFilename(doc.metadata.domain, 'json');

      const resp = await chrome.runtime.sendMessage({
        type: 'DOWNLOAD_EXPORT',
        filename,
        dataUrl,
      } satisfies ExtensionMessage);

      if (!resp?.ok) throw new Error(resp?.error ?? 'Download failed.');
      setFeedback({ kind: 'success', text: `Saved ${filename}. Import it via the Figmafy Figma Plugin.` });
    } catch (err) {
      setFeedback({
        kind: 'danger',
        text: err instanceof Error ? err.message : 'Failed to export JSON.',
      });
    } finally {
      setBusyExport(null);
    }
  };

  const handleDownloadZip = async () => {
    setBusyExport('zip');
    setFeedback(null);
    try {
      const zipBytes = await exportDesignToZip(doc);
      const dataUrl = `data:application/zip;base64,${uint8ArrayToBase64(zipBytes)}`;
      const filename = buildSafeFilename(doc.metadata.domain, 'zip');

      const resp = await chrome.runtime.sendMessage({
        type: 'DOWNLOAD_EXPORT',
        filename,
        dataUrl,
      } satisfies ExtensionMessage);

      if (!resp?.ok) throw new Error(resp?.error ?? 'Download failed.');
      setFeedback({
        kind: 'success',
        text: `Saved ${filename} with design.json, metadata.json, and assets/.`,
      });
    } catch (err) {
      setFeedback({
        kind: 'danger',
        text: err instanceof Error ? err.message : 'Failed to export ZIP.',
      });
    } finally {
      setBusyExport(null);
    }
  };

  const handleCopyJson = async () => {
    setBusyExport('copy');
    setFeedback(null);
    try {
      const jsonStr = JSON.stringify(doc);
      await navigator.clipboard.writeText(jsonStr);
      setFeedback({
        kind: 'success',
        text: 'Design JSON copied. Open the Figmafy Figma Plugin and paste it into the "Paste JSON" tab (pasting raw JSON directly on the Figma canvas will not create layers).',
      });
    } catch (err) {
      setFeedback({
        kind: 'danger',
        text: `Clipboard copy failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setBusyExport(null);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div className="card">
        <div className="section-label">
          <span>Capture Preview</span>
          <span className="badge ok">
            {Math.round(doc.metadata.pageWidth)} × {Math.round(doc.metadata.pageHeight)}px
          </span>
        </div>

        {doc.metadata.thumbnailDataUrl && (
          <div className="thumbnail-frame">
            <img src={doc.metadata.thumbnailDataUrl} alt="Captured page preview" />
          </div>
        )}

        <div className="site-title" title={doc.metadata.title}>
          {doc.metadata.title}
        </div>
        <div className="site-domain">
          {doc.metadata.domain} · {doc.metadata.mode} ·{' '}
          {doc.metadata.viewport.simulated
            ? `Simulated ${Math.round(doc.metadata.viewport.width)}px`
            : `Viewport ${Math.round(doc.metadata.viewport.width)}px`}
        </div>

        <div className="stats-grid">
          <div className="stat-tile">
            <div className="stat-value">{doc.stats.totalNodes}</div>
            <div className="stat-label">Elements</div>
          </div>
          <div className="stat-tile">
            <div className="stat-value">{doc.stats.textNodes}</div>
            <div className="stat-label">Text Nodes</div>
          </div>
          <div className="stat-tile">
            <div className="stat-value">{doc.stats.imageNodes}</div>
            <div className="stat-label">Images</div>
          </div>
          <div className="stat-tile">
            <div className="stat-value">{doc.stats.vectorNodes}</div>
            <div className="stat-label">SVGs</div>
          </div>
          <div className="stat-tile">
            <div className="stat-value">{doc.stats.unsupportedElements}</div>
            <div className="stat-label">Unsupported</div>
          </div>
          <div className="stat-tile">
            <div className="stat-value">{doc.stats.missingAssets}</div>
            <div className="stat-label">Missing Assets</div>
          </div>
        </div>

        {doc.qualityReport && (
          <div style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--border)' }}>
            <button
              type="button"
              className="accordion-trigger"
              onClick={() => setShowQuality((v) => !v)}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12 }}>
                <Sparkles size={14} color="var(--accent)" />
                Capture Quality Report ·{' '}
                <strong>{doc.qualityReport.estimatedScore}%</strong>
              </span>
              {showQuality ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
            </button>
            {showQuality && (
              <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                  Editable nodes: <strong>{doc.qualityReport.reconstructedEditable}</strong> ·
                  Hybrid partial: <strong>{doc.qualityReport.hybridPartialCount}</strong> ·
                  Auto Layout: <strong>{doc.qualityReport.autoLayoutApplied}</strong> ·
                  Layout fallbacks: <strong>{doc.qualityReport.layoutFallbackCount}</strong>
                </div>
                {pixelDiff?.compared && (
                  <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                    Viewport pixel check: <strong>{pixelDiff.similarityPercent}%</strong> similar
                    ({pixelDiff.mismatchedPixelPercent}% delta pixels)
                  </div>
                )}
                {doc.qualityReport.missingButtonTextCount !== undefined &&
                  doc.qualityReport.missingButtonTextCount > 0 && (
                    <div style={{ fontSize: 11, color: 'var(--danger)', fontWeight: 600 }}>
                      Missing button text detected: {doc.qualityReport.missingButtonTextCount}
                    </div>
                  )}
                {doc.qualityReport.unsupportedCssProperties.length > 0 && (
                  <div style={{ fontSize: 11, color: 'var(--warning)' }}>
                    Approximated CSS: {doc.qualityReport.unsupportedCssProperties.join(', ')}
                  </div>
                )}
                {doc.qualityReport.diagnostics && doc.qualityReport.diagnostics.length > 0 ? (
                  <div className="warnings-list">
                    {doc.qualityReport.diagnostics.slice(0, 18).map((d, idx) => (
                      <div key={idx} className="warning-item">
                        <strong>
                          [{d.category}] {d.nodeName || d.nodeId || 'Element'}:
                        </strong>{' '}
                        Expected {d.expected} → Got {d.actual}. {d.reason}
                        {d.fallbackUsed ? ' (Fallback used)' : ''}
                      </div>
                    ))}
                  </div>
                ) : (
                  doc.qualityReport.mismatches.length > 0 && (
                    <div className="warnings-list">
                      {doc.qualityReport.mismatches.slice(0, 15).map((m, idx) => (
                        <div key={idx} className="warning-item">
                          <strong>{m.category}:</strong> {m.message}
                        </div>
                      ))}
                    </div>
                  )
                )}
              </div>
            )}
          </div>
        )}

        {doc.warnings.length > 0 && (
          <div style={{ marginTop: 10 }}>
            <button
              type="button"
              className="accordion-trigger"
              onClick={() => setShowWarnings((v) => !v)}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12 }}>
                <AlertTriangle size={14} color="var(--warning)" />
                {doc.warnings.length} warning{doc.warnings.length === 1 ? '' : 's'}
              </span>
              {showWarnings ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
            </button>
            {showWarnings && (
              <div className="warnings-list">
                {doc.warnings.slice(0, 25).map((w, idx) => (
                  <div key={`${w.code}-${idx}`} className="warning-item">
                    <strong>{w.code}:</strong> {w.message}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {doc.stats.missingAssets > 0 && !hasHostPerm && (
        <div className="alert info" style={{ flexDirection: 'column', gap: 8 }}>
          <span>
            {doc.stats.missingAssets} cross-origin image(s) were blocked by browser CORS. Enable
            local Cross-Origin Image Fetch and recapture to embed them cleanly in Figma.
          </span>
          <button
            type="button"
            className="btn btn-primary"
            style={{ padding: '7px 10px', fontSize: 12 }}
            onClick={handleEnableCorsPermission}
          >
            Enable Cross-Origin Image Fetch
          </button>
        </div>
      )}

      {feedback && (
        <div className={`alert ${feedback.kind}`}>
          {feedback.kind === 'success' ? <Check size={15} /> : <AlertTriangle size={15} />}
          <span>{feedback.text}</span>
        </div>
      )}

      <div className="export-actions">
        <button
          type="button"
          className="btn btn-primary"
          disabled={busyExport !== null}
          onClick={handleDownloadZip}
        >
          <Archive size={15} />
          {busyExport === 'zip' ? 'Packaging ZIP...' : 'Download ZIP'}
        </button>

        <button
          type="button"
          className="btn btn-secondary"
          disabled={busyExport !== null}
          onClick={handleDownloadJson}
        >
          <FileJson size={15} />
          {busyExport === 'json' ? 'Exporting...' : 'Download JSON'}
        </button>

        <button
          type="button"
          className="btn btn-secondary full-span"
          disabled={busyExport !== null}
          onClick={handleCopyJson}
        >
          <Copy size={15} />
          {busyExport === 'copy' ? 'Copying...' : 'Copy Design JSON for Plugin'}
        </button>

        <button
          type="button"
          className="btn btn-secondary full-span"
          onClick={onRecapture}
        >
          <RefreshCw size={14} />
          New Capture / Recapture
        </button>
      </div>
    </div>
  );
}
