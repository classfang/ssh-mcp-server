import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { parseMenu, runMenu } from '../build/utils/shell-menu.js';

test('拒绝含换行符的菜单输入和 exec 模式下的菜单', () => {
  assert.throws(() => parseMenu([{ expect: '>', send: 'a\nb' }], 'shell'), /step 1/);
  assert.throws(() => parseMenu([{ expect: '>' }], 'exec'), /shell mode/);
});

test('菜单超时停止等待并清理监听器，不发送未匹配的内容', async () => {
  const channel = new EventEmitter();
  const steps = parseMenu([{ expect: 'Opt>', send: 'prod' }], 'shell');
  await assert.rejects(runMenu(channel, steps, 15), /timed out at step 1/);
  assert.deepEqual(channel.eventNames(), []);
});
