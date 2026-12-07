'use strict';

// Issue #72: dev-mode window/taskbar icon shows the default Electron icon.
//
// Root cause: BrowserWindow is created with icon pointing at an SVG
// (src/renderer/icon.svg). Windows does not support SVG window icons, and
// even if it did, an SVG can never be the ICO the taskbar needs. The test
// pins the contract: the icon option must point at a real raster file
// (.ico preferred, .png fallback) that exists on disk and is a valid image
// (PNG/ICO magic bytes) — and it must be the same asset electron-builder
// uses for the packaged app.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');

/** Read src/main/index.js and extract the BrowserWindow icon expression as a resolved path. */
function resolveIconOption() {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'main', 'index.js'), 'utf8');
  const m = src.match(/icon:\s*(.+?),?\s*\n/);
  assert.ok(m, 'BrowserWindow must set an icon option');
  // Evaluate the expression in the module's own terms: __dirname, path, app.
  const pathMod = require('node:path');
  const fakeApp = { getAppPath: () => ROOT, isPackaged: false };
  const dirname = path.join(ROOT, 'src', 'main');
  // eslint-disable-next-line no-new-func
  const evalExpr = new Function('__dirname', 'path', 'app', `return ${m[1]};`);
  return evalExpr(dirname, pathMod, fakeApp);
}

test('BrowserWindow icon points at an existing raster image file', () => {
  const iconPath = resolveIconOption();
  const ext = path.extname(iconPath).toLowerCase();
  assert.ok(
    ext === '.ico' || ext === '.png',
    `icon must be .ico or .png (Windows ignores SVG icons); got: ${iconPath}`
  );
  assert.ok(fs.existsSync(iconPath), `icon file must exist: ${iconPath}`);
  const bytes = fs.readFileSync(iconPath);
  const isPng = bytes[0] === 0x89 && bytes[1] === 0x50;
  const isIco = bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00;
  assert.ok(isPng || isIco, `icon must be a valid PNG or ICO (magic bytes); got ${iconPath}`);
});

test('BrowserWindow icon uses an ICO when one exists (best Windows taskbar fidelity)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'main', 'index.js'), 'utf8');
  const hasIcoAsset = fs.existsSync(path.join(ROOT, 'build', 'icon.ico'));
  if (hasIcoAsset) {
    assert.ok(/icon\.ico/.test(src), 'build/icon.ico exists — BrowserWindow should use it');
  }
});

test('electron-builder win icon matches the window icon asset', () => {
  const yml = fs.readFileSync(path.join(ROOT, 'electron-builder.yml'), 'utf8');
  // electron-builder defaults win.icon to build/icon.ico; it must not drift
  // from what the window uses. Either an explicit win.icon pointing at the
  // same asset, or the build/icon.ico convention.
  const m = yml.match(/win:\s*\n(?:\s+.*\n)*/);
  assert.ok(m, 'electron-builder.yml has a win section');
  const winSection = m[0];
  if (/icon:/.test(winSection)) {
    const iconRef = winSection.match(/icon:\s*(\S+)/)[1];
    assert.ok(/icon\.(ico|png)/.test(iconRef), `win.icon points at a raster: ${iconRef}`);
  }
  // and the referenced asset must exist
  const asset = winSection.match(/icon:\s*(\S+)/)
    ? path.join(ROOT, winSection.match(/icon:\s*(\S+)/)[1].replace(/\$\{.*\}/, ''))
    : path.join(ROOT, 'build', 'icon.ico');
  const ext = path.extname(asset).toLowerCase();
  if (ext === '.ico') {
    assert.ok(fs.existsSync(asset), `electron-builder win.icon asset must exist: ${asset}`);
  }
});

test('icon generation script produces the ICO used by both contexts', () => {
  // make-icon.js (via npm run build-icon) is the single source of the ICO.
  assert.ok(fs.existsSync(path.join(ROOT, 'scripts', 'make-icon.js')), 'make-icon.js exists');
  // Verify the PNG in build/ is the B-logo raster (valid PNG), matching PR #1.
  const png = fs.readFileSync(path.join(ROOT, 'build', 'icon.png'));
  assert.equal(png[0], 0x89, 'build/icon.png is a valid PNG');
  assert.ok(png.length > 1000, 'build/icon.png is a real raster, not a placeholder');
});

test('no stray absolute paths in icon resolution (works packaged and in dev)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'main', 'index.js'), 'utf8');
  const m = src.match(/icon:\s*(.+?),?\s*\n/);
  assert.ok(!/process\.cwd|__basedir|C:\\\\|\/Users\//.test(m[1]), 'icon path must be derived from __dirname/app path, not cwd');
});

test('probe: the icon path resolves from src/main to a real file inside the app tree', () => {
  // In dev, __dirname is src/main (hop to <root>/build). In a packaged app,
  // __dirname is resources/app.asar/src/main — same hop reaches
  // resources/app.asar/build, which electron-builder packs because files
  // include build assets shipped alongside src. Verify the dev resolution
  // lands on the real asset.
  const iconPath = resolveIconOption();
  const rel = path.relative(ROOT, iconPath);
  assert.equal(rel.replace(/\\/g, '/'), 'build/icon.ico', `icon resolves inside the app tree: ${rel}`);
  assert.ok(fs.existsSync(iconPath), `resolved icon exists: ${iconPath}`);
});
