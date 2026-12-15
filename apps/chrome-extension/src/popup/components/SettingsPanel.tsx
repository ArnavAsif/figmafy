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
          <div className="settings-title">Max Captured Elements</div>
          <div className="settings-desc">Prevents slowdowns on huge pages (500 – 25,000)</div>
        </div>
        <input
          type="number"
          className="input"
          min={500}
          max={25000}
          step={500}
          value={options.maxNodes}
          onChange={(e) => {
            const val = Math.max(500, Math.min(25000, Number(e.target.value) || 12000));
            onChangeOptions({ ...options, maxNodes: val });
          }}
        />
      </div>

      <div className="settings-row">
        <div>
          <div className="settings-title">Max Lazy-Load Scroll Steps</div>
          <div className="settings-desc">Caps infinite scrolling during full-page capture</div>
        </div>
        <input
          type="number"
          className="input"
          min={3}
          max={100}
          step={1}
          value={options.maxScrollSteps}
          onChange={(e) => {
            const val = Math.max(3, Math.min(100, Number(e.target.value) || 70));
            onChangeOptions({ ...options, maxScrollSteps: val });
          }}
        />
      </div>
    </div>
  );
}
