import { DEFAULT_CAPTURE_OPTIONS, type CaptureOptions } from '@web2figma/shared-schema';

// Older versions persisted these overlays even after Advanced settings closed.
export function editableCaptureOptions(options: CaptureOptions): CaptureOptions {
  return { ...options, browserReference: false, recordMotion: false };
}

// Keep viewport choices and limits. Retire stale switches such as "current
// frame" or disabled typography that no longer appear on the capture screen.
export function restoreCaptureOptions(saved: Partial<CaptureOptions>): CaptureOptions {
  const options = { ...DEFAULT_CAPTURE_OPTIONS, ...saved };
  const { mode, viewportPreset, customViewportWidth, maxNodes, maxScrollSteps, motionMode } = options;
  return editableCaptureOptions({
    ...DEFAULT_CAPTURE_OPTIONS, mode, viewportPreset, customViewportWidth, maxNodes, maxScrollSteps,
    // 'auto' was the default before 1.8.18 and recorded GIFs on most pages.
    motionMode: motionMode === 'always' ? 'always' : 'off',
    stateCaptureDelayMs: saved.motionMode ? options.stateCaptureDelayMs : 0,
    hideWidgets: saved.motionMode ? options.hideWidgets : true,
  });
}
