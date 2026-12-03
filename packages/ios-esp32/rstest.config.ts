import { defineConfig } from '@rstest/core';

export default defineConfig({
  name: '@midscene/ios-esp32',
  include: ['tests/**/*.test.ts'],
  testEnvironment: 'node',
});
