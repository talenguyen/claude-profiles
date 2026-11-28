// Tests for src/launcher.js (launchClaude, resolveClaude)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { makeTempDir, removeTempDir, clearInheritedConfigEnv } = require('./helpers.js');
const { launchClaude, resolveClaude } = require('../src/launcher.js');

clearInheritedConfigEnv();

function recorder() {
  const calls = [];
  return { calls, execve: (file, argv, env) => { calls.push({ file, argv, env }); } };
}

test('launchClaude: argv is claudePath plus args', () => {
  const r = recorder();
  launchClaude({ claudePath: '/bin/claude', args: ['-p', 'hi'], configDir: '/c', env: {}, execve: r.execve });
  assert.equal(r.calls[0].file, '/bin/claude');
  assert.deepEqual(r.calls[0].argv, ['/bin/claude', '-p', 'hi']);
  const e = recorder();
  launchClaude({ claudePath: '/bin/claude', args: [], configDir: '/c', env: {}, execve: e.execve });
  assert.deepEqual(e.calls[0].argv, ['/bin/claude']);
});

test('launchClaude: config dir overrides inherited value', () => {
  const r = recorder();
  launchClaude({ claudePath: '/x', args: [], configDir: '/mine', env: { CLAUDE_CONFIG_DIR: '/other' }, execve: r.execve });
  assert.equal(r.calls[0].env.CLAUDE_CONFIG_DIR, '/mine');
});

test('launchClaude: strips provider variables, keeps ordinary ones, does not mutate input', () => {
  const r = recorder();
  const env = { FAKE_BEDROCK_REGION: 'x', MY_VERTEX_PROJECT: 'y', SOME_FOUNDRY_FLAG: '1', PATH: '/bin', HOME: '/h', LANG: 'C' };
  const copy = { ...env };
  launchClaude({ claudePath: '/x', args: [], configDir: '/c', env, execve: r.execve });
  assert.deepEqual(r.calls[0].env, { PATH: '/bin', HOME: '/h', LANG: 'C', CLAUDE_CONFIG_DIR: '/c' });
  assert.deepEqual(env, copy);
});

test('launchClaude: execve errors propagate', () => {
  const boom = new Error('boom');
  assert.throws(
    () => launchClaude({ claudePath: '/x', args: [], configDir: '/c', env: {}, execve: () => { throw boom; } }),
    (err) => err === boom,
  );
});

test('resolveClaude: first accessible dir wins, empty segments skipped, X_OK used', async () => {
  const calls = [];
  const access = async (p, mode) => {
    calls.push([p, mode]);
    if (p !== path.join('/b', 'claude')) throw Object.assign(new Error('no'), { code: 'ENOENT' });
  };
  const got = await resolveClaude({ env: { PATH: '::/a::/b:/c' }, access });
  assert.equal(got, path.join('/b', 'claude'));
  assert.deepEqual(calls, [
    [path.join('/a', 'claude'), fs.constants.X_OK],
    [path.join('/b', 'claude'), fs.constants.X_OK],
  ]);
});

test('resolveClaude: rejects when PATH is missing or invalid', async () => {
  for (const env of [undefined, {}, { PATH: '' }, { PATH: 42 }]) {
    await assert.rejects(resolveClaude({ env, access: async () => {} }), /PATH is not set/);
  }
});

test('resolveClaude: rejects when nothing is executable, even without error code', async () => {
  await assert.rejects(resolveClaude({ env: { PATH: '/a:/b' }, access: async () => { throw new Error('x'); } }), /no executable on PATH/);
  await assert.rejects(resolveClaude({ env: { PATH: '/a' }, access: async () => { throw Object.assign(new Error('x'), { code: 'EACCES' }); } }), /no executable on PATH/);
  await assert.rejects(resolveClaude({ env: { PATH: ':' }, access: async () => {} }), /no executable on PATH/);
});

test('resolveClaude: real filesystem skips non-executable candidate', { skip: process.getuid?.() === 0 }, async () => {
  const root = await makeTempDir();
  try {
    const dirA = path.join(root, 'a');
    const dirB = path.join(root, 'b');
    await fsp.mkdir(dirA);
    await fsp.mkdir(dirB);
    await fsp.writeFile(path.join(dirA, 'claude'), '', { mode: 0o644 });
    await fsp.writeFile(path.join(dirB, 'claude'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await fsp.chmod(path.join(dirA, 'claude'), 0o644);
    await fsp.chmod(path.join(dirB, 'claude'), 0o755);
    assert.equal(await resolveClaude({ env: { PATH: `${dirA}:${dirB}` } }), path.join(dirB, 'claude'));
  } finally { await removeTempDir(root); }
});
