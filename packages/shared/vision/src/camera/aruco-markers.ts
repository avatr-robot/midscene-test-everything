import aruco from 'js-aruco2';
import sharp, { type Region, type Sharp } from 'sharp';

const dictionaryName = 'ARUCO_MIP_36h12';
const dictionary = new aruco.AR.Dictionary(dictionaryName);

export const markerSvg = (id: number) => dictionary.generateSVG(id);

function openMarkerImage(jpeg: Buffer) {
  return sharp(jpeg, { limitInputPixels: 16_777_216 }).toColourspace('srgb');
}

async function detectArucoMarkers(image: Sharp) {
  const { data, info } = await image
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const detector = new aruco.AR.Detector({
    dictionaryName,
    maxHammingDistance: 5,
  });
  const { width, height } = info;
  return { markers: detector.detect({ data, width, height }), width, height };
}

export async function decodeArucoMarkers(
  jpeg: Buffer,
  enhanced = false,
  crop?: Region,
) {
  const image = openMarkerImage(jpeg);
  if (crop) image.extract(crop);
  if (enhanced) image.normalise().sharpen();
  const { markers } = await detectArucoMarkers(image);
  if (!crop) return markers;
  return markers.map((marker) => ({
    ...marker,
    corners: marker.corners.map(({ x, y }) => ({
      x: x + crop.left,
      y: y + crop.top,
    })),
  }));
}

export async function decodeArucoMarkersAtScale(jpeg: Buffer, scale: number) {
  const image = openMarkerImage(jpeg);
  const { width: sourceWidth, height: sourceHeight } = await image.metadata();
  if (!sourceWidth || !sourceHeight || sourceWidth < 2 || sourceHeight < 2)
    return [];
  const { markers, width, height } = await detectArucoMarkers(
    image.resize(
      Math.max(1, Math.floor(sourceWidth * scale)),
      Math.max(1, Math.floor(sourceHeight * scale)),
      { fit: 'fill' },
    ),
  );
  const scaleX = sourceWidth / width;
  const scaleY = sourceHeight / height;
  return markers.map((marker) => ({
    ...marker,
    // Resize samples pixel centres. Use actual output dimensions for odd inputs.
    corners: marker.corners.map(({ x, y }) => ({
      x: (x + 0.5) * scaleX - 0.5,
      y: (y + 0.5) * scaleY - 0.5,
    })),
  }));
}
