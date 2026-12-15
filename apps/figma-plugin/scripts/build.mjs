import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import { viteSingleFile } from 'vite-plugin-singlefile';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');

fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(distDir, { recursive: true });

const sharedResolve = {
  alias: {
    '@web2figma/shared-schema': path.resolve(rootDir, '../../packages/shared-schema/src/index.ts'),
    '@web2figma/asset-manager': path.resolve(rootDir, '../../packages/asset-manager/src/index.ts'),
  },
};

// 1. Build Figma Plugin Sandbox Code (ES2017 IIFE for QuickJS compatibility)
await build({
  configFile: false,
  root: rootDir,
  resolve: sharedResolve,
  build: {
    outDir: distDir,
    emptyOutDir: false,
    target: 'es2017',
    lib: {
      entry: path.join(rootDir, 'src/code.ts'),
      name: 'Web2FigmaPluginCode',
      formats: ['iife'],
      fileName: () => 'code.js',
    },
    rollupOptions: {
      output: {
        inlineDynamicImports: true,
      },
    },
  },
});

// 2. Build Figma Plugin UI as a single self-contained HTML file
await build({
  configFile: false,
  root: rootDir,
  plugins: [react(), viteSingleFile()],
  resolve: sharedResolve,
  build: {
    outDir: distDir,
    emptyOutDir: false,
    rollupOptions: {
      input: path.join(rootDir, 'ui.html'),
    },
  },
});

console.log('Figmafy Figma Plugin built successfully -> dist/code.js & dist/ui.html');
