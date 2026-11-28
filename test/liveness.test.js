// Tests for src/liveness.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { makeTempDir, removeTempDir, clearInheritedConfigEnv } = require('./helpers.js');
const { defaultIsAlive, findLiveProcesses, readdirSafe } = require('../src/liveness.js');

clearInheritedConfigEnv();

function withKill(stub, fn) {
  const original = process.kill;
  process.kill = stub;
  try { return fn(); } finally { process.kill = original; }
}

test('defaultIsAlive: own pid is alive', () => {
  assert.equal(defaultIsAlive(process.pid), true);
});

test('defaultIsAlive: invalid pids are not alive and never signalled', () => {
  let calls = 0;
  withKill(() => { calls += 1; }, () => {
    for (const pid of [0, -1, 1.5, NaN, '12', undefined]) assert.equal(defaultIsAlive(pid), false);
  });
  assert.equal(calls, 0);
});

test('defaultIsAlive: EPERM means alive, ESRCH means dead', () => {
  const fail = (code) => () => { throw Object.assign(new Error('x'), { code }); };
  assert.equal(withKill(fail('EPERM'), () => defaultIsAlive(123)), true);
  assert.equal(withKill(fail('ESRCH'), () => defaultIsAlive(123)), false);
});

test('readdirSafe: missing dir, regular file, and real dir', async () => {
  const root = await makeTempDir();
  try {
    assert.deepEqual(await readdirSafe(path.join(root, 'nope')), []);
    await fsp.writeFile(path.join(root, 'f'), '');
    assert.deepEqual(await readdirSafe(path.join(root, 'f')), []);
    assert.deepEqual(await readdirSafe(root), ['f']);
  } finally { await removeTempDir(root); }
});

async function profileWith(root, name, files) {
  const dir = path.join(root, name);
  if (files) {
    await fsp.mkdir(path.join(dir, 'sessions'), { recursive: true });
    for (const f of files) await fsp.writeFile(path.join(dir, 'sessions', f), '{}');
  } else {
    await fsp.mkdir(dir, { recursive: true });
  }
  return { name, dir };
}

test('findLiveProcesses: reports live pids, skips dead and non-matching names', async () => {
  const root = await makeTempDir();
  try {
    const p = await profileWith(root, 'a', ['10.json', '11.json', 'abc.json', '12.json.bak', '12', '-3.json', '1.5.json']);
    const seen = [];
    const live = await findLiveProcesses([p], (pid) => { seen.push(pid); return pid === 10; });
    assert.deepEqual(live, [{ profile: 'a', pid: 10 }]);
    assert.deepEqual(seen.sort((x, y) => x - y), [10, 11]);
  } finally { await removeTempDir(root); }
});

test('findLiveProcesses: no sessions dir, aggregation in order, empty list', async () => {
  const root = await makeTempDir();
  try {
    const none = await profileWith(root, 'none', null);
    const a = await profileWith(root, 'a', ['1.json']);
    const b = await profileWith(root, 'b', ['2.json']);
    assert.deepEqual(await findLiveProcesses([none], () => true), []);
    assert.deepEqual(await findLiveProcesses([b, none, a], () => true), [
      { profile: 'b', pid: 2 },
      { profile: 'a', pid: 1 },
    ]);
    assert.deepEqual(await findLiveProcesses([], () => true), []);
  } finally { await removeTempDir(root); }
});

test('findLiveProcesses: stray 0.json is not reported live with the real check', async () => {
  const root = await makeTempDir();
  try {
    const p = await profileWith(root, 'a', ['0.json', '000.json']);
    assert.deepEqual(await findLiveProcesses([p], defaultIsAlive), []);
  } finally { await removeTempDir(root); }
});
