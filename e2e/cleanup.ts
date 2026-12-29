import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, basename } from 'node:path';

export default function cleanup() {
  const directory = process.env.EARTH_E2E_DB_DIR;
  if (
    directory &&
    dirname(directory) === tmpdir() &&
    /^earth-e2e-[a-zA-Z0-9]{6}$/.test(basename(directory))
  )
    rmSync(directory, { recursive: true, force: true });
}
