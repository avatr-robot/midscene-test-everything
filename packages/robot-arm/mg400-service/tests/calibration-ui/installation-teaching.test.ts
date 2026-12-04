import { expect, it } from '@rstest/core';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { InstallationTeaching } from '../../src/ui/calibration/components/robot-arm/InstallationTeaching';

it('shows the reference and both camera-side boundary teaching points', () => {
  const api = {
    installationTeaching: async () => null,
    installationTeachingDraft: async () => null,
    state: async () => ({
      state: { enabled: true, dragMode: false, moving: false },
    }),
  } as never;
  const html = renderToStaticMarkup(
    createElement(InstallationTeaching, {
      api,
      binding: {
        robotProfileId: 'robot',
        toolProfileId: 'tool',
        screenProfileId: 'screen',
        cameraId: 'camera',
      },
      disabled: false,
      externalPreview: true,
    }),
  );

  expect(html).toContain('示教安装');
  expect(html).toContain('参考位');
  expect(html).toContain('相机侧边界 A 点');
  expect(html).toContain('相机侧边界 B 点');
  expect(html).toContain('记录当前位置');
});
