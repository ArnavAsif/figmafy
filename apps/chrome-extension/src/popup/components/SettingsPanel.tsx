import { McpAutomationSection } from './McpAutomationSection.js';
import { NumberField } from './NumberField.js';
import { useEffect, useState } from 'react';
import { Moon, Shield, Sun } from 'lucide-react';
import type { CaptureOptions } from '@web2figma/shared-schema';

interface SettingsPanelProps {
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  options: CaptureOptions;
  onChangeOptions: (next: CaptureOptions) => void;
  onClose: () => void;
}

export function SettingsPanel({
  theme,
  onToggleTheme,
  options,
  onChangeOptions,
  onClose,
}: SettingsPanelProps) {
  const [hasHostPerm, setHasHostPerm] = useState(false);
  const [permMsg, setPermMsg] = useState<string | null>(null);

  useEffect(() => {
    chrome.permissions
      .contains({ origins: ['<all_urls>'] })
      .then(setHasHostPerm)
      .catch(() => setHasHostPerm(false));
  }, []);

  const handleToggleHostPermission = async () => {
    setPermMsg(null);
    try {
      if (hasHostPerm) {
        const removed = await chrome.permissions.remove({ origins: ['<all_urls>'] });
        if (removed) {
          setHasHostPerm(false);
          setPermMsg('Revoked external asset fetch permission.');
        }
      } else {
        const granted = await chrome.permissions.request({ origins: ['<all_urls>'] });
        setHasHostPerm(granted);
        setPermMsg(
          granted
            ? 'Granted! Cross-origin images can now be embedded locally.'
            : 'Permission not granted. CORS-restricted images will fall back to URL references.',
        );
      }
    } catch (err) {
      setPermMsg(err instanceof Error ? err.message : 'Unable to update permission.');
    }
  };

  return (
    <div className="card">
      <div className="section-label">
        <span>Settings</span>
        <button
          type="button"
          className="pill-btn"
          onClick={onClose}
        >
          Done
        </button>
      </div>

      <div className="settings-row">
        <div>
          <div className="settings-title">Appearance</div>
          <div className="settings-desc">Switch between light and dark surfaces</div>
        </div>
        <button type="button" className="btn btn-secondary" onClick={onToggleTheme}>
          {theme === 'light' ? <Moon size={14} /> : <Sun size={14} />}
          {theme === 'light' ? 'Dark' : 'Light'}
        </button>
      </div>

      <div className="settings-row">
        <div>
          <div className="settings-title">Cross-Origin Image Fetch</div>
          <div className="settings-desc">
            Optional host permission lets Figmafy embed CDN images blocked by page CORS. All
            processing stays 100% local.
          </div>
        </div>
        <button
          type="button"
          className={`btn ${hasHostPerm ? 'btn-secondary' : 'btn-primary'}`}
          style={{ width: 'auto', flexShrink: 0 }}
          onClick={handleToggleHostPermission}
        >
          <Shield size={14} />
          {hasHostPerm ? 'Revoke' : 'Enable'}
        </button>
      </div>

      {permMsg && <div className="hint-text" style={{ marginBottom: 8 }}>{permMsg}</div>}

      <div className="settings-row">
        <div>
          <div className="settings-title">Motion GIFs</div>
          <div className="settings-desc">Current tab only. Up to 3 clips, 4 seconds each.</div>
        </div>
        <select className="input" aria-label="Motion GIFs" value={options.motionMode ?? 'auto'}
          onChange={e => onChangeOptions({ ...options, motionMode: e.target.value as CaptureOptions['motionMode'] })}>
          <option value="auto">Auto</option>
          <option value="always">Always</option>
          <option value="off">Off</option>
        </select>
      </div>
      <label className="settings-row checkbox-item">
        Hide cookie and chat widgets
        <input type="checkbox" checked={!!options.hideWidgets}
          onChange={e => onChangeOptions({ ...options, hideWidgets: e.target.checked })} />
      </label>
      <label className="settings-row checkbox-item">
        Capture delay for menus and hover states (3s)
        <input type="checkbox" checked={!!options.stateCaptureDelayMs}
          onChange={e => onChangeOptions({ ...options, stateCaptureDelayMs: e.target.checked ? 3000 : 0 })} />
      </label>
      {options.viewportPreset === 'current' && (options.mode === 'full-page' || options.mode === 'visible-viewport') && (
        <label className="settings-row checkbox-item">
          Add screenshot overlay to next capture
          <input type="checkbox" checked={!!options.browserReference}
            onChange={e => onChangeOptions({ ...options, browserReference: e.target.checked })} />
        </label>
      )}

      <div className="settings-row">
        <div>
          <div className="settings-title">Max Captured Elements</div>
          <div className="settings-desc">Prevents slowdowns on huge pages (500 – 25,000)</div>
        </div>
        <NumberField label="Max captured elements" min={500} max={25000} value={options.maxNodes}
          onCommit={maxNodes => onChangeOptions({ ...options, maxNodes })} />
      </div>

      <div className="settings-row">
        <div>
          <div className="settings-title">Max Lazy-Load Scroll Steps</div>
          <div className="settings-desc">Caps infinite scrolling during full-page capture</div>
        </div>
        <NumberField label="Max scroll steps" min={3} max={100} value={options.maxScrollSteps}
          onCommit={maxScrollSteps => onChangeOptions({ ...options, maxScrollSteps })} />
      </div>

      <McpAutomationSection />
    </div>
  );
}
