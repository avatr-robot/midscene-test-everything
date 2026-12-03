import { defineConfig } from '@rstest/core';

export default defineConfig({
  name: '@midscene/screen-relay',
  include: ['tests/**/*.test.ts'],
  testEnvironment: 'node',
  testTimeout: 20000,
  output: { externals: ['@midscene/connect', 'screen-relay'] },
});
