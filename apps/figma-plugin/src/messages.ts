import type { Web2FigmaDocument } from '@web2figma/shared-schema';

export interface FigmaImportOptions {
  scale: number;
  applyAutoLayout: boolean;
  createMissingImagePlaceholders: boolean;
  wrapInViewportFrame: boolean;
}

export const DEFAULT_FIGMA_IMPORT_OPTIONS: FigmaImportOptions = {
  scale: 1,
  applyAutoLayout: true,
  createMissingImagePlaceholders: true,
  wrapInViewportFrame: true,
};

export interface ImportProgressPayload {
  processed: number;
  total: number;
  created: number;
  failed: number;
  message: string;
}

export interface FontFallbackRecord {
  requested: string;
  used: string;
  count: number;
}

export interface NodeImportErrorRecord {
  nodeId: string;
  nodeName: string;
  nodeType: string;
  assetId?: string;
  reason: string;
}

export interface TextWrappingMismatchRecord {
  nodeId: string;
  nodeName: string;
  expectedLines: number;
  actualLines: number;
  fontUsed: string;
}

export interface ImportSummaryReport {
  rootFrameName: string;
  createdCount: number;
  failedCount: number;
  importedAssetsCount: number;
  missingAssets: string[];
  fontFallbacks: FontFallbackRecord[];
  textWrappingMismatches: TextWrappingMismatchRecord[];
  importErrors: NodeImportErrorRecord[];
  warnings: string[];
  prototypeReady: boolean;
  durationMs: number;
}

export type UiToPluginMessage =
  | {
      type: 'IMPORT_DESIGN';
      document: Web2FigmaDocument;
      binaryAssets: Record<string, Uint8Array>;
      svgAssets: Record<string, string>;
      options: FigmaImportOptions;
    }
  | { type: 'CANCEL_IMPORT' }
  | { type: 'RESIZE_UI'; width: number; height: number };

export type PluginToUiMessage =
  | { type: 'CANVAS_CAPTURE'; name: string; bytes: Uint8Array }
  | { type: 'IMPORT_PROGRESS'; payload: ImportProgressPayload }
  | { type: 'IMPORT_COMPLETE'; report: ImportSummaryReport }
  | { type: 'IMPORT_ERROR'; error: string }
  | { type: 'IMPORT_CANCELLED' };
