// Edge-case tests for src/doctor.js, complementing test/doctor.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { checkProfile, hookTarget } = require('../src/doctor.js');
const { materializeProfileConfig, SHARED_ITEMS } = require('../src/config.js');
const { makeTempDir, removeTempDir, clearInheritedConfigEnv } = require('./helpers.js');

clearInheritedConfigEnv();

let root;
let home;
let binDir;
let baseConfigDir;
let profilesConfigDir;
let env;

test.beforeEach(async () => {
  root = await makeTempDir('doctor-edge-');
  home = path.join(root, 'home');
  binDir = path.join(root, 'bin');
  baseConfigDir = path.join(home, '.claude');
  profilesConfigDir = path.join(root, 'profiles');
  env = { HOME: home, PATH: binDir };
  await fsp.mkdir(binDir, { recursive: true });
  await fsp.mkdir(baseConfigDir, { recursive: true });
  await fsp.writeFile(path.join(baseConfigDir, '.claude.json'), '{}');
});

test.afterEach(async () => {
  await removeTempDir(root);
});

const writeJson = (file, value) => fsp.writeFile(file, typeof value === 'string' ? value : JSON.stringify(value));
const isRoot = process.getuid?.() === 0;

async function fillBase({ hooks, enabledPlugins } = {}) {
  const pluginRoot = path.join(baseConfigDir, 'plugins', 'cache', 'good');
  await fsp.mkdir(pluginRoot, { recursive: true });
  for (const item of SHARED_ITEMS) {
    const full = path.join(baseConfigDir, item);
    if (await fsp.access(full).then(() => true, () => false)) continue;
    if (item.includes('.')) await fsp.writeFile(full, '{}');
    else await fsp.mkdir(full);
  }
  await writeJson(path.join(baseConfigDir, 'settings.json'), {
    enabledPlugins: enabledPlugins || { 'good@market': true },
    hooks: hooks || {}
  });
  await writeJson(path.join(baseConfigDir, 'plugins', 'installed_plugins.json'), {
    version: 2, plugins: { 'good@market': [{ scope: 'user', installPath: pluginRoot }] }
  });
  await writeJson(path.join(baseConfigDir, 'plugins', 'known_marketplaces.json'), { market: { source: { source: 'github', repo: 'o/r' } } });
  await fsp.mkdir(path.join(baseConfigDir, 'skills', 'real'), { recursive: true });
}

async function makeProfile(opts, name = 'a') {
  await fillBase(opts);
  return materializeProfileConfig({
    baseConfigDir, baseStateFile: path.join(baseConfigDir, '.claude.json'), profilesConfigDir, profile: name, isAlive: () => false
  });
}

const check = (profileDir, extra = {}) => checkProfile({ profile: 'a', profileDir, baseConfigDir, env, ...extra });
const hookCmd = (command) => ({ SessionStart: [{ hooks: [{ type: 'command', command }] }] });

// ---- hookTarget ----

test('hookTarget: commands that cannot be resolved give null', () => {
  const e = { HOME: '/h' };
  for (const command of ["bash 'unterminated", '', '   ', 'FOO=1', 'bash -x', 'python3 -m mod', 'node -e x', '$OTHER/x.sh', 42, undefined]) {
    assert.equal(hookTarget(command, e), null, String(command));
  }
});

test('hookTarget: env assignments are skipped and direct commands detected', () => {
  assert.deepEqual(hookTarget('FOO=1 /abs/run.sh', {}), { target: '/abs/run.sh', direct: true });
});

test('hookTarget: home expansion', () => {
  assert.equal(hookTarget('~/x.sh', {}), null);
  assert.equal(hookTarget('$HOME/x.sh', {}), null);
  assert.deepEqual(hookTarget('~/x.sh', { HOME: '/h' }), { target: '/h/x.sh', direct: true });
  assert.deepEqual(hookTarget('$HOME/x.sh', { HOME: '/h' }), { target: '/h/x.sh', direct: true });
  assert.deepEqual(hookTarget('${HOME}/x.sh', { HOME: '/h' }), { target: '/h/x.sh', direct: true });
});

test('hookTarget: quoted path with spaces is one word', () => {
  assert.deepEqual(hookTarget('"/a b/run.sh" arg', {}), { target: '/a b/run.sh', direct: true });
  assert.deepEqual(hookTarget("bash '/a b/run.sh'", {}), { target: '/a b/run.sh', direct: false });
});

// ---- checkProfile ----

test('checkProfile: nonexistent profile dir gives no lines', async () => {
  assert.deepEqual(await check(path.join(profilesConfigDir, 'ghost')), []);
});

test('checkProfile: without baseConfigDir no link lines are produced', async () => {
  const target = await makeProfile();
  await fsp.rm(path.join(target, 'agents'));
  assert.deepEqual(await checkProfile({ profile: 'a', profileDir: target, env }), []);
  const lines = await check(target);
  assert.ok(lines.some((l) => /agents is missing/.test(l)));
});

test('checkProfile: settings.json that is a directory is reported as unreadable', async () => {
  const target = await makeProfile();
  await fsp.rm(path.join(target, 'settings.json'));
  await fsp.mkdir(path.join(target, 'settings.json'));
  const lines = await check(target);
  const line = lines.find((l) => /could not check plugins and hooks/.test(l));
  assert.ok(line, lines.join('\n'));
  assert.match(line, /cannot read it \(EISDIR\)/);
});

test('checkProfile: malformed hooks give one "could not check hooks" line', async () => {
  const notList = await makeProfile({ hooks: { SessionStart: 'nope' } });
  let lines = (await check(notList)).filter((l) => /could not check hooks/.test(l));
  assert.equal(lines.length, 1);
  await fsp.rm(path.join(baseConfigDir, 'settings.json'));
  await writeJson(path.join(baseConfigDir, 'settings.json'), { hooks: { SessionStart: [{ nohooks: true }] } });
  lines = (await check(notList)).filter((l) => /could not check hooks/.test(l));
  assert.equal(lines.length, 1);
});

test('checkProfile: relative hook path with a slash is not reported', async () => {
  const target = await makeProfile({ hooks: hookCmd('./x.sh') });
  assert.deepEqual(await check(target), []);
});

test('checkProfile: bare command on PATH that is not executable is reported', { skip: isRoot }, async () => {
  await fsp.writeFile(path.join(binDir, 'mytool'), '#!/bin/sh\n', { mode: 0o644 });
  await fsp.chmod(path.join(binDir, 'mytool'), 0o644);
  const target = await makeProfile({ hooks: hookCmd('mytool arg') });
  const lines = await check(target);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /not found on PATH/);
});

test('checkProfile: launch connectors summary', async () => {
  const target = await makeProfile();
  const cache = path.join(target, 'mcp-needs-auth-cache.json');
  await writeJson(cache, { other: {}, 'plain server': {} });
  assert.deepEqual(await check(target, { launch: true }), []);
  await writeJson(cache, { 'claude.ai One': {}, 'claude.ai Two': {}, other: {} });
  const lines = await check(target, { launch: true });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /2 connectors not logged in/);
});

test('checkProfile: skills that is a regular file gives no skills line', async () => {
  const target = await makeProfile();
  await fsp.rm(path.join(target, 'skills'));
  await fsp.writeFile(path.join(target, 'skills'), 'file');
  const lines = await check(target);
  assert.ok(!lines.some((l) => /could not check skills|skill "/.test(l)), lines.join('\n'));
});

test('checkProfile: enabledPlugins that is an array is reported', async () => {
  const target = await makeProfile({ enabledPlugins: [] });
  const lines = await check(target);
  assert.ok(lines.some((l) => /enabledPlugins" is not an object/.test(l)), lines.join('\n'));
});
