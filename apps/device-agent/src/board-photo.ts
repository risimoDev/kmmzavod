import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AdbClient } from './adb-client';

export const MAX_BOARD_PHOTO_BYTES = 8 * 1024 * 1024;
const PHOTO_DIRECTORY = '/sdcard/Pictures/KMMZAVOD';
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export function boardPhotoExtension(photo: Buffer): 'jpg' | 'png' | 'webp' | undefined {
  if (photo.length < 12) return undefined;
  if (photo[0] === 255 && photo[1] === 216 && photo[2] === 255) return 'jpg';
  if (photo.subarray(0, 8).equals(PNG_SIGNATURE)) return 'png';
  if (photo.toString('latin1', 0, 4) === 'RIFF' && photo.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return undefined;
}

export async function saveBoardPhoto(
  adb: Pick<AdbClient, 'shell' | 'pushFile' | 'scanMediaFile'>,
  deviceId: string,
  photo: Buffer,
  extension: NonNullable<ReturnType<typeof boardPhotoExtension>>,
): Promise<{ path: string; scanRequested: boolean }> {
  // Retrying the same bytes after a lost response must not add another gallery item.
  const filename = `photo-${createHash('sha256').update(photo).digest('hex')}.${extension}`;
  const path = `${PHOTO_DIRECTORY}/${filename}`;
  const staged = `${PHOTO_DIRECTORY}/.${filename}.upload`;
  const directory = await mkdtemp(join(tmpdir(), 'kmm-board-photo-'));
  try {
    const localPath = join(directory, filename);
    await writeFile(localPath, photo);
    await adb.shell(deviceId, `mkdir -p ${PHOTO_DIRECTORY}`, 10_000);
    try {
      await adb.pushFile(deviceId, localPath, staged, 60_000);
      await adb.shell(deviceId, `mv ${staged} ${path}`, 10_000);
    } catch (error) {
      await adb.shell(deviceId, `rm -f ${staged}`, 5_000).catch(() => undefined);
      throw error;
    }

    const scanRequested = await adb.scanMediaFile(deviceId, path).then(() => true, () => false);
    return { path, scanRequested };
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}
