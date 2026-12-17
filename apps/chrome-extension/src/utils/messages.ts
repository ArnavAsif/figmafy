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
  updatedAt: number;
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
  | { type: 'CAPTURE_ACTIVE_FRAME' }
  | { type: 'CAPTURE_READY' }
  | { type: 'PING_CONTENT' }
  | { type: 'GET_ACTIVE_TAB_INFO' }
  | { type: 'GET_CAPTURE_STATE' }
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
    }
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
