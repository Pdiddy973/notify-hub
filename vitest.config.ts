import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@notify-hub/shared': fileURLToPath(new URL('./shared/src/index.ts', import.meta.url)),
    },
  },
  test: {
    // Tests that start a whole hub can be slow on a busy machine.
    testTimeout: 15_000,
    include: ['{shared,server,web}/test/**/*.test.ts'],
  },
});
