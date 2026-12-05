'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const {
  getPlatformBinaryPath,
  isElectronInstalled,
  extractZipSync,
  findCachedZip,
  ensureElectron,
} = require('../scripts/ensure-electron');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ensure-electron-test-'));
}

/** Builds a minimal valid zip containing `files` ({name, data}) using zlib deflateRaw. */
function buildZip(files) {
  const chunks = [];
  let offset = 0;
  const central = [];
  for (const { name, data } of files) {
    const nameBuf = Buffer.from(name, 'utf8');
    const compressed = zlib.deflateRawSync(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0, 6); // flags
    local.writeUInt16LE(8, 8); // method: deflate
    local.writeUInt16LE(0, 10); // time
    local.writeUInt16LE(0, 12); // date
    local.writeUInt32LE(0, 14); // crc (not checked here)
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, compressed);
    central.push({ name, nameBuf, compressed, data, offset });
    offset += 30 + nameBuf.length + compressed.length;
  }
  const centralStart = offset;
  for (const { name, nameBuf, compressed, data, offset: o } of central) {
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(20, 4);
    c.writeUInt16LE(20, 6);
    c.writeUInt16LE(0, 8);
    c.writeUInt16LE(8, 10);
    c.writeUInt32LE(0, 16);
    c.writeUInt32LE(compressed.length, 20);
    c.writeUInt32LE(data.length, 24);
    c.writeUInt16LE(nameBuf.length, 28);
    c.writeUInt32LE(o, 42);
    chunks.push(c, nameBuf);
    offset += 46 + nameBuf.length;
  }
  const eocdr = Buffer.alloc(22);
  eocdr.writeUInt32LE(0x06054b50, 0);
  eocdr.writeUInt16LE(central.length, 8);
  eocdr.writeUInt32LE(centralStart, 16);
  chunks.push(eocdr);
  return Buffer.concat(chunks);
}

function fakeElectronDir(dir, version = '33.4.11') {
  const electronDir = path.join(dir, 'electron');
  fs.mkdirSync(electronDir, { recursive: true });
  fs.writeFileSync(
    path.join(electronDir, 'package.json'),
    JSON.stringify({ name: 'electron', version })
  );
  return electronDir;
}

test('getPlatformBinaryPath: known platforms', () => {
  assert.equal(getPlatformBinaryPath('win32'), 'electron.exe');
  assert.equal(getPlatformBinaryPath('linux'), 'electron');
  assert.equal(getPlatformBinaryPath('darwin'), 'Electron.app/Contents/MacOS/Electron');
  assert.equal(getPlatformBinaryPath('sunos'), null);
});

test('isElectronInstalled: false when binary missing, true when present', () => {
  const dir = tmpDir();
  const electronDir = fakeElectronDir(dir);
  const binary = getPlatformBinaryPath(process.platform);
  assert.equal(isElectronInstalled(electronDir), false);
  fs.mkdirSync(path.join(electronDir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(electronDir, 'dist', binary), 'stub');
  assert.equal(isElectronInstalled(electronDir), true);
});

test('extractZipSync: extracts deflated and stored entries', () => {
  const dir = tmpDir();
  const zipPath = path.join(dir, 'test.zip');
  const files = [
    { name: 'LICENSES.chromium.html', data: Buffer.alloc(9170910, 7) }, // bigger than pipe buffers
    { name: 'electron.exe', data: Buffer.from('fake binary') },
    { name: 'locales/sub/x.pak', data: Buffer.from('nested') },
  ];
  fs.writeFileSync(zipPath, buildZip(files));
  const dest = path.join(dir, 'dist');
  extractZipSync(zipPath, dest);
  for (const { name, data } of files) {
    assert.deepEqual(fs.readFileSync(path.join(dest, name)), data, name);
  }
});

test('findCachedZip: finds version-matched zip in cache layout', () => {
  const dir = tmpDir();
  const cacheRoot = path.join(dir, 'Cache');
  const hashDir = path.join(cacheRoot, 'abc123');
  fs.mkdirSync(hashDir, { recursive: true });
  const expected = path.join(hashDir, `electron-v33.4.11-${process.platform}-${process.arch}.zip`);
  fs.writeFileSync(expected, 'zip');
  assert.equal(findCachedZip('33.4.11', cacheRoot), expected);
  assert.equal(findCachedZip('99.0.0', cacheRoot), null);
});

test('ensureElectron: already-installed short-circuits without running install', () => {
  const dir = tmpDir();
  const electronDir = fakeElectronDir(dir);
  const binary = getPlatformBinaryPath(process.platform);
  fs.mkdirSync(path.join(electronDir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(electronDir, 'dist', binary), 'stub');
  let installRan = false;
  const status = ensureElectron(electronDir, { skipInstall: true });
  assert.equal(status, 'already-installed');
  assert.equal(installRan, false);
});

test('ensureElectron: falls back to cached-zip extraction when binary missing', () => {
  const dir = tmpDir();
  const electronDir = fakeElectronDir(dir);
  const binary = getPlatformBinaryPath(process.platform);
  const cacheRoot = path.join(dir, 'Cache');
  const hashDir = path.join(cacheRoot, 'hash');
  fs.mkdirSync(hashDir, { recursive: true });
  const zipPath = path.join(hashDir, `electron-v33.4.11-${process.platform}-${process.arch}.zip`);
  fs.writeFileSync(zipPath, buildZip([
    { name: 'LICENSES.chromium.html', data: Buffer.from('licenses') },
    { name: binary, data: Buffer.from('fake electron binary') },
  ]));
  const status = ensureElectron(electronDir, { skipInstall: true, cacheRoot });
  assert.equal(status, 'repaired-by-fallback-extract');
  assert.equal(isElectronInstalled(electronDir), true);
  assert.equal(fs.readFileSync(path.join(electronDir, 'dist', binary), 'utf8'), 'fake electron binary');
  assert.equal(fs.readFileSync(path.join(electronDir, 'path.txt'), 'utf8'), binary);
});

test('ensureElectron: throws clear error when no cached zip exists', () => {
  const dir = tmpDir();
  const electronDir = fakeElectronDir(dir);
  const cacheRoot = path.join(dir, 'missing-cache');
  assert.throws(
    () => ensureElectron(electronDir, { skipInstall: true, cacheRoot }),
    /no cached download was found/
  );
});
