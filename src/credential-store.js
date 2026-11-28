const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { createKeychain } = require('./keychain.js');

const CREDENTIALS_FILE = '.credentials.json';

function createFileStore({ resolveConfigDir, fs }) {
  const fileFor = (service) => path.join(resolveConfigDir(service), CREDENTIALS_FILE);

  return {
    async has(service) {
      try {
        await fs.stat(fileFor(service));
        return true;
      } catch (err) {
        if (err && err.code === 'ENOENT') return false;
        throw err;
      }
    },
    async read(service) {
      try {
        return await fs.readFile(fileFor(service), 'utf8');
      } catch {
        throw new Error('Failed to read credentials file.');
      }
    },
    async replace(service, token) {
      const target = fileFor(service);
      const dir = path.dirname(target);
      const temp = path.join(dir, `${CREDENTIALS_FILE}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
      let created = false;
      try {
        await fs.mkdir(dir, { recursive: true, mode: 0o700 });
        await fs.writeFile(temp, token, { mode: 0o600, flag: 'wx' });
        created = true;
        await fs.chmod(temp, 0o600);
        await fs.rename(temp, target);
      } catch {
        if (created) await fs.rm(temp, { force: true }).catch(() => {});
        else await fs.rm(temp, { force: true }).catch(() => {});
        throw new Error('Failed to write credentials file.');
      }
    },
    async remove(service) {
      try {
        await fs.unlink(fileFor(service));
      } catch (err) {
        if (err && err.code === 'ENOENT') return;
        throw new Error('Failed to remove credentials file.');
      }
    }
  };
}

function createCredentialStore({ platform = process.platform, runSecurity, resolveConfigDir, fs = fsp } = {}) {
  if (platform === 'darwin') {
    return {
      platform,
      kind: 'keychain',
      describe: () => 'macOS Keychain (generic password, account claude-profiles)',
      ...createKeychain({ runSecurity })
    };
  }
  if (platform === 'linux') {
    return {
      platform,
      kind: 'file',
      describe: () => 'file under the profile config dir (.credentials.json, mode 0600)',
      ...createFileStore({ resolveConfigDir, fs })
    };
  }
  throw new Error(`Unsupported platform for credential storage: ${platform}. Supported: darwin, linux.`);
}

function describeStore(store) {
  return store && typeof store.describe === 'function' ? store.describe() : 'unsupported';
}

module.exports = { createCredentialStore, describeStore };
