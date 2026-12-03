import assert from 'node:assert/strict';
import { readFile, access } from 'node:fs/promises';
import { test } from 'node:test';
import { boardPhotoExtension, saveBoardPhoto } from '../src/board-photo';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2lYsAAAAASUVORK5CYII=', 'base64');

test('identifies photo data by content', () => {
  assert.equal(boardPhotoExtension(png), 'png');
  assert.equal(boardPhotoExtension(Buffer.from('ffd8ffe00000000000000000', 'hex')), 'jpg');
  assert.equal(boardPhotoExtension(Buffer.from('524946460000000057454250', 'hex')), 'webp');
  assert.equal(boardPhotoExtension(Buffer.from('<html>image</html>')), undefined);
  assert.equal(boardPhotoExtension(png.subarray(0, 8)), undefined);
});

test('commits to a stable gallery path and removes the agent copy', async () => {
  const commands: string[] = [];
  let temporaryFile = '';
  let stagedPath = '';
  const adb = {
    shell: async (id: string, command: string) => {
      assert.equal(id, 'test-board');
      commands.push(command);
      return '';
    },
    pushFile: async (_id: string, localPath: string, remotePath: string) => {
      temporaryFile = localPath;
      stagedPath = remotePath;
      assert.deepEqual(await readFile(localPath), png);
    },
    scanMediaFile: async (_id: string, path: string) => {
      assert.equal(commands.at(-1), `mv ${stagedPath} ${path}`);
      throw new Error('scanner unavailable');
    },
  };
  const first = await saveBoardPhoto(adb, 'test-board', png, 'png');
  const retry = await saveBoardPhoto(adb, 'test-board', png, 'png');
  assert.deepEqual(first, retry);
  assert.match(first.path, /^\/sdcard\/Pictures\/KMMZAVOD\/photo-[a-f0-9]{64}\.png$/);
  assert.equal(first.scanRequested, false);
  await assert.rejects(access(temporaryFile), { code: 'ENOENT' });
});

test('cleans a partial phone upload when adb push fails', async () => {
  let stagedPath = '';
  let lastCommand = '';
  const adb = {
    shell: async (_id: string, command: string) => { lastCommand = command; return ''; },
    pushFile: async (_id: string, _localPath: string, remotePath: string) => {
      stagedPath = remotePath;
      throw new Error('USB disconnected');
    },
    scanMediaFile: async () => assert.fail('incomplete files must not be sent to the scanner'),
  };
  await assert.rejects(saveBoardPhoto(adb, 'test-board', png, 'png'), /USB disconnected/);
  assert.equal(lastCommand, `rm -f ${stagedPath}`);
});
