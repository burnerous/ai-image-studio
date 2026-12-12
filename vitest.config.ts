import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['packages/server/test/**/*.test.ts', 'packages/ui/test/**/*.test.ts'],
  },
});
