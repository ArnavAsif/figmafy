import { textOutlines } from './apps/chrome-extension/scripts/textOutlines.mjs';
import { defineConfig } from 'vitest/config';
import path from 'node:path';

export default defineConfig({
  plugins: [textOutlines()],
  resolve: {
    alias: {
      '@web2figma/shared-schema': path.resolve(__dirname, 'packages/shared-schema/src/index.ts'),
      '@web2figma/asset-manager': path.resolve(__dirname, 'packages/asset-manager/src/index.ts'),
      '@web2figma/converter': path.resolve(__dirname, 'packages/converter/src/index.ts'),
    },
  },
  test: {
    globals: true,
    environment: 'node',
    include: ['packages/**/*.test.ts', 'apps/**/*.test.ts', 'tests/**/*.test.ts'],
  },
});
