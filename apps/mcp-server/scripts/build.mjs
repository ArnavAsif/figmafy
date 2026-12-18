// Bundles the MCP server into one executable ESM file. Workspace packages are
// compiled in; published npm dependencies stay external and are installed by npm.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const repoDir = path.resolve(rootDir, '../..');
const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
const distDir = path.join(rootDir, 'dist');

fs.rmSync(distDir, { recursive: true, force: true });

await build({
  entryPoints: [path.join(rootDir, 'src/index.ts')],
  outfile: path.join(distDir, 'cli.js'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  sourcemap: false,
  legalComments: 'none',
  banner: { js: '#!/usr/bin/env node' },
  alias: {
    '@web2figma/shared-schema': path.join(repoDir, 'packages/shared-schema/src/index.ts'),
    '@web2figma/asset-manager': path.join(repoDir, 'packages/asset-manager/src/index.ts'),
  },
  // Runtime dependencies are declared in package.json and resolved by npm.
  external: Object.keys(pkg.dependencies ?? {}).flatMap(name => [name, `${name}/*`]),
  logLevel: 'warning',
});

const out = path.join(distDir, 'cli.js');
fs.chmodSync(out, 0o755);
const text = fs.readFileSync(out, 'utf8');
if (/@web2figma\//.test(text.replace(/\/\/.*$/gm, ''))) {
  throw new Error('Bundle still references @web2figma workspace packages.');
}
console.log(`Figmafy MCP ${pkg.version} built -> dist/cli.js (${Math.round(text.length / 1024)} KB)`);
