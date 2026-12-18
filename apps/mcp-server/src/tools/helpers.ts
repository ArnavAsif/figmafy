import { z } from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { toBridgeError } from '../bridge/types.js';
import { UrlPolicyError } from '../validation/url.js';
import type { JobRecord, ViewportSpec } from '../jobs/types.js';
import { TERMINAL_STATES } from '../jobs/types.js';

export const VIEWPORT_PRESETS: Record<string, number> = {
  desktop: 1440,
  laptop: 1280,
  tablet: 768,
  mobile: 390,
};

export const viewportInput = z.union([
  z.enum(['desktop', 'laptop', 'tablet', 'mobile']),
  z.number().int().min(320).max(2560),
  z.object({
    name: z.string().min(1).max(40).describe('Frame label, e.g. "Desktop"'),
    width: z.number().int().min(320).max(2560),
    height: z.number().int().min(320).max(4000).optional(),
  }),
]).describe('A preset (desktop 1440, laptop 1280, tablet 768, mobile 390), a width in px (320-2560), or {name, width}.');

export type ViewportInput = z.infer<typeof viewportInput>;

function nameForWidth(width: number): string {
  if (width >= 1200) return 'Desktop';
  if (width >= 1024) return 'Laptop';
  if (width >= 600) return 'Tablet';
  return 'Mobile';
}

export function normalizeViewports(inputs: ViewportInput[] | undefined): ViewportSpec[] {
  const list = inputs?.length ? inputs : (['desktop'] as ViewportInput[]);
  const out: ViewportSpec[] = [];
  for (const input of list) {
    let spec: ViewportSpec;
    if (typeof input === 'string') {
      spec = { name: input.charAt(0).toUpperCase() + input.slice(1), width: VIEWPORT_PRESETS[input]! };
    } else if (typeof input === 'number') {
      spec = { name: nameForWidth(input), width: input };
    } else {
      spec = { name: input.name.trim(), width: input.width, height: input.height };
    }
    if (!out.some(v => v.width === spec.width && v.name === spec.name)) out.push(spec);
  }
  if (out.length > 8) throw new Error('Up to 8 viewports can be captured per request.');
  return out;
}

export const captureOptionsInput = {
  includeImages: z.boolean().optional().describe('Embed images and background images (default true).'),
  hideWidgets: z.boolean().optional().describe('Temporarily hide cookie banners and chat widgets during capture (default true).'),
  settleSeconds: z.number().min(0).max(30).optional().describe('Extra wait after the page loads, for animations or late content (default 1.5).'),
  maxElements: z.number().int().min(500).max(25000).optional().describe('Element limit for very large pages (default 25000).'),
  retries: z.number().int().min(0).max(5).optional().describe('Automatic retries for a failed capture (default from config, 2).'),
  waitSeconds: z.number().int().min(0).max(900).optional().describe('How long to wait for the result before returning the job status (default 240). Poll get_capture_status afterwards.'),
};

export function ok(data: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
  };
}

export function fail(error: unknown, hint?: string): CallToolResult {
  const isPolicy = error instanceof UrlPolicyError;
  const err = isPolicy ? { code: 'INVALID_URL', message: (error as Error).message } : toBridgeError(error);
  const data = { error: { code: err.code, message: err.message }, ...(hint ? { hint } : {}) };
  return { isError: true, content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

/** The compact job view returned by tools. */
export function jobView(job: JobRecord, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const terminal = TERMINAL_STATES.has(job.state);
  let nextStep: string | undefined;
  if (job.waitingFor) nextStep = `Ask the user to: ${job.waitingFor} Then call get_capture_status with this jobId.`;
  else if (!terminal) nextStep = 'Still running. Call get_capture_status with this jobId to follow progress.';
  else if (job.state === 'COMPLETED' || job.state === 'PARTIALLY_COMPLETED') nextStep = 'Call get_quality_report for details.';
  else if (job.state === 'FAILED') nextStep = 'Check the errors. retry_capture re-runs failed items.';
  return {
    jobId: job.id,
    kind: job.spec.kind,
    state: job.state,
    message: job.message,
    percent: job.percent,
    waitingFor: job.waitingFor,
    error: job.error,
    figma: job.figma
      ? {
          fileName: job.figma.fileName,
          link: job.figma.link,
          linkVerified: job.figma.linkVerified ?? false,
          linkNote: job.figma.link
            ? job.figma.linkVerified
              ? 'Link built from the file key reported by the Figmafy plugin.'
              : 'Link provided by the user; not verified by Figmafy.'
            : 'Figma does not let public plugins read the file link. Share it from Figma if needed.',
        }
      : undefined,
    items: job.items.map(item => ({
      key: item.key,
      url: item.url,
      page: item.pageName,
      frame: item.frameName,
      viewportWidth: item.viewport.width || undefined,
      capture: item.capture.state,
      captureId: item.capture.captureId,
      captureError: item.capture.error,
      elements: item.capture.summary?.totalNodes,
      criticalIssues: item.capture.summary?.critical.length ? item.capture.summary.critical : undefined,
      import: item.import?.state,
      importError: item.import?.error,
      figmaNodeId: item.import?.result?.nodeId,
      reusedExistingFrame: item.import?.result?.skipped || undefined,
    })),
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    nextStep,
    ...extra,
  };
}
