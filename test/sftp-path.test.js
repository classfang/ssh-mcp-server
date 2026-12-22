import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveSftpPath } from '../build/utils/sftp-path.js';

test('真实符号链接不能将已有文件或新文件引向白名单外部', { skip: process.platform === 'win32' }, async t => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'remote-path-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'allowed');
  const other = path.join(base, 'other');
  fs.mkdirSync(root);
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, 'existing'), 'fixture');
  fs.symlinkSync(other, path.join(root, 'link'));
  fs.symlinkSync(path.join(other, 'missing'), path.join(root, 'dangling'));
  const sftp = { realpath: fs.realpath, lstat: fs.lstat };
  const check = (file, create) => resolveSftpPath(sftp, path.join(root, file), [root], create);
  const denied = { code: 'REMOTE_PATH_NOT_ALLOWED' };
  await assert.rejects(check('link/existing', false), denied);
  await assert.rejects(check('link/existing', true), denied);
  await assert.rejects(check('link/new', true), denied);
  await assert.rejects(check('dangling', true), denied);
  assert.equal(await check('new', true), path.join(root, 'new'));
});
