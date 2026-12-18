import type { BridgeErrorCode, BridgeImportResult, BridgeVerifyResult } from '@web2figma/shared-schema';

export const JOB_STATES = [
  'QUEUED',
  'CONNECTING',
  'OPENING_WEBSITE',
  'WAITING_FOR_PAGE',
  'CAPTURING',
  'PROCESSING',
  'VALIDATING',
  'WAITING_FOR_FIGMA',
  'IMPORTING',
  'VERIFYING',
  'COMPLETED',
  'PARTIALLY_COMPLETED',
  'FAILED',
  'CANCELLED',
] as const;

export type JobState = (typeof JOB_STATES)[number];

export const TERMINAL_STATES: ReadonlySet<JobState> = new Set([
  'COMPLETED',
  'PARTIALLY_COMPLETED',
  'FAILED',
  'CANCELLED',
]);

export interface ViewportSpec {
  name: string;
  width: number;
  height?: number;
}

export type CaptureModeSpec = 'full-page' | 'visible-viewport' | 'sections';

export interface JobTarget {
  url?: string;
  tabId?: number;
  pageName?: string;
}

export interface FigmaTargetSpec {
  fileName?: string;
  fileUrl?: string;
  fileKey?: string;
  sessionId?: string;
  /** Page for every frame; otherwise one page per captured URL. */
  pageName?: string;
  reimport: boolean;
  applyAutoLayout: boolean;
}

export interface JobSpec {
  kind: 'capture' | 'capture_and_import' | 'import';
  targets: JobTarget[];
  viewports: ViewportSpec[];
  mode: CaptureModeSpec;
  selectors?: string[];
  capture: {
    includeImages: boolean;
    hideWidgets: boolean;
    settleMs: number;
    maxNodes?: number;
  };
  figma?: FigmaTargetSpec;
  retries: number;
  batch: boolean;
  captureIds?: string[];
}

export interface ItemError {
  code: BridgeErrorCode | 'VALIDATION_FAILED' | 'INTERRUPTED';
  message: string;
}

export interface CaptureSummary {
  title: string;
  finalUrl: string;
  viewportWidth: number;
  viewportHeight: number;
  widthMatched: boolean;
  pageWidth: number;
  pageHeight: number;
  totalNodes: number;
  textNodes: number;
  imageNodes: number;
  vectorNodes: number;
  autoLayoutFrames: number;
  embeddedAssets: number;
  missingAssets: number;
  missingAssetDetails: string[];
  editableNodes: number;
  hybridPartialCount: number;
  rasterFallbackCount: number;
  layoutFallbackCount: number;
  unsupportedCss: string[];
  unloadedFonts: string[];
  fontsDetected: string[];
  warnings: string[];
  textWrappingMismatches: number;
  missingButtonText: number;
  estimatedScore?: number;
  pixelSimilarityPercent?: number;
  critical: string[];
  captureDurationMs: number;
  hasThumbnail: boolean;
}

export interface ItemCapture {
  state: 'pending' | 'running' | 'done' | 'failed' | 'skipped';
  attempts: number;
  captureId?: string;
  summary?: CaptureSummary;
  error?: ItemError;
}

export interface ItemImport {
  state: 'pending' | 'running' | 'done' | 'failed';
  attempts: number;
  result?: BridgeImportResult;
  verify?: BridgeVerifyResult;
  similarityPercent?: number;
  warnings: string[];
  error?: ItemError;
}

export interface JobItem {
  key: string;
  url?: string;
  tabId?: number;
  pageName: string;
  viewport: ViewportSpec;
  frameName: string;
  capture: ItemCapture;
  import?: ItemImport;
}

export interface JobRecord {
  id: string;
  spec: JobSpec;
  specHash: string;
  state: JobState;
  message: string;
  percent: number;
  items: JobItem[];
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  finishedAt?: string;
  ownerPid: number;
  retryCount: number;
  figma?: {
    sessionId?: string;
    fileName?: string;
    fileKey?: string;
    link?: string;
    linkVerified?: boolean;
  };
  /** Plain-language instructions while the job waits for the user. */
  waitingFor?: string;
  error?: string;
}

export interface CaptureRecordMeta {
  id: string;
  jobId: string;
  itemKey: string;
  url?: string;
  pageName: string;
  viewport: ViewportSpec;
  frameName: string;
  capturedAt: string;
  summary: CaptureSummary;
}
