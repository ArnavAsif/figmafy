import type { CaptureOptions } from '@web2figma/shared-schema';

// Older versions persisted these overlays even after Advanced settings closed.
export function editableCaptureOptions(options: CaptureOptions): CaptureOptions {
  return { ...options, browserReference: false, recordMotion: false };
}
