/* global Buffer, console, document, Image, process, setTimeout, URL, WebSocket */
// Captures the pages in ./pages with the built extension and compares every cell
// of the captured design with the browser: a layout that once came out right in
// Figma must stay right. Run `npm run build:extension`, then `npm run test:visual [page]`.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CAPTURE_OPTIONS } from '../../packages/shared-schema/dist/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const pages = path.join(here, 'pages');
const LIMIT = 0.25; // differing pixels per painted pixel of a cell (letters shift a little)
const VIEW = { width: 1330, height: 1600 };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Branded Chrome no longer loads unpacked extensions from the command line. */
function chromium() {
  if (process.env.CHROMIUM_PATH) return process.env.CHROMIUM_PATH;
  const root = [path.join(os.homedir(), 'AppData/Local/ms-playwright'), path.join(os.homedir(), 'Library/Caches/ms-playwright'),
    path.join(os.homedir(), '.cache/ms-playwright')].find(dir => fs.existsSync(dir));
  for (const build of root ? fs.readdirSync(root).filter(d => /^chromium-\d+$/.test(d)).sort().reverse() : []) {
    for (const file of ['chrome-win64/chrome.exe', 'chrome-win/chrome.exe', 'chrome-linux64/chrome', 'chrome-linux/chrome',
      'chrome-mac/Chromium.app/Contents/MacOS/Chromium']) {
      if (fs.existsSync(path.join(root, build, file))) return path.join(root, build, file);
    }
  }
  throw new Error('No Chromium found. Run `npx playwright install chromium` or set CHROMIUM_PATH.');
}

async function launch(extension, profile) {
  const child = spawn(chromium(), ['--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
    `--load-extension=${extension}`, `--disable-extensions-except=${extension}`, `--window-size=${VIEW.width + 16},${VIEW.height}`, 'about:blank'], { stdio: 'ignore' });
  const portFile = path.join(profile, 'DevToolsActivePort');
  for (let i = 0; i < 100 && !fs.existsSync(portFile); i++) await sleep(200);
  const [port, endpoint] = fs.readFileSync(portFile, 'utf8').split('\n');
  const socket = new WebSocket(`ws://127.0.0.1:${port}${endpoint}`);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  const waiting = new Map();
  let id = 0;
  socket.onmessage = ({ data }) => {
    const { id: reply, error, result } = JSON.parse(data);
    if (!reply) return;
    const { resolve, reject } = waiting.get(reply);
    waiting.delete(reply);
    if (error) reject(new Error(error.message)); else resolve(result);
  };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    waiting.set(++id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params, sessionId }));
  });
  const attach = async targetId => {
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const call = (method, params) => send(method, params, sessionId);
    return {
      call,
      async run(expression) {
        const { result, exceptionDetails } = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
        if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
        return result.value;
      },
      async shot(height) {
        const clip = { x: 0, y: 0, width: VIEW.width, height, scale: 1 };
        return (await call('Page.captureScreenshot', { format: 'png', clip, captureBeyondViewport: true })).data;
      },
    };
  };
  const open = async (url, options) => {
    const { targetId } = await send('Target.createTarget', { url, ...options });
    return Object.assign(await attach(targetId), { targetId });
  };
  return { send, attach, open, async close() {
    const gone = new Promise(resolve => child.once('exit', resolve));
    await send('Browser.close').catch(() => {});
    await Promise.race([gone, sleep(5000)]);
  } };
}

const colour = c => `rgba(${[c.r, c.g, c.b].map(v => Math.round(v * 255))},${c.a ?? 1})`;
const escape = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const FLEX = { MIN: 'flex-start', CENTER: 'center', MAX: 'flex-end', SPACE_BETWEEN: 'space-between', BASELINE: 'baseline' };

/** The captured design as HTML, placed the way Figma places layers. */
function draw(doc, fontFaces) {
  const type = t => `font:${t.fontStyle === 'ITALIC' ? 'italic ' : ''}${t.fontWeight} ${t.fontSize}px/${t.lineHeightPx ? `${t.lineHeightPx}px` : 'normal'} '${t.fontFamily}',Arial;` +
    `letter-spacing:${t.letterSpacingPx || 0}px;text-transform:${{ UPPER: 'uppercase', LOWER: 'lowercase', TITLE: 'capitalize' }[t.textTransform] ?? 'none'};` +
    `text-decoration:${{ UNDERLINE: 'underline', STRIKETHROUGH: 'line-through' }[t.textDecoration] ?? 'none'};`;
  const layer = (n, parent) => {
    if (n.visible === false) return '';
    const flows = parent?.layoutMode && parent.layoutMode !== 'NONE' && n.layoutPositioning !== 'ABSOLUTE';
    let css = `box-sizing:border-box;width:${n.width}px;height:${n.height}px;opacity:${n.opacity ?? 1};` +
      (flows ? 'position:relative;flex:none;' : `position:absolute;left:${n.x}px;top:${n.y}px;`);
    const r = n.cornerRadius;
    if (r) css += `border-radius:${r.topLeft}px ${r.topRight}px ${r.bottomRight}px ${r.bottomLeft}px;`;
    if (n.clipping) css += 'overflow:hidden;';
    if (n.rotation) css += `rotate:${n.rotation}deg;`;
    if (n.mirrored) css += 'scale:1 -1;';
    let inner = '';
    const solid = n.fills?.find(f => f.type === 'SOLID' && f.visible !== false);
    if (n.type === 'TEXT') {
      const t = n.typography;
      css += `${type(t)}color:${colour(solid?.color ?? t.color)};white-space:${t.isSingleLine ? 'pre' : 'pre-wrap'};text-align:${t.textAlignHorizontal.toLowerCase()};` +
        `display:flex;flex-direction:column;justify-content:${{ CENTER: 'center', BOTTOM: 'flex-end' }[t.textAlignVertical] ?? 'flex-start'};`;
      let at = 0, html = '';
      for (const run of n.textRuns ?? []) {
        html += escape(n.text.slice(at, run.start)) + `<span style="${type(run.typography)}color:${colour(run.fills?.[0]?.color ?? run.typography.color)}">${escape(n.text.slice(run.start, run.end))}</span>`;
        at = run.end;
      }
      if (n.strokes?.[0]) css += `-webkit-text-stroke:${n.strokes[0].weight}px ${colour(n.strokes[0].color)};`;
      inner = `<div>${html}${escape(n.text.slice(at))}</div>`;
    } else {
      const paint = f => f.type === 'SOLID' ? `linear-gradient(${colour(f.color)},${colour(f.color)})`
        : f.type === 'IMAGE' ? `url(${doc.assets[f.imageAssetId]?.dataUri}) center/${{ FIT: 'contain', CROP: '100% 100%' }[f.scaleMode] ?? 'cover'} no-repeat`
          : `linear-gradient(${(f.stops ?? f.gradientStops).map(s => colour(s.color))})`;
      const fills = (n.fills ?? []).filter(f => f.visible !== false).reverse().map(paint);
      if (fills.length) css += `background:${fills};`;
      for (const s of n.strokes ?? []) {
        const widths = [s.topWeight, s.rightWeight, s.bottomWeight, s.leftWeight].map(w => `${w ?? s.weight}px`);
        // Unlike a CSS border, a stroke does not move the layers inside.
        inner += `<div style="position:absolute;inset:0;border-radius:inherit;box-sizing:border-box;border:solid ${colour(s.color)};border-width:${widths.join(' ')}"></div>`;
      }
      const svg = n.svgMarkup || doc.assets[n.svgAssetId]?.svgMarkup;
      if (svg) inner += svg.replace(/<svg/, `<svg class=drawn style="overflow:${n.clipping ? 'hidden' : 'visible'}"`);
    }
    if (n.layoutMode && n.layoutMode !== 'NONE') {
      const p = n.padding;
      css += `display:flex;flex-direction:${n.layoutMode === 'VERTICAL' ? 'column' : 'row'};justify-content:${FLEX[n.primaryAxisAlignItems ?? 'MIN']};` +
        `align-items:${FLEX[n.counterAxisAlignItems ?? 'MIN']};padding:${p.top}px ${p.right}px ${p.bottom}px ${p.left}px;gap:${n.itemSpacing}px;`;
    }
    return `<div style="${css.replace(/"/g, "'")}">${inner}${(n.children ?? []).map(child => layer(child, n)).join('')}</div>`;
  };
  return `<!doctype html><meta charset=utf-8><style>${fontFaces}body{margin:0}.drawn{display:block;width:100%;height:100%}</style>${layer(doc.root)}`;
}

/** Runs in the browser: per cell, how much differs compared with how much is drawn there. */
async function compare(a, b, cells) {
  const pixels = async data => {
    const image = new Image();
    image.src = `data:image/png;base64,${data}`;
    await image.decode();
    const canvas = Object.assign(document.createElement('canvas'), { width: image.width, height: image.height });
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.filter = 'blur(1.5px)';
    ctx.drawImage(image, 0, 0);
    return ctx;
  };
  const [one, two] = [await pixels(a), await pixels(b)];
  return cells.map(({ name, x, y, width, height }) => {
    const p = one.getImageData(x, y, width, height).data, q = two.getImageData(x, y, width, height).data;
    const differ = (a, i, b, j) => Math.abs(a[i] - b[j]) + Math.abs(a[i + 1] - b[j + 1]) + Math.abs(a[i + 2] - b[j + 2]) > 90;
    let off = 0, ink = 0;
    // The first row is the cell's title. The last pixel shows its background.
    for (let i = width * Math.min(20, height >> 2) * 4; i < p.length; i += 4) {
      if (differ(p, i, q, i)) off++;
      if (differ(p, i, p, p.length - 4)) ink++;
    }
    return { name, share: off / Math.max(ink, 40) };
  });
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'figmafy-visual-'));
const extension = path.join(work, 'extension');
fs.cpSync(process.env.DIST ?? path.join(here, '../../apps/chrome-extension/dist'), extension, { recursive: true });
const manifestFile = path.join(extension, 'manifest.json');
const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
// Nobody is there to click the toolbar button that grants access to the page.
manifest.host_permissions = ['<all_urls>'];
delete manifest.optional_host_permissions;
fs.writeFileSync(manifestFile, JSON.stringify(manifest));

let drawn = '';
const server = http.createServer((request, response) => {
  const name = path.basename(new URL(request.url, 'http://x').pathname);
  const file = path.join(pages, name);
  response.setHeader('content-type', 'text/html; charset=utf-8');
  if (name === 'drawn') response.end(drawn);
  else if (name.endsWith('.html') && fs.existsSync(file)) response.end(fs.readFileSync(file));
  else response.writeHead(404).end();
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}/`;
let browser, failed = 0;
try {
  browser = await launch(extension, path.join(work, 'profile'));
  let id;
  for (let i = 0; i < 60 && !id; i++) {
    // Chromium's own extensions have workers too.
    for (const { type, url, targetId } of (await browser.send('Target.getTargets')).targetInfos) {
      if (type !== 'service_worker' || !url.endsWith('/background.js')) continue;
      const worker = await browser.attach(targetId);
      if (await worker.run('chrome.runtime.getManifest().name').catch(() => '') === manifest.name) id = new URL(url).host;
    }
    if (!id) await sleep(250);
  }
  if (!id) throw new Error('The extension did not start.');
  for (const file of fs.readdirSync(pages).filter(f => f.endsWith('.html') && (!process.argv[2] || f.startsWith(process.argv[2])))) {
    const page = await browser.open(base + file);
    await page.call('Page.enable');
    await sleep(1200);
    const cells = await page.run(`Array.from(document.querySelectorAll('.c, header'), (el, i) => { const r = el.getBoundingClientRect();
      return { name: el.querySelector('p')?.textContent ?? el.firstElementChild.className, x: Math.round(r.x), y: Math.round(r.y), width: Math.round(Math.min(r.width, ${VIEW.width})), height: Math.round(r.height) }; })`);
    const height = Math.max(...cells.map(c => c.y + c.height)) + 10;
    const before = await page.shot(height);
    const popup = await browser.open(`chrome-extension://${id}/popup.html`, { newWindow: true, background: true });
    await sleep(1200);
    await browser.send('Target.activateTarget', { targetId: page.targetId });
    const answer = JSON.parse(await popup.run(`(async () => {
      const tab = (await chrome.tabs.query({})).find(t => t.url === ${JSON.stringify(base + file)});
      return JSON.stringify(await chrome.runtime.sendMessage({ type: 'REQUEST_CAPTURE', tabId: tab.id,
        workArea: { left: 0, top: 0, width: 1920, height: 1080, frameWidth: 16 }, options: ${JSON.stringify({ ...DEFAULT_CAPTURE_OPTIONS, mode: 'full-page', recordMotion: false })} }));
    })()`));
    if (!answer.ok) throw new Error(`${file}: ${answer.error}`);
    drawn = draw(answer.document, (fs.readFileSync(path.join(pages, file), 'utf8').match(/@font-face\s*{[^}]*}/g) ?? []).join(''));
    const result = await browser.open(`${base}drawn`);
    await result.call('Page.enable');
    await sleep(500);
    const after = await result.shot(height);
    const shares = await result.run(`(${compare})(${JSON.stringify(before)}, ${JSON.stringify(after)}, ${JSON.stringify(cells)})`);
    const wrong = shares.filter(c => c.share > LIMIT);
    failed += wrong.length;
    console.log(`${wrong.length ? 'FAIL' : 'ok  '} ${file}: ${shares.length - wrong.length}/${shares.length} cells match`);
    for (const { name, share } of wrong) console.log(`       ${name}: ${(share * 100).toFixed(1)}% differs`);
    if (process.env.KEEP) console.log(shares.sort((a, b) => b.share - a.share).slice(0, 12).map(c => `${c.name} ${(c.share * 100).toFixed(0)}%`).join(', '));
    if (wrong.length || process.env.KEEP) {
      const out = path.join(os.tmpdir(), 'figmafy-visual-report');
      fs.mkdirSync(out, { recursive: true });
      for (const [kind, data] of [['browser', before], ['figma', after]]) fs.writeFileSync(path.join(out, `${file}-${kind}.png`), Buffer.from(data, 'base64'));
      fs.writeFileSync(path.join(out, `${file}.json`), JSON.stringify(answer.document));
      console.log(`       pictures: ${out}`);
    }
    for (const { targetId } of [page, popup, result]) await browser.send('Target.closeTarget', { targetId });
  }
} finally {
  await browser?.close();
  server.close();
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
process.exitCode = failed ? 1 : 0;
