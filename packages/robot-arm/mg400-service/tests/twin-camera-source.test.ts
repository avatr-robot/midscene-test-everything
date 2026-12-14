import { expect, it } from '@rstest/core';
import {
  type TwinCameraSourceIdentity,
  envelopeSideCamera,
  selectOverheadCameraSource,
} from '../src/server/twin-camera-source';

const identity = ({ name, label }: TwinCameraSourceIdentity) => ({
  name,
  label,
});

it('keeps a lone calibrated camera as the overhead prop when it is labelled eye level', () => {
  const previousEyeLevel = {
    id: 'camera',
    name: 'c922 Pro Stream Webcam',
    label: 'front' as const,
  };

  expect(selectOverheadCameraSource([previousEyeLevel], identity)).toBe(
    previousEyeLevel,
  );
});

it('prefers the camera explicitly labelled overhead', () => {
  const eyeLevel = {
    id: 'eye-level',
    name: 'c922 Pro Stream Webcam',
    label: 'front' as const,
  };
  const overhead = {
    id: 'overhead',
    name: 'c922 Pro Stream Webcam',
    label: 'top' as const,
  };

  expect(selectOverheadCameraSource([eyeLevel, overhead], identity)).toBe(
    overhead,
  );
});

it('does not attach a camera prop to an unmodelled device', () => {
  expect(
    selectOverheadCameraSource(
      [{ name: 'USB Camera', label: 'top' as const }],
      identity,
    ),
  ).toBeUndefined();
});

it('finds the side camera by id when probe roles were re-assigned', () => {
  const cameras = [
    { role: 'side', cameraId: 'old-overhead' },
    { role: 'overhead', cameraId: 'active-side' },
  ];

  expect(envelopeSideCamera({ cameras }, 'active-side')).toEqual(cameras[1]);
  expect(envelopeSideCamera({ cameras }, 'missing')).toBeUndefined();
});
