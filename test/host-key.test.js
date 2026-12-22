import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hostVerifier } from '../build/utils/host-key.js';
import { CommandLineParser } from '../build/cli/command-line-parser.js';

test('主机密钥校验限定主机和端口，支持哈希主机名，拒绝未知、变更和撤销的密钥', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-trust-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  t.mock.method(os, 'homedir', () => home);
  const file = path.join(home, '.ssh', 'known_hosts');
  fs.mkdirSync(path.dirname(file));
  const verify = hostVerifier({ host: 'HOST', port: 2222 });
  const key = Buffer.from('test-key');
  const entry = 'ssh-ed25519 ' + key.toString('base64');
  assert.equal(verify(key), false);
  fs.writeFileSync(file, 'host ' + entry);
  assert.equal(verify(key), false);
  fs.writeFileSync(file, '[other]:2222,[host]:2222 ' + entry);
  assert.equal(verify(key), true);
  assert.equal(verify(Buffer.from('changed')), false);
  const salt = Buffer.alloc(20, 42);
  const digest = createHmac('sha1', salt).update('[host]:2222').digest('base64');
  fs.writeFileSync(file, `|1|${salt.toString('base64')}|${digest} ${entry}\n`);
  assert.equal(verify(key), true);
  fs.appendFileSync(file, '@revoked * ' + entry);
  assert.equal(verify(key), false);
});

test('命令行支持单机指纹，多机分别配置，错误指纹不得静默降级', t => {
  const saved = process.argv;
  t.after(() => { process.argv = saved; });
  const pin = 'SHA256:' + 'A'.repeat(43);
  const parse = (...args) => {
    process.argv = ['node', 'server', ...args];
    return CommandLineParser.parseArgs().configs;
  };
  const ssh = name => JSON.stringify({ name, host: 'localhost', port: 22, username: 'test', password: 'test' });
  assert.equal(parse('--ssh', ssh('a'), '--host-key-fingerprint', pin).a.hostKeyFingerprint, pin);
  assert.throws(() => parse('--ssh', ssh('a'), '--host-key-fingerprint', 'bad'), /Invalid hostKeyFingerprint/);
  assert.throws(() => parse('--ssh', ssh('a'), '--ssh', ssh('b'), '--host-key-fingerprint', pin), /single host/);
  const raw = JSON.stringify({ ...JSON.parse(ssh('a')), hostKeyFingerprint: pin });
  assert.equal(parse('--ssh', raw).a.hostKeyFingerprint, pin);
});
