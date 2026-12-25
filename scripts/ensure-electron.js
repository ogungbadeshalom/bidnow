'use strict';

/**
 * Ensures the Electron binary actually exists after npm install.
 *
 * On some Node versions (reproduced on Node v26.13.1 with electron@33.4.11),
 * electron's postinstall (install.js -> @electron/get -> extract-zip ->
 * yauzl 2.10.0) silently hangs mid-extraction: the fd-slicer read stream piped
 * into zlib.createInflateRaw() stalls near the end of the zip, the promise
 * never settles, and node_modules/electron/dist ends up with only
 * LICENSES.chromium.html and no electron.exe. `npm run dev` then fails with
 * "Electron failed to install correctly".
 *
 * This script:
 *   1. checks whether dist/<platform binary> exists;
 *   2. if not, runs electron's own install.js and re-checks;
 *   3. if it is still missing, extracts the cached zip itself using
 *      zlib.inflateRawSync (which does not hang) so a fresh clone can run;
 *   4. exits with a clear error message if even that fails.
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ELECTRON_EXIT_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Returns the platform-specific binary path electron's index.js expects
 * (relative to node_modules/electron/dist), or null on an unknown platform.
 */
function getPlatformBinaryPath(platform) {
  switch (platform) {
    case 'win32':
      return 'electron.exe';
    case 'darwin':
    case 'mas':
      return 'Electron.app/Contents/MacOS/Electron';
    case 'freebsd':
    case 'openbsd':
    case 'linux':
      return 'electron';
    default:
      return null;
  }
}

/**
 * True when node_modules/electron exists and the platform binary is present.
 */
function isElectronInstalled(electronDir) {
  try {
    // parsing here IS the check: malformed JSON must fall through to `false`
    JSON.parse(fs.readFileSync(path.join(electronDir, 'package.json'), 'utf8'));
    const binaryPath = getPlatformBinaryPath(process.platform);
    if (!binaryPath) return false;
    return fs.existsSync(path.join(electronDir, 'dist', binaryPath));
  } catch {
    return false;
  }
}

/**
 * Extracts `zipPath` into `destDir` using synchronous zlib inflation.
 * Handles stored (method 0) and deflated (method 8) entries.
 * Deliberately avoids streaming inflate, which is what hangs on Node 26.
 */
function extractZipSync(zipPath, destDir) {
  const fd = fs.openSync(zipPath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const buf = Buffer.alloc(size);
    let read = 0;
    while (read < size) {
      const n = fs.readSync(fd, buf, read, size - read, read);
      if (n === 0) break;
      read += n;
    }

    // Walk local file headers from the start of the file.
    let offset = 0;
    while (offset + 30 <= read) {
      const signature = buf.readUInt32LE(offset);
      if (signature !== 0x04034b50) break; // not a local header; stop
      const compressionMethod = buf.readUInt16LE(offset + 8);
      const compressedSize = buf.readUInt32LE(offset + 18);
      const nameLength = buf.readUInt16LE(offset + 26);
      const extraLength = buf.readUInt16LE(offset + 28);
      const name = buf.slice(offset + 30, offset + 30 + nameLength).toString('utf8');
      const dataStart = offset + 30 + nameLength + extraLength;
      if (dataStart + compressedSize > read) break; // truncated

      if (!name.endsWith('/')) {
        // Skip macOS resource-fork directories the same way extract-zip does.
        if (!name.startsWith('__MACOSX/')) {
          const data = buf.slice(dataStart, dataStart + compressedSize);
          const out = compressionMethod === 0
            ? data
            : compressionMethod === 8
              ? zlib.inflateRawSync(data)
              : null;
          if (out) {
            const dest = path.join(destDir, name);
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            fs.writeFileSync(dest, out);
          }
        }
      } else {
        fs.mkdirSync(path.join(destDir, name), { recursive: true });
      }

      // Data descriptors mean compressedSize in the local header can be 0;
      // the electron zip does not use them (sizes are in the header), but if
      // it were 0 we cannot advance safely, so stop rather than corrupt.
      if (compressedSize === 0 && compressionMethod !== 0) break;
      offset = dataStart + compressedSize;
    }
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Finds the cached electron zip in the default @electron/get cache location
 * for the given version, or null if it is not cached.
 */
function findCachedZip(electronVersion, cacheRoot) {
  const root = cacheRoot || path.join(process.env.LOCALAPPDATA || path.join(require('os').homedir(), 'AppData', 'Local'), 'electron', 'Cache');
  try {
    const entries = fs.readdirSync(root);
    for (const entry of entries) {
      const dir = path.join(root, entry);
      if (!fs.statSync(dir).isDirectory()) continue;
      const candidate = path.join(dir, `electron-v${electronVersion}-${process.platform}-${process.arch}.zip`);
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch {
    // cache dir missing/unreadable -> not cached
  }
  return null;
}

/**
 * Runs electron's own install.js in the given electron package dir.
 */
function runElectronInstall(electronDir) {
  execFileSync(process.execPath, [path.join(electronDir, 'install.js')], {
    timeout: ELECTRON_EXIT_TIMEOUT_MS,
    stdio: 'inherit',
  });
}

/**
 * Main entry. Returns a status string for testing:
 *   'already-installed' | 'repaired-by-install' | 'repaired-by-fallback-extract'
 * Throws with a clear message when the binary still cannot be produced.
 */
function ensureElectron(electronDir, opts = {}) {
  if (isElectronInstalled(electronDir)) return 'already-installed';

  if (!opts.skipInstall) {
    runElectronInstall(electronDir);
    if (isElectronInstalled(electronDir)) return 'repaired-by-install';
  }

  const version = JSON.parse(fs.readFileSync(path.join(electronDir, 'package.json'), 'utf8')).version;
  const zipPath = opts.zipPath || findCachedZip(version, opts.cacheRoot);
  if (!zipPath) {
    throw new Error(
      `Electron ${version} binary is missing and no cached download was found.\n` +
      'Fix: run "npm install" again (or "node node_modules/electron/install.js") with a working network connection,\n' +
      'or set ELECTRON_OVERRIDE_DIST_PATH to a directory containing the electron binaries.'
    );
  }

  const distDir = path.join(electronDir, 'dist');
  fs.mkdirSync(distDir, { recursive: true });
  extractZipSync(zipPath, distDir);
  fs.writeFileSync(path.join(electronDir, 'path.txt'), getPlatformBinaryPath(process.platform));
  if (!isElectronInstalled(electronDir)) {
    throw new Error(
      `Electron binary still missing after extracting ${zipPath}.\n` +
      'Fix: delete node_modules/electron and run "npm install" again.'
    );
  }
  return 'repaired-by-fallback-extract';
}

module.exports = {
  getPlatformBinaryPath,
  isElectronInstalled,
  extractZipSync,
  findCachedZip,
  ensureElectron,
};

if (require.main === module) {
  const electronDir = path.join(__dirname, '..', 'node_modules', 'electron');
  if (!fs.existsSync(electronDir)) {
    console.error('ensure-electron: node_modules/electron not found — run npm install first.');
    process.exit(1);
  }
  try {
    const status = ensureElectron(electronDir);
    console.log(`ensure-electron: ${status}`);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
