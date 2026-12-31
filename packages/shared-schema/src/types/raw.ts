export type CaptureMode =
  | 'full-page'
  | 'selected-section'
  | 'multi-section'
  | 'visible-viewport';

export type ViewportPreset = 'current' | 'desktop' | 'laptop' | 'tablet' | 'mobile' | 'custom';

export type CaptureInteractiveState =
  | 'current'
  | 'hover'
  | 'dropdown-open'
  | 'menu-open'
  | 'modal-open'
  | 'accordion-open'
  | 'tab-selected';

export interface CaptureViewport {
  preset: ViewportPreset;
  /** Actual captured viewport width in CSS pixels */
  width: number;
  /** Actual captured viewport height in CSS pixels */
  height: number;
  /** Device pixel ratio at capture time */
  devicePixelRatio: number;
  /** True when the extension opened/resized a window to simulate a target viewport width */
  simulated: boolean;
  /** Requested target width when simulated is true */
  requestedWidth?: number;
}

export type AnimationCaptureMode = 'stable' | 'current-state';

export type AssetLifecycleStatus =
  | 'EXTRACTED'
  | 'PACKAGED'
  | 'IMPORTED'
  | 'FAILED'
  | 'BLOCKED_BY_CORS'
  | 'UNSUPPORTED';

export interface CaptureOptions {
  mode: CaptureMode;
  viewportPreset: ViewportPreset;
  customViewportWidth?: number;
  includeImages: boolean;
  includeSvgs: boolean;
  includeBackgroundImages: boolean;
  extractTypography: boolean;
  extractColors: boolean;
  preserveDimensionsAndSpacing: boolean;
  detectFlexboxAndGrid: boolean;
  generateAutoLayoutHints: boolean;
  includeBordersAndShadows: boolean;
  captureLinksAndButtons: boolean;
  /** Advanced v1.1+ capture controls */
  recordMotion?: boolean;
  motionMode?: 'auto' | 'always' | 'off';
  browserReference?: boolean;
  hideWidgets?: boolean;
  pauseAnimations?: boolean;
  animationMode?: AnimationCaptureMode;
  waitForFontsAndImages?: boolean;
  highFidelityMode?: boolean;
  preserveEditableText?: boolean;
  includeShadowDom?: boolean;
  captureVideoPosters?: boolean;
  captureState?: CaptureInteractiveState;
  /** Optional delay (ms) before capture so user can open dropdown/hover/modal state cleanly */
  stateCaptureDelayMs?: number;
  /** Configurable safeguards for huge pages */
  maxNodes: number;
  maxDepth: number;
  maxScrollSteps: number;
  scrollStepDelayMs: number;
}

export const DEFAULT_CAPTURE_OPTIONS: CaptureOptions = {
  mode: 'full-page',
  viewportPreset: 'current',
  customViewportWidth: 1440,
  includeImages: true,
  includeSvgs: true,
  includeBackgroundImages: true,
  extractTypography: true,
  extractColors: true,
  preserveDimensionsAndSpacing: true,
  detectFlexboxAndGrid: true,
  generateAutoLayoutHints: true,
  hideWidgets: true,
  // Recorded GIFs of moving areas come out blurred and cut. Captures stay
  // static, editable layers unless the user turns recording on.
  motionMode: 'off',
  includeBordersAndShadows: true,
  captureLinksAndButtons: true,
  pauseAnimations: true,
  animationMode: 'stable',
  waitForFontsAndImages: true,
  highFidelityMode: true,
  preserveEditableText: true,
  includeShadowDom: true,
  captureVideoPosters: true,
  captureState: 'current',
  stateCaptureDelayMs: 0,
  maxNodes: 25000,
  maxDepth: 48,
  maxScrollSteps: 100,
  scrollStepDelayMs: 180,
};

export interface BoxSides {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface RawGeometry {
  /** Document-relative X coordinate (px) */
  x: number;
  /** Document-relative Y coordinate (px) */
  y: number;
  width: number;
  height: number;
  top: number;
  right: number;
  bottom: number;
  left: number;
  minWidth?: string;
  maxWidth?: string;
  minHeight?: string;
  maxHeight?: string;
  margin: BoxSides;
  padding: BoxSides;
  boxSizing: string;
  position: string;
  zIndex: string;
  isStackingContext?: boolean;
  transform: string;
  transformOrigin?: string;
  /** Clockwise angle of an element that was turned upright to be measured. */
  rotation?: number;
  /** It was also drawn upside down before that rotation. */
  mirrored?: boolean;
  /** Untransformed CSS layout box dimensions (HTMLElement.offsetWidth/offsetHeight) for accurate rotated/skewed reconstruction */
  offsetWidth?: number;
  offsetHeight?: number;
  scrollWidth?: number;
  scrollHeight?: number;
  scrollLeft?: number;
  scrollTop?: number;
}

export interface RawTypography {
  fontFamily: string;
  fontSize: number;
  fontWeight: string;
  fontStyle: string;
  lineHeight: string;
  letterSpacing: string;
  wordSpacing?: string;
  textIndent?: string;
  verticalAlign?: string;
  textAlign: string;
  textTransform: string;
  textDecoration: string;
  textDecorationColor?: string;
  textDecorationThickness?: string;
  /** Distance from the middle of a line down to the baseline, per px of font size. */
  baselineRatio?: number;
  textUnderlineOffset?: string;
  textShadow?: string;
  fontVariationSettings?: string;
  webkitTextFillColor?: string;
  /** `-webkit-text-stroke`: an outline drawn on the letters' edge. */
  textStroke?: { width: number; color: string };
  color: string;
  whiteSpace: string;
  wordBreak: string;
  fontLoaded?: boolean;
  /** Measured line count in the browser via Range.getClientRects() or box height */
  measuredLineCount?: number;
  /** `left`, `top` and `height` place each line on the page, to join the lines of mixed inline text. */
  measuredLines?: Array<{ start: number; width: number; x?: number; left?: number; top?: number; height?: number }>;
  /** Set for right-to-left text. */
  direction?: 'rtl';
  /** Measured inline text glyph width via Range.getBoundingClientRect().width */
  measuredTextWidth?: number;
  /** Exact offset of first glyph rect relative to element's border-box (left, top) */
  measuredTextOffsetX?: number;
  measuredTextOffsetY?: number;
}

export interface RawBorderSide {
  width: number;
  style: string;
  color: string;
}

export interface RawBorderRadius {
  topLeft: number;
  topRight: number;
  bottomRight: number;
  bottomLeft: number;
}

export interface RawVisualStyles {
  backgroundColor: string;
  backgroundImage: string;
  backgroundSize: string;
  backgroundPosition: string;
  backgroundRepeat: string;
  backgroundClip?: string;
  opacity: number;
  borderTop: RawBorderSide;
  borderRight: RawBorderSide;
  borderBottom: RawBorderSide;
  borderLeft: RawBorderSide;
  borderRadius: RawBorderRadius;
  boxShadow: string;
  textShadow?: string;
  outline: string;
  overflowX: string;
  overflowY: string;
  visibility: string;
  mixBlendMode: string;
  isolation?: string;
  filter: string;
  backdropFilter: string;
  clipPath: string;
  /** Shapes of the `<clipPath>` that `clip-path: url(#id)` names; in shares of the box when `perBox`. */
  clipShapes?: { markup: string; perBox: boolean };
  /** A mask made of gradients, usually fading the element out at its edges. */
  mask?: { image: string; size: string; position: string; repeat: string; intersect: boolean };
  /** A mask that cuts the middle out and leaves a border of this width, painted with the background. */
  maskRing?: BoxSides;
}

export interface RawLayoutStyles {
  display: string;
  flexDirection: string;
  flexWrap: string;
  justifyContent: string;
  alignItems: string;
  alignSelf: string;
  flexGrow: number;
  flexShrink: number;
  rowGap: number;
  columnGap: number;
  gridTemplateColumns: string;
  gridTemplateRows: string;
  gridAutoFlow: string;
}

export interface RawMediaInfo {
  kind: 'img' | 'svg' | 'background' | 'canvas' | 'video-poster';
  src?: string;
  alt?: string;
  naturalWidth?: number;
  naturalHeight?: number;
  objectFit?: string;
  objectPosition?: string;
  svgMarkup?: string;
  assetId?: string;
}

export interface RawElementNode {
  id: string;
  tag: string;
  elementId?: string;
  classNames: string[];
  role?: string;
  href?: string;
  inputType?: string;
  placeholder?: string;
  /** The `::placeholder` colour and opacity, when they differ from the control's text. */
  placeholderStyle?: { color: string; opacity: number };
  ariaLabel?: string;
  isPseudo?: 'before' | 'after' | 'marker';
  isTextLeaf?: boolean;
  isShadowHost?: boolean;
  /** Visible direct text belonging to this node (never duplicated across ancestors) */
  text?: string;
  /** Whitespace between inline siblings before trimming their individual text. */
  spaceBefore?: boolean;
  /** Total visible text across this interactive element's subtree (for button integrity diagnostics) */
  visibleTextSnapshot?: string;
  geometry: RawGeometry;
  typography: RawTypography;
  visual: RawVisualStyles;
  layout: RawLayoutStyles;
  media?: RawMediaInfo;
  backgroundAssetId?: string;
  /** Ordered background image asset IDs when multiple CSS background-image layers exist */
  backgroundAssetIds?: string[];
  /** A colour cut out by a url() CSS mask (icon), baked into an image after traversal. */
  maskIcon?: { url: string; color: string; size: string; position: string };
  children: RawElementNode[];
}

export type AssetStatus =
  | 'embedded'
  | 'inline-svg'
  | 'remote-fallback'
  | 'failed-cors'
  | 'failed-network'
  | 'missing';

export interface RawAssetRecord {
  id: string;
  kind: 'image' | 'svg' | 'background' | 'font';
  originalUrl?: string;
  mimeType: string;
  width?: number;
  height?: number;
  /** Base64 data URI or raw UTF-8 SVG markup when available */
  dataUri?: string;
  svgMarkup?: string;
  /** Relative path inside ZIP export e.g. assets/img-001.png */
  zipPath?: string;
  byteLength?: number;
  /** Optional CSS filter (e.g. grayscale(1) brightness(0.84)) to bake into rasterized image */
  cssFilter?: string;
  status: AssetStatus;
  /** Explicit v1.2 asset lifecycle status */
  lifecycleStatus?: AssetLifecycleStatus;
  error?: string;
}

export interface CaptureWarning {
  code:
    | 'CORS_ASSET_BLOCKED'
    | 'ASSET_FETCH_FAILED'
    | 'UNSUPPORTED_CSS'
    | 'MAX_NODES_REACHED'
    | 'MAX_DEPTH_REACHED'
    | 'SCROLL_LIMIT_REACHED'
    | 'FONT_NOT_LOADED'
    | 'SVG_FALLBACK'
    | 'LARGE_IMAGE'
    | 'SIMULATED_VIEWPORT_NOTE'
    | 'VISUAL_MISMATCH'
    /** A visible canvas read back with no pixels (WebGL clears its buffer after drawing). */
    | 'BLANK_CANVAS'
    /** The capture window was hidden or covered, so the page paused its animations and lazy loading. */
    | 'PAGE_HIDDEN';
  message: string;
  nodeId?: string;
  detail?: string;
}

export interface CaptureStats {
  totalElements: number;
  textNodes: number;
  imageNodes: number;
  svgNodes: number;
  unsupportedElements: number;
  missingAssets: number;
  embeddedAssets: number;
  durationMs: number;
  truncated: boolean;
}

export interface RawCaptureDocument {
  captureVersion: string;
  capturedAt: string;
  url: string;
  domain: string;
  title: string;
  mode: CaptureMode;
  captureState?: CaptureInteractiveState;
  viewport: CaptureViewport;
  pageDimensions: {
    width: number;
    height: number;
    originX: number;
    originY: number;
  };
  options: CaptureOptions;
  root: RawElementNode;
  assets: Record<string, RawAssetRecord>;
  fontsDetected: string[];
  warnings: CaptureWarning[];
  stats: CaptureStats;
  /** Optional low-res preview data URL captured via chrome.tabs.captureVisibleTab */
  thumbnailDataUrl?: string;
}
