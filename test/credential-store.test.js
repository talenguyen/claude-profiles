const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { createCredentialStore, describeStore } = require('../src/credential-store.js');
const { run } = require('../src/commands.js');
const { makeTempDir, removeTempDir } = require('./helpers.js');

const posix = process.platform !== 'win32';
const SERVICE = 'Claude Profiles: mep';
let root;
test.beforeEach(async () => { root = await makeTempDir('cred-store-'); });
test.afterEach(async () => { await removeTempDir(root); });

function linuxStore(extra = {}) {
  return createCredentialStore({ platform: 'linux', resolveConfigDir: (s) => path.join(root, s.replace(/^Claude Profiles: /, '')), ...extra });
}

test('darwin delegates to the Keychain with the same argv and never touches fs', async () => {
  const calls = [];
  const fs = new Proxy({}, { get() { throw new Error('fs touched'); } });
  const store = createCredentialStore({ platform: 'darwin', fs, runSecurity: async (args) => { calls.push(args); return { stdout: 'tok\n' }; } });
  await store.has(SERVICE);
  assert.equal(await store.read(SERVICE), 'tok');
  await store.replace(SERVICE, 'new');
  await store.remove(SERVICE);
  assert.deepEqual(calls, [
    ['find-generic-password', '-s', SERVICE, '-a', 'claude-profiles'],
    ['find-generic-password', '-s', SERVICE, '-a', 'claude-profiles', '-w'],
    ['add-generic-password', '-s', SERVICE, '-a', 'claude-profiles', '-w', 'new', '-U'],
    ['delete-generic-password', '-s', SERVICE, '-a', 'claude-profiles']
  ]);
  assert.equal(store.kind, 'keychain');
});

test('linux file store round-trips with 0600 file and 0700 dir', async () => {
  const store = linuxStore();
  assert.equal(await store.has(SERVICE), false);
  await store.replace(SERVICE, 'secret-1');
  assert.equal(await store.has(SERVICE), true);
  assert.equal(await store.read(SERVICE), 'secret-1');
  const file = path.join(root, 'mep', '.credentials.json');
  if (posix) {
    assert.equal((await fsp.stat(file)).mode & 0o777, 0o600);
    assert.equal((await fsp.stat(path.dirname(file))).mode & 0o777, 0o700);
  }
  assert.deepEqual(await fsp.readdir(path.dirname(file)), ['.credentials.json']);
});

test('linux replace tightens an existing 0644 file', async () => {
  const store = linuxStore();
  const file = path.join(root, 'mep', '.credentials.json');
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, 'old', { mode: 0o644 });
  await fsp.chmod(file, 0o644);
  await store.replace(SERVICE, 'fresh');
  assert.equal(await store.read(SERVICE), 'fresh');
  if (posix) assert.equal((await fsp.stat(file)).mode & 0o777, 0o600);
});

test('linux remove deletes and tolerates a missing file', async () => {
  const store = linuxStore();
  await store.replace(SERVICE, 'x');
  await store.remove(SERVICE);
  assert.equal(await store.has(SERVICE), false);
  await store.remove(SERVICE);
});

test('linux write failure hides the token and leaves no temp file', async () => {
  const token = 'super-secret-token';
  const fs = { ...fsp, mkdir: fsp.mkdir, rm: fsp.rm, writeFile: async () => { throw new Error(`boom ${token}`); } };
  const store = linuxStore({ fs });
  await assert.rejects(store.replace(SERVICE, token), (err) => !err.message.includes(token));
  assert.deepEqual(await fsp.readdir(path.join(root, 'mep')), []);
});

test('unsupported platform throws a clear error', () => {
  assert.throws(() => createCredentialStore({ platform: 'win32' }), /Unsupported platform for credential storage: win32\. Supported: darwin, linux\./);
});

test('describe names the right store per platform', () => {
  assert.match(describeStore(createCredentialStore({ platform: 'darwin', runSecurity: async () => ({}) })), /macOS Keychain/);
  assert.match(describeStore(linuxStore()), /\.credentials\.json, mode 0600/);
  assert.equal(describeStore(null), 'unsupported');
});

test('doctor prints platform and store, not as a warning', async () => {
  await fsp.mkdir(path.join(root, 'a'));
  const out = [];
  const err = [];
  const base = { registry: { list: async () => [{ name: 'a' }], get: async (name) => ({ name }) }, profilesConfigDir: root, baseConfigDir: path.join(root, 'base'), env: {}, print: (t) => out.push(t), printErr: (t) => err.push(t) };
  await run(['doctor', 'a'], { ...base, platform: 'linux', credentialStore: linuxStore() });
  assert.deepEqual(out, ['platform: linux; credential store: file under the profile config dir (.credentials.json, mode 0600)']);
  assert.deepEqual(err, []);
  out.length = 0;
  await run(['doctor', 'a'], { ...base, platform: 'win32', credentialStoreError: 'nope' });
  assert.deepEqual(out, ['platform: win32; credential store: unsupported (nope)']);
  out.length = 0;
  await run(['doctor', 'a'], base);
  assert.deepEqual(out, []);
});
