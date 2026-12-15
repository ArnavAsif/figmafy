import JSZip from 'jszip';
import {
  isSafeZipPath,
  sanitizeSvgMarkup,
  validateWeb2FigmaDocument,
  type AssetManifestEntry,
  type DesignNode,
  type Web2FigmaDocument,
} from '@web2figma/shared-schema';
import { parseDataUri } from './encoding.js';
import { detectMimeFromBytes, getExtensionFromMime } from './mime.js';

const MAX_ZIP_ENTRIES = 2000;
const MAX_SINGLE_FILE_BYTES = 15 * 1024 * 1024; // 15 MB
const MAX_TOTAL_UNCOMPRESSED_BYTES = 120 * 1024 * 1024; // 120 MB

const ALLOWED_ASSET_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'svg',
  'avif',
  'ico',
  'bin',
]);

export interface ImportedZipBundle {
  document: Web2FigmaDocument;
  /** Binary raster asset bytes keyed by assetId */
  binaryAssets: Record<string, Uint8Array>;
  /** Sanitized inline SVG markup keyed by assetId */
  svgAssets: Record<string, string>;
  warnings: string[];
}

/**
 * Packages a Web2FigmaDocument into a clean ZIP archive:
 *   design.json
 *   metadata.json
 *   assets/<id>.<ext>
 */
export async function exportDesignToZip(doc: Web2FigmaDocument): Promise<Uint8Array> {
  const zip = new JSZip();
  const assetsFolder = zip.folder('assets');

  // Clone assets manifest so design.json references zipPath cleanly without duplicating base64 blobs
  const strippedAssets: Record<string, AssetManifestEntry> = {};

  for (const [assetId, entry] of Object.entries(doc.assets)) {
    const cleanEntry: AssetManifestEntry = { ...entry };

    if (entry.svgMarkup && assetsFolder) {
      const cleanSvg = sanitizeSvgMarkup(entry.svgMarkup);
      const fileName = `${assetId}.svg`;
      const relPath = `assets/${fileName}`;
      assetsFolder.file(fileName, cleanSvg);
      cleanEntry.zipPath = relPath;
      cleanEntry.svgMarkup = undefined;
      cleanEntry.dataUri = undefined;
      cleanEntry.lifecycleStatus = 'PACKAGED';
    } else if (entry.dataUri && assetsFolder) {
      const parsed = parseDataUri(entry.dataUri);
      if (parsed) {
        const mime = detectMimeFromBytes(parsed.bytes) ?? parsed.mimeType;
        const ext = getExtensionFromMime(mime);
        const fileName = `${assetId}.${ext}`;
        const relPath = `assets/${fileName}`;
        assetsFolder.file(fileName, parsed.bytes);
        cleanEntry.mimeType = mime;
        cleanEntry.zipPath = relPath;
        cleanEntry.byteLength = parsed.bytes.byteLength;
        cleanEntry.lifecycleStatus = 'PACKAGED';
        // Strip heavy inline base64 from design.json inside ZIP
        cleanEntry.dataUri = undefined;
      }
    }

    strippedAssets[assetId] = cleanEntry;
  }

  // Shared SVGs can be used by hundreds of layers. Keep a single copy in assets/.
  const stripSharedMarkup = (node: DesignNode): DesignNode => ({
    ...node,
    svgMarkup: node.svgAssetId && doc.assets[node.svgAssetId]?.svgMarkup === node.svgMarkup
      ? undefined : node.svgMarkup,
    children: node.children.map(stripSharedMarkup),
  });
  const zipDocument: Web2FigmaDocument = {
    ...doc,
    root: stripSharedMarkup(doc.root),
    assets: strippedAssets,
  };

  const designJson = JSON.stringify(zipDocument);
  if (new TextEncoder().encode(designJson).byteLength > MAX_SINGLE_FILE_BYTES) {
    throw new Error('Design exceeds the ZIP import limit. Capture a smaller section or export JSON.');
  }
  zip.file('design.json', designJson);
  zip.file(
    'metadata.json',
    JSON.stringify(
      {
        schemaVersion: doc.schemaVersion,
        metadata: doc.metadata,
        stats: doc.stats,
        assetCount: Object.keys(strippedAssets).length,
        warningsCount: doc.warnings.length,
      },
      null,
      2,
    ),
  );

  return zip.generateAsync({
    type: 'uint8array',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });
}

/**
 * Safely unpacks, validates, and extracts a Web2Figma ZIP archive.
 * Protects against path traversal (Zip Slip), zip bombs, and untrusted file types.
 */
export async function importDesignFromZip(
  zipBytes: ArrayBuffer | Uint8Array,
): Promise<ImportedZipBundle> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(zipBytes);
  } catch (err) {
    throw new Error(
      `Invalid ZIP archive: ${err instanceof Error ? err.message : 'Unable to parse ZIP.'}`,
    );
  }

  const warnings: string[] = [];
  const entries = Object.values(zip.files);

  if (entries.length > MAX_ZIP_ENTRIES) {
    throw new Error(`ZIP archive contains too many entries (${entries.length} > ${MAX_ZIP_ENTRIES}).`);
  }

  // Validate all paths first to block Zip Slip / path traversal
  for (const entry of entries) {
    if (!isSafeZipPath(entry.name)) {
      throw new Error(`Security error: unsafe path detected in ZIP archive ("${entry.name}").`);
    }
  }

  // Locate design.json (root or single top-level folder)
  let designEntry = zip.file('design.json');
  let rootPrefix = '';
  if (!designEntry) {
    const candidate = entries.find(
      (e) => !e.dir && (e.name === 'design.json' || e.name.endsWith('/design.json')),
    );
    if (candidate) {
      designEntry = candidate;
      rootPrefix = candidate.name.slice(0, candidate.name.length - 'design.json'.length);
    }
  }

  if (!designEntry) {
    throw new Error('ZIP archive does not contain a required design.json file.');
  }

  const designBytes = await designEntry.async('uint8array');
  if (designBytes.byteLength > MAX_SINGLE_FILE_BYTES) {
    throw new Error('design.json exceeds maximum allowed size (15 MB).');
  }

  let parsedJson: unknown;
  try {
    const designText = new TextDecoder('utf-8').decode(designBytes);
    parsedJson = JSON.parse(designText);
  } catch (err) {
    throw new Error(
      `design.json contains invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const validation = validateWeb2FigmaDocument(parsedJson);
  if (!validation.valid || !validation.sanitized) {
    const firstErr = validation.errors[0]?.message ?? 'Schema validation failed.';
    throw new Error(`Invalid Web2Figma design.json: ${firstErr}`);
  }

  for (const w of validation.warnings) {
    warnings.push(`${w.path}: ${w.message}`);
  }

  const doc = validation.sanitized;
  const binaryAssets: Record<string, Uint8Array> = {};
  const svgAssets: Record<string, string> = {};
  let totalBytes = designBytes.byteLength;

  // Map zipPath -> assetId for strict lookup
  const pathToAssetId = new Map<string, string>();
  for (const [assetId, asset] of Object.entries(doc.assets)) {
    if (asset.zipPath) {
      if (!isSafeZipPath(asset.zipPath)) {
        warnings.push(`Skipped asset ${assetId} due to unsafe zipPath.`);
        continue;
      }
      pathToAssetId.set(`${rootPrefix}${asset.zipPath}`, assetId);
      pathToAssetId.set(asset.zipPath, assetId);
    }
    if (asset.svgMarkup) {
      svgAssets[assetId] = sanitizeSvgMarkup(asset.svgMarkup);
    } else if (asset.dataUri) {
      const parsed = parseDataUri(asset.dataUri);
      if (parsed) {
        binaryAssets[assetId] = parsed.bytes;
      }
    }
  }

  for (const entry of entries) {
    if (entry.dir) continue;
    const assetId = pathToAssetId.get(entry.name);
    if (!assetId) continue;

    const ext = entry.name.split('.').pop()?.toLowerCase() ?? '';
    if (!ALLOWED_ASSET_EXTENSIONS.has(ext)) {
      warnings.push(`Ignored asset "${entry.name}" with disallowed file extension ".${ext}".`);
      continue;
    }

    const bytes = await entry.async('uint8array');
    if (bytes.byteLength > MAX_SINGLE_FILE_BYTES) {
      warnings.push(`Skipped oversized asset "${entry.name}" (> 15 MB).`);
      continue;
    }
    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_TOTAL_UNCOMPRESSED_BYTES) {
      throw new Error('ZIP archive uncompressed size exceeds safety limit (120 MB).');
    }

    const detectedMime = detectMimeFromBytes(bytes);
    if (ext === 'svg' || detectedMime === 'image/svg+xml') {
      const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
      svgAssets[assetId] = sanitizeSvgMarkup(text);
    } else {
      binaryAssets[assetId] = bytes;
    }
  }

  return {
    document: doc,
    binaryAssets,
    svgAssets,
    warnings,
  };
}
