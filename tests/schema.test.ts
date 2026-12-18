import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  APP_VERSION,
  SCHEMA_VERSION,
  isSafeZipPath,
  sanitizeSvgMarkup,
  sanitizeUrl,
  stripDangerousKeys,
  validateWeb2FigmaDocument,
} from '@web2figma/shared-schema';
import { makeMinimalValidDoc } from './fixtures/design.js';

describe('shared-schema validation & sanitization', () => {
  it('validates a conformant Web2FigmaDocument', () => {
    const res = validateWeb2FigmaDocument(makeMinimalValidDoc());
    expect(res.valid).toBe(true);
    expect(res.errors).toHaveLength(0);
    expect(res.sanitized?.schemaVersion).toBe(SCHEMA_VERSION);
  });

  it('rejects incompatible schema major version and invalid geometry', () => {
    const doc = makeMinimalValidDoc();
    doc.schemaVersion = '2.0.0';
    doc.root.width = -50;
    const res = validateWeb2FigmaDocument(doc);
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.path === '$.schemaVersion')).toBe(true);
    expect(res.errors.some((e) => e.path === '$.root.width')).toBe(true);
  });

  it('rejects unsafe asset zipPath traversal inside manifest', () => {
    const doc = makeMinimalValidDoc();
    doc.assets['img-001'] = {
      id: 'img-001',
      kind: 'image',
      mimeType: 'image/png',
      zipPath: '../../etc/passwd',
      status: 'embedded',
    };
    const res = validateWeb2FigmaDocument(doc);
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.path.includes('zipPath'))).toBe(true);
  });

  it('sanitizes dangerous SVG markup thoroughly', () => {
    const malicious =
      '<svg width="24" height="24" onload="alert(1)"><script>evil()</script><foreignObject><div>xss</div></foreignObject><a href="javascript:alert(2)"><path d="M0 0h10v10H0z" onclick="steal()"/></a></svg>';
    const clean = sanitizeSvgMarkup(malicious);
    expect(clean).not.toContain('<script');
    expect(clean).not.toContain('foreignObject');
    expect(clean).not.toContain('onload');
    expect(clean).not.toContain('onclick');
    expect(clean).not.toContain('javascript:');
    expect(clean).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(clean).toContain('<path');
  });

  it('blocks dangerous URL schemes and preserves safe URLs', () => {
    expect(sanitizeUrl('javascript:alert(1)')).toBeUndefined();
    expect(sanitizeUrl('data:text/html,<script>alert(1)</script>')).toBeUndefined();
    expect(sanitizeUrl('https://example.com/logo.png')).toBe('https://example.com/logo.png');
    expect(sanitizeUrl('data:image/png;base64,iVBORw0KGgo=')).toBe(
      'data:image/png;base64,iVBORw0KGgo=',
    );
  });

  it('guards against ZIP path traversal (Zip Slip)', () => {
    expect(isSafeZipPath('design.json')).toBe(true);
    expect(isSafeZipPath('assets/img-001.png')).toBe(true);
    expect(isSafeZipPath('../design.json')).toBe(false);
    expect(isSafeZipPath('assets/../../evil.png')).toBe(false);
    expect(isSafeZipPath('/abs/path.png')).toBe(false);
    expect(isSafeZipPath('C:\\Windows\\system32\\cmd.exe')).toBe(false);
    expect(isSafeZipPath('assets/img\0.png')).toBe(false);
  });

  it('strips prototype-pollution keys from untrusted JSON objects', () => {
    const malicious = JSON.parse('{"a": 1, "__proto__": {"polluted": true}, "nested": {"constructor": "bad"}}');
    const clean = stripDangerousKeys(malicious) as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(clean, '__proto__')).toBe(false);
    expect((clean.nested as Record<string, unknown>).constructor).toBe(Object);
  });

  it('keeps release version consistent across APP_VERSION, workspace manifests, and package.json files', () => {
    const readJson = (relPath: string) =>
      JSON.parse(fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8')) as {
        version?: string;
        api?: string;
      };

    expect(APP_VERSION).toBe('1.8.15');
    expect(readJson('package.json').version).toBe(APP_VERSION);
    expect(readJson('packages/shared-schema/package.json').version).toBe(APP_VERSION);
    expect(readJson('packages/asset-manager/package.json').version).toBe(APP_VERSION);
    expect(readJson('packages/converter/package.json').version).toBe(APP_VERSION);
    expect(readJson('apps/chrome-extension/package.json').version).toBe(APP_VERSION);
    expect(readJson('apps/chrome-extension/public/manifest.json').version).toBe(APP_VERSION);
    expect(readJson('apps/figma-plugin/package.json').version).toBe(APP_VERSION);
    expect(readJson('apps/mcp-server/package.json').version).toBe(APP_VERSION);
    // Figma Plugin API platform version must remain "1.0.0"
    expect(readJson('apps/figma-plugin/manifest.json').api).toBe('1.0.0');
  });
});
