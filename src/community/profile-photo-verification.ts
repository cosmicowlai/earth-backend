import {
  BadRequestException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Worker } from 'node:worker_threads';
import type { Comparison } from './profile-photo-worker';

const failureMessages = {
  mismatch:
    'Your selfie did not match your profile photo. Try again in good lighting.',
  'profile-face': 'Use a profile photo that clearly shows just your face.',
  'selfie-face':
    'Make sure only your face is visible, then retake your selfie.',
};

let active = false;

export async function verifyProfilePhoto(profile: Uint8Array, selfie: Buffer) {
  if (active)
    throw new ServiceUnavailableException(
      'Photo verification is busy. Try again shortly.',
    );

  let worker: Worker | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  active = true;
  let result: Comparison | null;
  try {
    worker = new Worker(require.resolve('./profile-photo-worker'), {
      workerData: { profile, selfie: Uint8Array.from(selfie) },
    });
    const runningWorker = worker;
    result = await new Promise<Comparison | null>((resolve) => {
      runningWorker.once('message', resolve);
      runningWorker.once('error', () => resolve(null));
      runningWorker.once('exit', () => resolve(null));
      timeout = setTimeout(() => resolve(null), 15_000);
    });
  } catch {
    result = null;
  } finally {
    clearTimeout(timeout);
    try {
      await worker?.terminate();
    } finally {
      active = false;
    }
  }
  if (result === null)
    throw new ServiceUnavailableException(
      'Photo verification is temporarily unavailable. Try again shortly.',
    );
  if (result === 'invalid-image')
    throw new BadRequestException(
      'The selfie could not be read. Retake your photo.',
    );
  if (result !== 'match')
    throw new UnprocessableEntityException(failureMessages[result]);
}
