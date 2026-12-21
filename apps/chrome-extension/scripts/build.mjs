import { textOutlines } from './textOutlines.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import react from '@vitejs/plugin-react';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');

// Ensure PNG icons exist
execFileSync(process.execPath, [path.join(__dirname, 'generate-icons.mjs')], {
  cwd: rootDir,
  stdio: 'inherit',
});

fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(distDir, { recursive: true });

const sharedResolve = {
  alias: {
    '@web2figma/shared-schema': path.resolve(rootDir, '../../packages/shared-schema/src/index.ts'),
    '@web2figma/asset-manager': path.resolve(rootDir, '../../packages/asset-manager/src/index.ts'),
    '@web2figma/converter': path.resolve(rootDir, '../../packages/converter/src/index.ts'),
  },
};

// 1. Build Popup UI (React)
await build({
  configFile: false,
  root: rootDir,
  base: './',
  plugins: [react(), textOutlines()],
  resolve: sharedResolve,
  build: {
    outDir: distDir,
    emptyOutDir: false,
    rollupOptions: {
      input: {
        popup: path.join(rootDir, 'popup.html'),
        offscreen: path.join(rootDir, 'offscreen.html'),
      },
      output: {
        entryFileNames: 'assets/[name].js',
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]',
      },
    },
  },
});

// 2. Build Background Service Worker (ESM single bundle)
await build({
  configFile: false,
  root: rootDir,
  resolve: sharedResolve,
  build: {
    outDir: distDir,
    emptyOutDir: false,
    lib: {
      entry: path.join(rootDir, 'src/background/index.ts'),
      formats: ['es'],
      fileName: () => 'background.js',
    },
    rollupOptions: {
      output: {
        inlineDynamicImports: true,
      },
    },
  },
});

// 3. Build Content Script (self-contained IIFE so chrome.scripting.executeScript works anywhere)
await build({
  configFile: false,
  root: rootDir,
  resolve: sharedResolve,
  build: {
    outDir: distDir,
    emptyOutDir: false,
    lib: {
      entry: path.join(rootDir, 'src/content/index.ts'),
      name: 'Web2FigmaContent',
      formats: ['iife'],
      fileName: () => 'content.js',
    },
    rollupOptions: {
      output: {
        inlineDynamicImports: true,
      },
    },
  },
});

// 4. Write manifest.json (synced with package.json version) and copy icons
const pkgJson = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
const manifestJson = JSON.parse(
  fs.readFileSync(path.join(rootDir, 'public/manifest.json'), 'utf8'),
);
manifestJson.version = pkgJson.version;
fs.writeFileSync(
  path.join(distDir, 'manifest.json'),
  `${JSON.stringify(manifestJson, null, 2)}\n`,
);
fs.cpSync(path.join(rootDir, 'public/icons'), path.join(distDir, 'icons'), {
  recursive: true,
});

console.log('Figmafy Chrome Extension built successfully -> dist/');
