import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { expect, it } from '@rstest/core';

const require = createRequire(import.meta.url);
const less = require('less') as {
  render(source: string): Promise<{ css: string }>;
};

it('keeps the running calibration bar in document flow instead of overlaying the preview', async () => {
  const source = await readFile(
    new URL('../../src/ui/components/ScreenCalibration.less', import.meta.url),
    'utf8',
  );
  const { css } = await less.render(source);
  const rules = [
    ...css.matchAll(/([^{}]*\.guided-running-task[^{}]*)\{([^{}]*)\}/g),
  ];
  const layoutRule = rules.find(([, , body]) => body.includes('position:'));
  expect(layoutRule?.[2]).toBeDefined();
  expect(layoutRule![2]).toContain('position: static');
  expect(layoutRule![2]).not.toContain('position: sticky');
});
