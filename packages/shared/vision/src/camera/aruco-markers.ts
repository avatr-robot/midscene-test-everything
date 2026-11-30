import aruco from 'js-aruco2';
import sharp, { type Region } from 'sharp';

const dictionaryName = 'ARUCO_MIP_36h12';
const dictionary = new aruco.AR.Dictionary(dictionaryName);

export const markerSvg = (id: number) => dictionary.generateSVG(id);

export async function decodeArucoMarkers(
  jpeg: Buffer,
  enhanced = false,
  crop?: Region,
) {
  const image = sharp(jpeg, { limitInputPixels: 16_777_216 }).toColourspace(
    'srgb',
  );
  if (crop) image.extract(crop);
  if (enhanced) image.normalise().sharpen();
  const { data, info } = await image
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const detector = new aruco.AR.Detector({
    dictionaryName,
    maxHammingDistance: 5,
  });
  const markers = detector.detect({
    data,
    width: info.width,
    height: info.height,
  });
  if (!crop) return markers;
  return markers.map((marker) => ({
    ...marker,
    corners: marker.corners.map(({ x, y }) => ({
      x: x + crop.left,
      y: y + crop.top,
    })),
  }));
}
