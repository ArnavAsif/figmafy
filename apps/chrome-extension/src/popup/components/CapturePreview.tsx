import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  FileJson,
  Play,
  Square,
  RefreshCw,
  Sparkles,
} from 'lucide-react';
import { exportDesignToZip, uint8ArrayToBase64 } from '@web2figma/asset-manager';
import type { DesignNode, PixelComparisonSummary, Web2FigmaDocument } from '@web2figma/shared-schema';
import { computeVisualPixelComparison, figmaThumbnail } from '../../capture/visualDiff.js';
import type { ExtensionMessage } from '../../utils/messages.js';

interface CapturePreviewProps {
  document: Web2FigmaDocument;
  onRecapture: () => void;
}

function buildSafeFilename(domain: string, ext: 'json' | 'zip' | 'fig'): string {
  const cleanDomain = (domain || 'website').replace(/[^a-z0-9.-]/gi, '-').slice(0, 40);
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  return `figmafy-${cleanDomain}-${stamp}.${ext}`;
}

export function CapturePreview({ document: doc, onRecapture }: CapturePreviewProps) {
  const [busyExport, setBusyExport] = useState<'json' | 'zip' | 'copy' | 'fig' | 'paste' | null>(null);
  const [showPlugin, setShowPlugin] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'success' | 'danger'; text: string } | null>(
    null,
  );
  const [showWarnings, setShowWarnings] = useState(false);
  const [showQuality, setShowQuality] = useState(false);
  const [playing, setPlaying] = useState<string | null>(null);
  const clips = doc.root.children.filter(node => node.id.startsWith('browser-motion') && doc.assets[node.id]?.dataUri);
  const families = useMemo(() => {
    const names = new Set<string>();
    function visit(node: DesignNode) {
      if (node.type === 'TEXT') {
        if (node.typography?.fontFamily) names.add(node.typography.fontFamily);
        for (const run of node.textRuns ?? []) names.add(run.typography.fontFamily);
      }
      node.children.forEach(visit);
    }
    visit(doc.root);
    return [...names].sort();
  }, [doc.root]);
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

  const handleFigmaExport = async (mode: 'fig' | 'paste') => {
    setBusyExport(mode);
    setFeedback(null);
    try {
      let report: { missing: number; rasterized: number; text?: import('../../export/textGlyphs.js').TextReport };
      let text: string;
      if (mode === 'paste') {
        if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
          throw new Error('HTML clipboard access is unavailable.');
        }
        // Start the clipboard write during the click, even for slow image conversions.
        const result = import('../../export/figma.js').then(({ figmaClipboard }) => figmaClipboard(doc));
        const html = result.then(({ html }) => new Blob([html], { type: 'text/html' }));
        await navigator.clipboard.write([new ClipboardItem({ 'text/html': html })]);
        report = await result;
        text = 'Copied. Paste onto a Figma Design canvas with Ctrl+V or Cmd+V.';
      } else {
        const { figmaFile } = await import('../../export/figma.js');
        const file = await figmaFile(doc, figmaThumbnail(doc.root));
        report = file;
        const filename = buildSafeFilename(doc.metadata.domain, 'fig');
        // A local Blob avoids the size limit on Chrome extension messages.
        const url = URL.createObjectURL(new Blob([file.bytes], { type: 'application/octet-stream' }));
        try {
          await chrome.downloads.download({ url, filename, saveAs: true });
        } finally {
          URL.revokeObjectURL(url);
        }
        text = 'Drag the .fig file into Figma Drafts to open it as a new design.';
      }
      if (report.rasterized) text += ` ${report.rasterized} complex SVG(s) saved as images.`;
      if (report.missing) text += ` ${report.missing} image(s) could not be embedded.`;
      if (report.text?.native) {
        text += ` ${report.text.native} text layer(s) use Figma's own fonts (complex scripts or fonts Figma ships).`;
      }
      if (report.text?.missingGlyphs.length) {
        text += ` No outline for ${report.text.missingGlyphs.slice(0, 6).join(' ')}: shown once Figma has the font.`;
      }
      setFeedback({ kind: 'success', text });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setFeedback({ kind: 'danger', text: mode === 'paste'
        ? `Copy failed. Retry with the popup focused or download .fig. ${message}`
        : `Download failed. ${message}` });
    } finally {
      setBusyExport(null);
    }
  };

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
      const filename = buildSafeFilename(doc.metadata.domain, 'zip');
      const url = URL.createObjectURL(new Blob([zipBytes as BlobPart], { type: 'application/zip' }));
      try {
        await chrome.downloads.download({ url, filename, saveAs: true });
      } finally {
        URL.revokeObjectURL(url);
      }
      setFeedback({
        kind: 'success',
        text: `Saved ${filename} - open Figmafy and choose this ZIP inside the plugin.`,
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

        {clips.length > 0 && (
          <div style={{ marginTop: 12 }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {clips.map((clip, i) => (
                <button type="button" className="btn btn-secondary" key={clip.id}
                  onClick={() => setPlaying(playing === clip.id ? null : clip.id)}>
                  {playing === clip.id ? <><Square size={13} /> Stop</> : <><Play size={13} /> Play</>} GIF {i + 1}
                </button>
              ))}
            </div>
            {playing && <img key={playing} src={doc.assets[playing]?.dataUri} alt="Recorded motion"
              style={{ display: 'block', maxWidth: '100%', maxHeight: 200, margin: '8px auto' }} />}
            <p className="hint-text">In Figma, select the frame and use Present to play. Hide the Motion layers to edit underneath.</p>
          </div>
        )}

        {families.length > 0 && (
          <details style={{ marginTop: 10, fontSize: 12, overflowWrap: 'anywhere' }}>
            <summary style={{ cursor: 'pointer' }}>Text fonts ({families.length})</summary>
            <div style={{ marginTop: 6 }}>{families.join(', ')}</div>
            <div style={{ marginTop: 4, color: 'var(--text-secondary)' }}>
              To edit text in these fonts, make sure they are available in Figma.
            </div>
          </details>
        )}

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
                  Fixed positions: <strong>{doc.qualityReport.layoutFallbackCount}</strong>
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
                    {[...doc.qualityReport.diagnostics].sort((a, b) => Number(a.severity === 'info') - Number(b.severity === 'info')).slice(0, 18).map((d, idx) => d.category === 'LAYOUT_FALLBACK' ? (
                      <div key={idx} className="hint-text">
                        {d.nodeName || 'Layer'} kept its browser position. {d.reason}
                      </div>
                    ) : (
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
        <div role="status" className={`alert ${feedback.kind}`}>
          {feedback.kind === 'success' ? <Check size={15} /> : <AlertTriangle size={15} />}
          <span>{feedback.text}</span>
        </div>
      )}

      <div className="export-actions">
        <button
          type="button"
          className="btn btn-primary full-span"
          disabled={busyExport !== null}
          onClick={() => handleFigmaExport('paste')}
        >
          <Copy size={15} />
          {busyExport === 'paste' ? 'Copying...' : 'Copy to Figma'}
        </button>
        <p className="hint-text full-span" style={{ margin: 0 }}>
          Paste into Figma Design with Ctrl+V or Cmd+V.
        </p>
        {doc.assets['browser-tile-0'] && (
          <p className="hint-text full-span">Hide &quot;Browser reference&quot; in Layers to see the editable design.</p>
        )}
        <button type="button" className="btn btn-secondary" disabled={busyExport !== null}
          onClick={handleDownloadZip} title="Import with the Figmafy plugin">
          <Archive size={15} />
          {busyExport === 'zip' ? 'Packaging...' : 'Plugin ZIP'}
        </button>
        <button
          type="button"
          className="btn btn-secondary"
          disabled={busyExport !== null}
          onClick={() => handleFigmaExport('fig')}
        >
          <Download size={15} />
          {busyExport === 'fig' ? 'Preparing...' : 'Download .fig'}
        </button>
        <p className="hint-text full-span" style={{ margin: 0 }}>
          Open ZIPs in the Figmafy plugin or drag .fig files into Drafts.
        </p>
        <button
          type="button"
          className="accordion-trigger full-span"
          aria-expanded={showPlugin}
          onClick={() => setShowPlugin((v) => !v)}
        >
          JSON exports
          {showPlugin ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
        </button>
        {showPlugin && (
          <div className="export-actions full-span">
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
          </div>
        )}

        <button
          type="button"
          className="btn btn-secondary full-span"
          disabled={busyExport !== null}
          onClick={onRecapture}
        >
          <RefreshCw size={14} />
          New Capture / Recapture
        </button>
      </div>
    </div>
  );
}
