import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

// Minimal pure-Node PNG encoder for generating crisp Web2Figma brand icons (16, 48, 128)
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  const combined = Buffer.concat([typeBuf, data]);
  crcBuf.writeUInt32BE(crc32(combined), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgbaPixels) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter None
    rgbaPixels.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    sig,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

function renderIcon(size) {
  const buf = Buffer.alloc(size * size * 4);
  const r = size * 0.22;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;

      // Rounded square mask
      const dx = Math.max(0, Math.max(r - x, x - (size - 1 - r)));
      const dy = Math.max(0, Math.max(r - y, y - (size - 1 - r)));
      const dist = Math.hypot(dx, dy);
      if (dist > r + 0.5) {
        buf[idx] = 0;
        buf[idx + 1] = 0;
        buf[idx + 2] = 0;
        buf[idx + 3] = 0;
        continue;
      }

      // Plum surface (#48294E)
      let cr = 72;
      let cg = 41;
      let cb = 78;
      const ca = dist > r - 0.5 ? Math.round((r + 0.5 - dist) * 255) : 255;

      // Normalized coordinates 0..1
      const nx = x / size;
      const ny = y / size;

      // Draw crisp white layered frame + W/F geometric mark
      const inOuterFrame =
        nx >= 0.22 &&
        nx <= 0.78 &&
        ny >= 0.22 &&
        ny <= 0.78 &&
        (nx <= 0.30 || nx >= 0.70 || ny <= 0.30 || ny >= 0.70);

      const inInnerNode =
        nx >= 0.40 && nx <= 0.60 && ny >= 0.40 && ny <= 0.60;

      const inCornerDot =
        (nx >= 0.66 && nx <= 0.80 && ny >= 0.66 && ny <= 0.80);

      if ((inOuterFrame || inInnerNode) && !inCornerDot) {
        cr = 255;
        cg = 255;
        cb = 255;
      } else if (inCornerDot) {
        cr = 255;
        cg = 137;
        cb = 111;
      }

      buf[idx] = cr;
      buf[idx + 1] = cg;
      buf[idx + 2] = cb;
      buf[idx + 3] = ca;
    }
  }
  return encodePng(size, size, buf);
}

const outDir = path.resolve(process.cwd(), 'public/icons');
fs.mkdirSync(outDir, { recursive: true });

for (const size of [16, 48, 128]) {
  fs.writeFileSync(path.join(outDir, `icon-${size}.png`), renderIcon(size));
}
console.log('Generated Chrome Extension icons in public/icons');
