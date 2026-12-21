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
  /** Chrome's line breaks were kept as soft line breaks because Figma wrapped differently. */
  measuredBreaksApplied?: boolean;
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
  /** Present for imports that used a placement. */
  placement?: ImportPlacementResult;
}

/** Where an automated (Claude) import goes. Manual imports omit it. */
export interface ImportPlacement {
  pageName?: string;
  frameName?: string;
  /** Stored on the root frame; an existing frame with the same key is reused. */
  key?: string;
  reimport?: boolean;
}

export interface ImportPlacementResult {
  skipped: boolean;
  nodeId: string;
  pageId: string;
  pageName: string;
  frameName: string;
}

export interface FileInfo {
  fileName: string;
  fileKey?: string;
  currentPageName: string;
}

/** Sandbox calls made by the Claude bridge in the UI. */
export type BridgeCallMethod =
  | 'getFileInfo'
  | 'listPages'
  | 'createPage'
  | 'verify'
  | 'exportNode'
  | 'storageGet'
  | 'storageSet';

export type UiToPluginMessage =
  | {
      type: 'IMPORT_DESIGN';
      document: Web2FigmaDocument;
      binaryAssets: Record<string, Uint8Array>;
      svgAssets: Record<string, string>;
      options: FigmaImportOptions;
      /** Set for Claude imports so replies can be matched. */
      requestId?: string;
      placement?: ImportPlacement;
    }
  | { type: 'CANCEL_IMPORT'; requestId?: string }
  | { type: 'RESIZE_UI'; width: number; height: number }
  | { type: 'BRIDGE_CALL'; requestId: string; method: BridgeCallMethod; params?: Record<string, unknown> };

export type PluginToUiMessage =
  | { type: 'CANVAS_CAPTURE'; name: string; bytes: Uint8Array }
  | { type: 'IMPORT_PROGRESS'; payload: ImportProgressPayload; requestId?: string }
  | { type: 'IMPORT_COMPLETE'; report: ImportSummaryReport; requestId?: string }
  | { type: 'IMPORT_ERROR'; error: string; requestId?: string }
  | { type: 'IMPORT_CANCELLED'; requestId?: string }
  | { type: 'BRIDGE_RESULT'; requestId: string; ok: boolean; result?: unknown; error?: string; code?: string }
  | { type: 'FILE_INFO'; info: FileInfo };
