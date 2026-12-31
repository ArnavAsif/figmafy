import type {
  CaptureOptions,
  CaptureViewport,
  Web2FigmaDocument,
} from '@web2figma/shared-schema';

export type CaptureStage =
  | 'IDLE'
  | 'PREPARING'
  | 'SCROLLING_LAZY_LOAD'
  | 'TRAVERSING'
  | 'EXTRACTING_ASSETS'
  | 'CONVERTING'
  | 'FINALIZING'
  | 'COMPLETED'
  | 'CANCELLED'
  | 'ERROR';

export interface CaptureProgressEvent {
  stage: CaptureStage;
  percent: number;
  message: string;
}

export interface ActiveTabInfo {
  tabId: number;
  url: string;
  domain: string;
  title: string;
  favIconUrl?: string;
  accessible: boolean;
  restrictedReason?: string;
  windowWidth?: number;
  windowHeight?: number;
}

export interface StoredCaptureState {
  status: 'idle' | 'capturing' | 'selecting' | 'completed' | 'error';
  progress?: CaptureProgressEvent;
  error?: string;
  document?: Web2FigmaDocument;
  tabId?: number;
  /** The page that tab showed when the capture ended. */
  pageId?: string;
  updatedAt: number;
}

/** What the website shows about a running capture (see content/statusPill). */
export interface CaptureStatusNote {
  state: 'running' | 'done' | 'error';
  percent: number;
  message: string;
}

export interface McpAutomationSettings {
  enabled: boolean;
  /** 'auto' tries every Figmafy port (3847-3850). */
  port: number | 'auto';
  autoReconnect: boolean;
  allowBatch: boolean;
  /** Used when Claude does not request a width. */
  defaultViewport: 'desktop' | 'laptop' | 'tablet' | 'mobile';
}

export const DEFAULT_MCP_SETTINGS: McpAutomationSettings = {
  enabled: false,
  port: 'auto',
  autoReconnect: true,
  allowBatch: true,
  defaultViewport: 'desktop',
};

export interface McpAutomationStatus {
  settings: McpAutomationSettings;
  state: 'disabled' | 'unpaired' | 'connecting' | 'connected' | 'disconnected' | 'error';
  paired: boolean;
  hostPermission: boolean;
  port?: number;
  serverVersion?: string;
  error?: string;
  lastTestMs?: number;
  activeTask?: { url: string; message: string; percent: number };
}

export interface VisualRequest {
  type: 'CAPTURE_VISUAL';
  kind: 'motion' | 'tile' | 'stop';
  width: number;
  height: number;
  viewportWidth?: number;
  viewportHeight?: number;
  cropTop?: number;
  cropHeight?: number;
}

export interface VisualSlice {
  dataUri: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export type ExtensionMessage =
  | VisualRequest
  /** Background -> offscreen page: copy a design JSON as Figma paste data. */
  | { type: 'OFFSCREEN_COPY_FIGMA'; document: string }
  /** Background -> offscreen page: record this tab, or stop when there is no stream. */
  | { type: 'OFFSCREEN_RECORD'; tabId?: number; streamId?: string; width?: number; height?: number }
  | { type: 'CAPTURE_ACTIVE_FRAME' }
  /** Background -> content: show capture progress on the page, or remove it. */
  | { type: 'CAPTURE_STATUS'; note?: CaptureStatusNote }
  /** Content -> background: the page is hidden; keep it rendering or bring its window to the front. */
  | { type: 'SHOW_CAPTURE_WINDOW' }
  /** Background -> popup: a capture finished or failed. */
  | { type: 'CAPTURE_READY' }
  | { type: 'PING_CONTENT' }
  | { type: 'GET_ACTIVE_TAB_INFO' }
  /** `watching`: this popup followed the capture, so it gets the result on any tab. */
  | { type: 'GET_CAPTURE_STATE'; watching?: boolean }
  | { type: 'CLEAR_CAPTURE_STATE' }
  | {
      type: 'REQUEST_CAPTURE';
      tabId: number;
      workArea: { left: number; top: number; width: number; height: number; frameWidth: number };
      options: CaptureOptions;
    }
  | {
      type: 'RUN_CAPTURE_IN_CONTENT';
      options: CaptureOptions;
      viewportOverride?: Partial<CaptureViewport>;
      useSelectorResult?: boolean;
      /** MCP automation: capture the first element matching each selector. */
      selectors?: string[];
      /** MCP automation: tags progress messages so the popup ignores them. */
      automationId?: string;
    }
  | {
      type: 'START_SECTION_PICKER';
      tabId: number;
      options: CaptureOptions;
    }
  | {
      type: 'CONTENT_START_SECTION_PICKER';
      options: CaptureOptions;
    }
  | {
      type: 'CANCEL_CAPTURE';
      tabId?: number;
    }
  | {
      type: 'CONTENT_CANCEL_CAPTURE';
    }
  | {
      type: 'CAPTURE_PROGRESS';
      progress: CaptureProgressEvent;
      automationId?: string;
    }
  | { type: 'MCP_GET_STATUS' }
  | { type: 'MCP_UPDATE_SETTINGS'; settings: Partial<McpAutomationSettings> }
  | { type: 'MCP_PAIR'; code: string }
  | { type: 'MCP_TEST' }
  | { type: 'MCP_DISCONNECT' }
  | { type: 'MCP_FORGET' }
  | { type: 'MCP_STATUS'; status: McpAutomationStatus }
  | {
      type: 'SECTION_CAPTURE_COMPLETE';
      document: Web2FigmaDocument;
    }
  | {
      type: 'SECTION_CAPTURE_ERROR';
      error: string;
    }
  | {
      type: 'SECTION_PICKER_CANCELLED';
    }
  | {
      type: 'FETCH_ASSET_VIA_BACKGROUND';
      url: string;
    }
  | {
      type: 'DOWNLOAD_EXPORT';
      filename: string;
      dataUrl: string;
    };

export function checkUrlAccessibility(url: string | undefined): {
  accessible: boolean;
  domain: string;
  restrictedReason?: string;
} {
  if (!url) {
    return {
      accessible: false,
      domain: 'Unknown',
      restrictedReason: 'No active webpage URL detected.',
    };
  }

  const lower = url.toLowerCase();
  if (
    lower.startsWith('chrome://') ||
    lower.startsWith('chrome-extension://') ||
    lower.startsWith('edge://') ||
    lower.startsWith('brave://') ||
    lower.startsWith('about:') ||
    lower.startsWith('devtools://') ||
    lower.startsWith('view-source:')
  ) {
    return {
      accessible: false,
      domain: url.split('/')[0] ?? 'Browser Page',
      restrictedReason: 'Chrome restricts extensions from capturing internal browser pages.',
    };
  }

  if (
    lower.startsWith('https://chrome.google.com/webstore') ||
    lower.startsWith('https://chromewebstore.google.com')
  ) {
    return {
      accessible: false,
      domain: 'chromewebstore.google.com',
      restrictedReason: 'Chrome Web Store pages cannot be scripted by extensions.',
    };
  }

  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.protocol !== 'file:') {
      return {
        accessible: false,
        domain: parsed.protocol,
        restrictedReason: `Unsupported URL scheme (${parsed.protocol}).`,
      };
    }
    return {
      accessible: true,
      domain: parsed.hostname || 'local-file',
    };
  } catch {
    return {
      accessible: false,
      domain: 'Invalid URL',
      restrictedReason: 'Unable to parse current tab URL.',
    };
  }
}

export const VIEWPORT_PRESET_WIDTHS: Record<string, number> = {
  desktop: 1440,
  laptop: 1280,
  tablet: 768,
  mobile: 390,
};
