import { applyPalette, GIFEncoder, quantize } from 'gifenc';
import { uint8ArrayToBase64 } from '@web2figma/asset-manager';
import type { VisualRequest, VisualSlice } from '../utils/messages.js';

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Ignore small color fluctuations from the video conversion. Include the full
// path of moving pixels, so still portions of the design remain editable.
export function motionBounds(frames: Uint8ClampedArray[], width: number, height: number) {
  const first = frames[0]!;
  let left = width, right = -1, top = height, bottom = -1;
  for (const frame of frames.slice(1)) {
    for (let i = 0; i < first.length; i += 4) {
      if (Math.abs(first[i]! - frame[i]!) < 12 &&
          Math.abs(first[i + 1]! - frame[i + 1]!) < 12 &&
          Math.abs(first[i + 2]! - frame[i + 2]!) < 12) continue;
      const x = (i / 4) % width;
      const y = Math.floor(i / 4 / width);
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
  }
  if (right < left) return null;
  const x = Math.max(0, left - 3);
  const y = Math.max(0, top - 3);
  return { x, y, width: Math.min(width, right + 4) - x, height: Math.min(height, bottom + 4) - y };
}

export async function encodeMotion(frames: Uint8ClampedArray[], width: number, height: number,
  times: number[], signal: AbortSignal) {
  const area = motionBounds(frames, width, height);
  if (!area) return null;
  const gif = GIFEncoder();
  const pixels = new Uint8ClampedArray(area.width * area.height * 4);
  for (const [index, frame] of frames.entries()) {
    signal.throwIfAborted();
    for (let row = 0; row < area.height; row++) {
      const start = ((area.y + row) * width + area.x) * 4;
      pixels.set(frame.subarray(start, start + area.width * 4), row * area.width * 4);
    }
    const palette = quantize(pixels, 256);
    const delay = index + 1 < times.length ? times[index + 1]! - times[index]! : 100;
    gif.writeFrame(applyPalette(pixels, palette), area.width, area.height,
      { palette, delay: Math.max(30, delay), repeat: 0 });
    if (index % 3 === 0) await wait(0);
  }
  gif.finish();
  const bytes = gif.bytes();
  if (bytes.length > 14 * 1024 * 1024) throw new Error('Recording exceeds the ZIP asset limit.');
  return { ...area, dataUri: 'data:image/gif;base64,' + uint8ArrayToBase64(bytes) };
}

async function readVisual(video: HTMLVideoElement, request: VisualRequest,
  signal: AbortSignal): Promise<VisualSlice | null> {
  const { width, height, cropTop = 0, cropHeight = height } = request;
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const sx = video.videoWidth / (request.viewportWidth ?? width);
  const sy = video.videoHeight / (request.viewportHeight ?? height);
  if (!ctx || !video.videoWidth || !video.videoHeight) throw new Error('No tab video available.');
  if (request.kind === 'tile') {
    const scale = Math.min(1, 4096 / Math.max(width, cropHeight));
    canvas.width = Math.round(width * scale);
    canvas.height = Math.max(1, Math.round(cropHeight * scale));
    ctx.drawImage(video, 0, sy * cropTop,
      width * sx, sy * cropHeight,
      0, 0, canvas.width, canvas.height);
    return { x: 0, y: 0, width, height: cropHeight, dataUri: canvas.toDataURL('image/jpeg', 0.96) };
  }

  // Bound raw RGBA storage to ~80 MiB for 40 frames.
  const scale = Math.min(1, Math.sqrt(520000 / (width * height)));
  const w = canvas.width = Math.max(1, Math.round(width * scale));
  const h = canvas.height = Math.max(1, Math.round(height * scale));
  const frames: Uint8ClampedArray[] = [];
  const times: number[] = [];
  const start = performance.now();
  for (let i = 0; i < 40; i++) {
    await wait(Math.max(0, start + i * 100 - performance.now()));
    signal.throwIfAborted();
    if (video.paused || video.ended) throw new Error('Tab recording stopped.');
    times.push(performance.now());
    ctx.drawImage(video, 0, 0, width * sx, height * sy, 0, 0, w, h);
    frames.push(ctx.getImageData(0, 0, w, h).data);
  }
  const gif = await encodeMotion(frames, w, h, times, signal);
  if (!gif) return null;
  return { dataUri: gif.dataUri, x: gif.x * width / w, y: gif.y * height / h,
    width: gif.width * width / w, height: gif.height * height / h };
}

export async function startVisualCapture(tabId: number, signal: AbortSignal) {
  const stream = await new Promise<MediaStream>((resolve, reject) => {
    chrome.tabCapture.capture({
      audio: false, video: true,
      videoConstraints: { mandatory: { maxWidth: 4096, maxHeight: 4096, maxFrameRate: 30 } },
    }, (result) => {
      if (result) resolve(result);
      else reject(new Error(chrome.runtime.lastError?.message ?? 'Tab recording unavailable.'));
    });
  });
  const video = document.createElement('video');
  video.muted = true;
  video.srcObject = stream;
  function stop() {
    chrome.runtime.onMessage.removeListener(listener);
    stream.getTracks().forEach((track) => track.stop());
    video.srcObject = null;
    signal.removeEventListener('abort', stop);
  }
  function listener(msg: VisualRequest, sender: chrome.runtime.MessageSender, reply: (res: unknown) => void) {
    if (msg.type !== 'CAPTURE_VISUAL' || sender.tab?.id !== tabId || sender.frameId !== 0) return false;
    if (msg.kind === 'stop') {
      stop();
      reply({ ok: true });
      return false;
    }
    readVisual(video, msg, signal).then((slice) => reply({ slice }),
      (error) => reply({ error: String(error) }));
    return true;
  }
  signal.addEventListener('abort', stop, { once: true });
  try {
    signal.throwIfAborted();
    await Promise.race([video.play(), wait(5000).then(() => { throw new Error('Tab video timed out.'); })]);
    signal.throwIfAborted();
    chrome.runtime.onMessage.addListener(listener);
  } catch (err) {
    stop();
    throw err;
  }
}
