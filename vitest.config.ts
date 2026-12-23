import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    testTimeout: 20_000,
    // Integration suites share one test database (each resets the schema), so files run one at a time.
    fileParallelism: false,
  },
});
