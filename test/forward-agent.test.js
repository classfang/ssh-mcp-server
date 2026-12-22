import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { CommandLineParser } from '../build/cli/command-line-parser.js';
import { SSHConnectionManager } from '../build/services/ssh-connection-manager.js';

test('ForwardAgent 按主机生效，转发不覆盖密码登录，允许显式关闭', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forward-agent-'));
  const file = path.join(dir, 'config');
  const saved = process.argv;
  const previous = process.env.SSH_AUTH_SOCK;
  t.after(() => {
    if (previous === undefined) delete process.env.SSH_AUTH_SOCK;
    else process.env.SSH_AUTH_SOCK = previous;
    process.argv = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.writeFileSync(file, 'Host off\n ForwardAgent no\nHost on off\n ForwardAgent yes\nHost other\n User u\nMatch user x\n ForwardAgent yes\n');
  process.env.SSH_AUTH_SOCK = '/test/auth.sock';
  function parse(host, ...args) {
    process.argv = ['node', 'server', '--ssh-config-file', file, '--host', host, '--username', 'u', '--password', 'p', ...args];
    return CommandLineParser.parseArgs().configs;
  }
  const { on, off, other } = parse('on,off,other');
  const manager = SSHConnectionManager.getInstance();
  const config = await manager.buildClientConfig('on', on);
  assert.equal(config.agentForward, true);
  assert.equal(config.agent, '/test/auth.sock');
  assert.equal(config.password, 'p');
  assert.deepEqual(config.authHandler, ['none', 'password']);
  assert.equal(off.forwardAgent, false);
  assert.equal(other.forwardAgent, false);
  assert.equal(parse('on', '--forward-agent', 'false').default.forwardAgent, false);
  assert.throws(() => parse('other', '--forward-agent', 'typo'), /true or false/);
  assert.equal((await manager.buildClientConfig('off', off)).agentForward, undefined);
  fs.writeFileSync(file, 'Host=off\n ForwardAgent=no\nHost * !sensitive\n ForwardAgent=yes\n');
  assert.equal(parse('OFF').default.forwardAgent, false);
  assert.equal(parse('SENSITIVE').default.forwardAgent, undefined);
  delete process.env.SSH_AUTH_SOCK;
  if (process.platform !== 'win32') assert.throws(() => parse('on'), /requires/);
});
