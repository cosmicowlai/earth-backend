import { dirname, resolve } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import * as face from '@vladmandic/face-api/dist/face-api.node-wasm.js';
import { ready, setBackend } from '@tensorflow/tfjs';
import sharp from 'sharp';

export type Comparison =
  'match' | 'mismatch' | 'profile-face' | 'selfie-face' | 'invalid-image';

// A stricter distance than FaceMatcher's default of 0.6.
const matchDistance = 0.5;

async function descriptor(image: Uint8Array) {
  const pixels = await sharp(image, { limitInputPixels: 16_000_000 })
    .autoOrient()
    .resize(640, 640, { fit: 'inside', withoutEnlargement: true })
    .toColourspace('srgb')
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
    .catch(() => null);
  if (!pixels) return undefined;

  const input = face.tf.tensor3d(
    pixels.data,
    [pixels.info.height, pixels.info.width, 3],
    'int32',
  );
  try {
    const faces = await face
      .detectAllFaces(
        input,
        new face.SsdMobilenetv1Options({
          minConfidence: 0.5,
          maxResults: 2,
        }),
      )
      .withFaceLandmarks()
      .withFaceDescriptors();
    return faces.length === 1 ? faces[0]!.descriptor : null;
  } finally {
    input.dispose();
  }
}

async function compare(
  profile: Uint8Array,
  selfie: Uint8Array,
): Promise<Comparison> {
  await setBackend('wasm');
  await ready();
  const models = resolve(
    dirname(require.resolve('@vladmandic/face-api')),
    '../model',
  );
  await Promise.all([
    face.nets.ssdMobilenetv1.loadFromDisk(models),
    face.nets.faceLandmark68Net.loadFromDisk(models),
    face.nets.faceRecognitionNet.loadFromDisk(models),
  ]);
  const reference = await descriptor(profile);
  if (!reference) return 'profile-face';
  const captured = await descriptor(selfie);
  if (captured === undefined) return 'invalid-image';
  if (captured === null) return 'selfie-face';
  return face.euclideanDistance(reference, captured) <= matchDistance
    ? 'match'
    : 'mismatch';
}

if (parentPort) {
  const port = parentPort;
  const { profile, selfie } = workerData as {
    profile: Uint8Array;
    selfie: Uint8Array;
  };
  void compare(profile, selfie)
    .then((result) => port.postMessage(result))
    .catch(() => port.postMessage(null));
}
