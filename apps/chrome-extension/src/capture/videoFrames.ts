import { deepQuery } from '../utils/deepQuery.js';
/**
 * Frames of videos whose pixels the page cannot read.
 *
 * A cross-origin video without a poster paints in the browser but its canvas
 * is tainted, so the capture used to leave an empty box. Most video CDNs send
 * CORS headers: a hidden `crossOrigin="anonymous"` copy, sought to the same
 * moment, gives a readable frame.
 */
const frames = new WeakMap<HTMLVideoElement, string>();
const MAX_VIDEOS = 24;
const MAX_SIDE = 1920;

export function videoFrame(video: HTMLVideoElement): string | undefined {
  return frames.get(video);
}

/** Keeps a picture of a video that cannot be read any other way. */
export function setVideoFrame(video: HTMLVideoElement, canvas: HTMLCanvasElement): void {
  frames.set(video, canvas.toDataURL('image/jpeg', 0.92));
}

type FrameRead = { url?: string; tainted?: boolean };

function readFrame(video: HTMLVideoElement): FrameRead {
  const { videoWidth: w, videoHeight: h } = video;
  if (video.readyState < 2 || !w || !h) return {};
  const scale = Math.min(1, MAX_SIDE / Math.max(w, h));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return {};
  try {
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    // A frame that has not been painted yet reads back as all black or clear.
    const probe = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    const step = Math.max(4, Math.floor(probe.length / 4 / 400) * 4);
    let lit = false;
    for (let i = 0; i < probe.length; i += step) {
      if (probe[i + 3]! > 8 && probe[i]! + probe[i + 1]! + probe[i + 2]! > 24) { lit = true; break; }
    }
    return lit ? { url: canvas.toDataURL('image/jpeg', 0.92) } : {};
  } catch {
    return { tainted: true };
  }
}

/** Draws a video frame to a JPEG data URI, or undefined when it is tainted or blank. */
export function drawVideoFrame(video: HTMLVideoElement): string | undefined {
  return readFrame(video).url;
}

function copyFrame(video: HTMLVideoElement, signal: AbortSignal, timeoutMs: number): Promise<string | undefined> {
  const src = video.currentSrc || video.src;
  if (!src || src.startsWith('blob:') || src.startsWith('mediastream:')) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const copy = document.createElement('video');
    let done = false;
    const finish = (value?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      copy.removeAttribute('src');
      copy.load();
      resolve(value);
    };
    const abort = () => finish();
    const timer = setTimeout(finish, timeoutMs);
    signal.addEventListener('abort', abort, { once: true });
    copy.crossOrigin = 'anonymous';
    copy.muted = true;
    copy.preload = 'auto';
    copy.playsInline = true;
    copy.addEventListener('error', () => finish(), { once: true });
    copy.addEventListener('loadeddata', () => {
      const at = Number.isFinite(video.currentTime) && video.currentTime > 0 ? video.currentTime : 0.1;
      if (Math.abs(copy.currentTime - at) < 0.05) finish(drawVideoFrame(copy));
      else copy.currentTime = Math.min(at, Math.max(0, (copy.duration || at) - 0.05));
    }, { once: true });
    copy.addEventListener('seeked', () => finish(drawVideoFrame(copy)), { once: true });
    copy.src = src;
  });
}

/**
 * True when the page shows the video's frames rather than its poster: it has
 * played, moved on, or plays by itself. A poster is often a small thumbnail,
 * so a playing hero video is captured from its own (sharper) frame.
 */
export function showsFrames(video: HTMLVideoElement): boolean {
  return !video.poster || video.played.length > 0 || video.currentTime > 0 || video.autoplay;
}

function waitFor(video: HTMLVideoElement, events: string[], ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (ms <= 0 || signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      for (const name of events) video.removeEventListener(name, done);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    for (const name of events) video.addEventListener(name, done, { once: true });
    signal.addEventListener('abort', done, { once: true });
  });
}

/** Waits for the frame on screen to be fully presented (or a short time). */
function presented(video: HTMLVideoElement): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 250);
    const done = () => { clearTimeout(timer); resolve(); };
    const withCallback = video as HTMLVideoElement & { requestVideoFrameCallback?: (cb: () => void) => number };
    if (!video.paused && withCallback.requestVideoFrameCallback) withCallback.requestVideoFrameCallback(done);
    else requestAnimationFrame(() => requestAnimationFrame(done));
  });
}

/**
 * One sharp frame of a video: waits until it has decoded data, gives an
 * adaptive stream a moment to switch up from its low starting quality,
 * skips a fade-in from black, then pauses it, reads the still frame and
 * lets it play on.
 */
async function settleFrame(video: HTMLVideoElement, signal: AbortSignal, timeoutMs: number): Promise<string | undefined> {
  const deadline = Date.now() + timeoutMs;
  const left = (cap = Infinity) => Math.min(cap, deadline - Date.now());
  if (video.readyState < 2) await waitFor(video, ['loadeddata', 'canplay'], left(), signal);
  const rect = video.getBoundingClientRect();
  const needed = Math.min(MAX_SIDE, rect.width * Math.min(2, window.devicePixelRatio || 1));
  if (!video.paused && video.videoWidth && video.videoWidth < needed * 0.6) {
    await waitFor(video, ['resize'], left(2500), signal);
  }
  let read = readFrame(video);
  while (!read.url && !read.tainted && !video.paused && left() > 0) {
    await waitFor(video, ['timeupdate'], left(400), signal);
    read = readFrame(video);
  }
  const playing = !video.paused && !video.ended;
  if (playing) video.pause();
  await presented(video);
  read = readFrame(video);
  if (playing) video.play().catch(() => undefined);
  if (read.url) return read.url;
  return copyFrame(video, signal, Math.max(3000, left()));
}

/** Reads a still, sharp frame for every visible video that shows its frames. */
export async function prepareVideoFrames(signal: AbortSignal, timeoutMs = 4000): Promise<number> {
  const pending: Promise<void>[] = [];
  for (const video of deepQuery<HTMLVideoElement>('video')) {
    if (pending.length >= MAX_VIDEOS) break;
    if (frames.has(video) || !showsFrames(video)) continue;
    const rect = video.getBoundingClientRect();
    if (rect.width < 24 || rect.height < 24) continue;
    pending.push(settleFrame(video, signal, timeoutMs).then((frame) => {
      if (frame) frames.set(video, frame);
    }));
  }
  await Promise.all(pending);
  return pending.length;
}
