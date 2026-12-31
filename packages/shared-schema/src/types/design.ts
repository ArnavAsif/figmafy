import type {
  AssetLifecycleStatus,
  AssetStatus,
  CaptureInteractiveState,
  CaptureMode,
  CaptureViewport,
  CaptureWarning,
} from './raw.js';

export const SCHEMA_VERSION = '1.1.0';

export type DesignNodeType =
  | 'FRAME'
  | 'TEXT'
  | 'IMAGE'
  | 'VECTOR'
  | 'GROUP'
  | 'RECTANGLE'
  | 'ELLIPSE'
  | 'LINE';

export type FigmaBlendMode =
  | 'PASS_THROUGH'
  | 'NORMAL'
  | 'DARKEN'
  | 'MULTIPLY'
  | 'COLOR_BURN'
  | 'LIGHTEN'
  | 'SCREEN'
  | 'COLOR_DODGE'
  | 'OVERLAY'
  | 'SOFT_LIGHT'
  | 'HARD_LIGHT'
  | 'DIFFERENCE'
  | 'EXCLUSION'
  | 'HUE'
  | 'SATURATION'
  | 'COLOR'
  | 'LUMINOSITY';

export type ReconstructionStrategy = 'EDITABLE' | 'HYBRID_PARTIAL' | 'RASTER_FALLBACK';

export interface RGBA {
  /** 0..1 */
  r: number;
  /** 0..1 */
  g: number;
  /** 0..1 */
  b: number;
  /** 0..1 */
  a: number;
}

export interface GradientStop {
  position: number;
  color: RGBA;
}

export interface SolidPaint {
  type: 'SOLID';
  color: RGBA;
  opacity?: number;
  visible?: boolean;
}

export interface GradientPaint {
  type: 'GRADIENT_LINEAR' | 'GRADIENT_RADIAL' | 'GRADIENT_ANGULAR';
  gradientStops: GradientStop[];
  /** 2x3 Figma affine transform matrix [[a,b,tx],[c,d,ty]] */
  gradientTransform: [[number, number, number], [number, number, number]];
  opacity?: number;
  visible?: boolean;
}

export interface ImagePaint {
  type: 'IMAGE';
  imageAssetId: string;
  scaleMode: 'FILL' | 'FIT' | 'CROP' | 'TILE';
  /** Tile size relative to the image's own size (TILE only) */
  scalingFactor?: number;
  /** Original CSS object-position or background-position (e.g. "50% 0%") */
  objectPosition?: string;
  naturalWidth?: number;
  naturalHeight?: number;
  opacity?: number;
  visible?: boolean;
}

export type Paint = SolidPaint | GradientPaint | ImagePaint;

export interface Stroke {
  color: RGBA;
  /** A gradient border. Replaces `color`. */
  paint?: Paint;
  weight: number;
  /** Optional individual stroke weights when CSS borders differ per side */
  topWeight?: number;
  rightWeight?: number;
  bottomWeight?: number;
  leftWeight?: number;
  align: 'INSIDE' | 'CENTER' | 'OUTSIDE';
  dashPattern?: number[];
  style?: 'SOLID' | 'DASHED' | 'DOTTED';
}

export interface Effect {
  type: 'DROP_SHADOW' | 'INNER_SHADOW' | 'LAYER_BLUR' | 'BACKGROUND_BLUR';
  visible: boolean;
  color?: RGBA;
  offset?: { x: number; y: number };
  radius: number;
  spread?: number;
}

export interface CornerRadius {
  topLeft: number;
  topRight: number;
  bottomRight: number;
  bottomLeft: number;
}

export interface Padding {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export type LayoutMode = 'NONE' | 'HORIZONTAL' | 'VERTICAL';
export type AxisSizingMode = 'FIXED' | 'AUTO';
export type PrimaryAxisAlign = 'MIN' | 'CENTER' | 'MAX' | 'SPACE_BETWEEN';
export type CounterAxisAlign = 'MIN' | 'CENTER' | 'MAX' | 'BASELINE';

export interface Constraints {
  horizontal: 'MIN' | 'CENTER' | 'MAX' | 'STRETCH' | 'SCALE';
  vertical: 'MIN' | 'CENTER' | 'MAX' | 'STRETCH' | 'SCALE';
}

export interface TypographyStyle {
  fontFamily: string;
  /** Internal OpenType names can differ from CSS aliases and weight labels. */
  fontStyleName?: string;
  fontPostscript?: string;
  fontFaceId?: string;
  /** Outlines traced from the browser's own drawing (scripts, accents, symbols), in fontOutlines. */
  drawnFaceId?: string;
  /** The page's font for non-Latin script characters, when Figma serves it. */
  scriptFontFamily?: string;
  fontFallbacks: string[];
  fontSize: number;
  fontWeight: number;
  fontStyle: 'NORMAL' | 'ITALIC';
  lineHeightPx?: number;
  lineHeightPercent?: number;
  letterSpacingPx: number;
  wordSpacingPx?: number;
  paragraphSpacingPx?: number;
  paragraphIndentPx?: number;
  textAlignHorizontal: 'LEFT' | 'CENTER' | 'RIGHT' | 'JUSTIFIED';
  /** The paragraph's base direction, when it is right to left. */
  direction?: 'RTL';
  textAlignVertical?: 'TOP' | 'CENTER' | 'BOTTOM';
  textTransform: 'ORIGINAL' | 'UPPER' | 'LOWER' | 'TITLE';
  textDecoration: 'NONE' | 'UNDERLINE' | 'STRIKETHROUGH';
  /** Set when the line under the text has a colour or weight of its own. */
  decorationColor?: RGBA;
  decorationThicknessPx?: number;
  /** Distance from the middle of a line down to the baseline, per px of font size. */
  baselineRatio?: number;
  whiteSpace?: string;
  /** Expected number of lines as rendered in Chrome */
  expectedLineCount?: number;
  /** UTF-16 starts in the normalized text and browser widths in CSS pixels. */
  measuredLines?: Array<{ start: number; width: number; x?: number }>;
  /** True when the browser rendered this text on a single line */
  isSingleLine?: boolean;
  /** Variable font variation settings when present */
  fontVariationSettings?: string;
  color: RGBA;
}

/**
 * Character-range styling for consolidated rich-text paragraphs (e.g. bold/italic/colored/link spans).
 */
export interface TextStyleRange {
  start: number;
  end: number;
  typography: TypographyStyle;
  /** Optional range-specific fills (e.g. `background-clip: text` GRADIENT_LINEAR on an inline span) */
  fills?: Paint[];
  href?: string;
  /** How far a superscript stands above the baseline (below it when negative). */
  raisePx?: number;
}

export interface AutoLayoutHint {
  detected: boolean;
  applied: boolean;
  reason?: string;
  sourceDisplay: string;
}

export interface NodeMetadata {
  sourceTag?: string;
  sourceId?: string;
  sourceClasses?: string[];
  role?: string;
  href?: string;
  alt?: string;
  objectFit?: string;
  naturalWidth?: number;
  naturalHeight?: number;
  isButton?: boolean;
  isLink?: boolean;
  isPseudo?: 'before' | 'after' | 'marker';
  isShadowHost?: boolean;
  positionMode?: 'STATIC' | 'RELATIVE' | 'ABSOLUTE' | 'FIXED' | 'STICKY';
  zIndex?: number;
  autoLayoutHint?: AutoLayoutHint;
  gridInfo?: {
    templateColumns: string;
    templateRows: string;
    columnGap: number;
    rowGap: number;
  };
  unsupportedCss?: Record<string, string>;
  fallbackReason?: string;
}

export interface DesignNode {
  id: string;
  type: DesignNodeType;
  name: string;
  /** Parent-relative X coordinate in px */
  x: number;
  /** Parent-relative Y coordinate in px */
  y: number;
  width: number;
  height: number;
  /** Clockwise CSS rotation in degrees (converted to Figma counter-clockwise in plugin) */
  rotation?: number;
  /** Drawn upside down (Figma's Flip vertical) before its rotation. A sideways flip is this plus 180 degrees. */
  mirrored?: boolean;
  blendMode?: FigmaBlendMode;
  reconstructionStrategy?: ReconstructionStrategy;
  fills: Paint[];
  strokes: Stroke[];
  effects: Effect[];
  opacity: number;
  cornerRadius: CornerRadius;
  clipping: boolean;
  layoutMode: LayoutMode;
  primaryAxisSizingMode: AxisSizingMode;
  counterAxisSizingMode: AxisSizingMode;
  primaryAxisAlignItems?: PrimaryAxisAlign;
  counterAxisAlignItems?: CounterAxisAlign;
  layoutWrap?: 'NO_WRAP' | 'WRAP';
  layoutPositioning?: 'AUTO' | 'ABSOLUTE';
  padding: Padding;
  itemSpacing: number;
  counterAxisSpacing?: number;
  constraints: Constraints;
  typography?: TypographyStyle;
  text?: string;
  /** Rich-text inline runs when a paragraph contains mixed inline styling */
  textRuns?: TextStyleRange[];
  imageAssetId?: string;
  svgAssetId?: string;
  svgMarkup?: string;
  /** Optional sanitized SVG shape used as a Figma vector mask (`isMask = true`) for CSS `clip-path` */
  clipMaskSvg?: string;
  /** The alpha of this layer masks the siblings painted after it. */
  isMask?: boolean;
  children: DesignNode[];
  metadata?: NodeMetadata;
}

export interface AssetManifestEntry {
  id: string;
  kind: 'image' | 'svg' | 'background' | 'font';
  originalUrl?: string;
  mimeType: string;
  width?: number;
  height?: number;
  /** Present in standalone JSON export when retrieved safely */
  dataUri?: string;
  /** Present for inline SVG assets */
  svgMarkup?: string;
  /** Present in ZIP exports e.g. assets/img-001.png */
  zipPath?: string;
  byteLength?: number;
  status: AssetStatus;
  /** Explicit v1.2 asset lifecycle status */
  lifecycleStatus?: AssetLifecycleStatus;
  error?: string;
}

export interface CaptureMetadata {
  schemaVersion: string;
  generator: string;
  capturedAt: string;
  url: string;
  domain: string;
  title: string;
  mode: CaptureMode;
  captureState?: CaptureInteractiveState;
  viewport: CaptureViewport;
  pageWidth: number;
  pageHeight: number;
  fontsDetected: string[];
  thumbnailDataUrl?: string;
}

export interface DesignStats {
  totalNodes: number;
  frameNodes: number;
  textNodes: number;
  imageNodes: number;
  vectorNodes: number;
  shapeNodes: number;
  autoLayoutFrames: number;
  unsupportedElements: number;
  missingAssets: number;
  embeddedAssets: number;
}

export type VisualMismatchCategory =
  | 'POSITION'
  | 'SIZE'
  | 'COLOR'
  | 'MISSING_ASSET'
  | 'MISSING_BUTTON_TEXT'
  | 'TEXT_WRAPPING'
  | 'TYPOGRAPHY'
  | 'SPACING'
  | 'CLIPPING'
  | 'UNSUPPORTED_CSS'
  | 'LAYOUT_FALLBACK'
  | 'ANIMATION';

export interface DiagnosticEntry {
  category: VisualMismatchCategory;
  severity: 'error' | 'warning' | 'info';
  nodeId?: string;
  nodeName?: string;
  expected: string;
  actual: string;
  reason: string;
  fallbackUsed: boolean;
}

export interface VisualMismatchItem {
  category: VisualMismatchCategory;
  severity: 'info' | 'warning';
  nodeId?: string;
  nodeName?: string;
  message: string;
}

export interface PixelComparisonSummary {
  compared: boolean;
  /** 0..100 estimated structural/color similarity when browser screenshot comparison ran */
  similarityPercent?: number;
  mismatchedPixelPercent?: number;
  comparedWidth?: number;
  comparedHeight?: number;
  note: string;
}

export interface QualityReport {
  /** Honest 0..100 fidelity estimate; never reports 100 when mismatches or fallbacks exist */
  estimatedScore: number;
  totalElementsDetected: number;
  reconstructedEditable: number;
  hybridPartialCount: number;
  rasterFallbackCount: number;
  imagesEmbedded: number;
  imagesMissing: number;
  packagedAssets?: number;
  svgsEmbedded: number;
  autoLayoutApplied: number;
  layoutFallbackCount: number;
  unsupportedCssCount: number;
  unsupportedCssProperties: string[];
  unloadedFonts: string[];
  missingButtonTextCount?: number;
  textWrappingMismatches?: number;
  animationWarnings?: number;
  mismatches: VisualMismatchItem[];
  /** Detailed per-element diagnostics (what failed, expected vs actual, reason, fallback) */
  diagnostics?: DiagnosticEntry[];
  pixelComparison?: PixelComparisonSummary;
}

export interface Web2FigmaDocument {
  schemaVersion: string;
  /** Only glyphs used by this capture, keyed by fontFaceId or drawnFaceId, then character, cluster or word. An empty path is a colour emoji. */
  fontOutlines?: Record<string, Record<string, { path: string; advance: number }>>;
  metadata: CaptureMetadata;
  root: DesignNode;
  assets: Record<string, AssetManifestEntry>;
  stats: DesignStats;
  warnings: CaptureWarning[];
  qualityReport?: QualityReport;
}
