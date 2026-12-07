'use strict';

/**
 * Renders src/renderer/icon.svg to build/icon.png (256px) and build/icon.ico
 * (multi-size: 16/24/32/48/64/128/256) for electron-builder and the dev-mode
 * window/taskbar icon (issue #72).
 * Usage: npm run build-icon  (requires electron; run via `electron scripts/make-icon.js`)
 */

const { app } = require('electron');
const path = require('path');
const fs = require('fs');

// Encode one PNG (Buffer) as an uncompressed ICO directory entry.
function pngToIcoEntry(png, size) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(1, 4); // count
  const entry = Buffer.alloc(16);
  entry.writeUInt8(size >= 256 ? 0 : size, 0); // width (0 = 256)
  entry.writeUInt8(size >= 256 ? 0 : size, 1); // height
  entry.writeUInt8(0, 2); // palette
  entry.writeUInt8(0, 3); // reserved
  entry.writeUInt16LE(1, 4); // color planes
  entry.writeUInt16LE(32, 6); // bits per pixel
  entry.writeUInt32LE(png.length, 8); // data size
  entry.writeUInt32LE(22, 12); // data offset (6 + 16)
  return Buffer.concat([header, entry, png]);
}

app.whenReady().then(async () => {
  try {
    const { nativeImage } = require('electron');
    const svgPath = path.join(__dirname, '..', 'src', 'renderer', 'icon.svg');
    const outDir = path.join(__dirname, '..', 'build');

    // electron's nativeImage can't rasterize SVG directly; use an offscreen window
    const { BrowserWindow } = require('electron');
    const win = new BrowserWindow({ show: false, width: 256, height: 256, useContentSize: true, webPreferences: { offscreen: true } });
    const svg = fs.readFileSync(svgPath, 'utf8');
    const svgDataUrl = 'data:image/svg+xml,' + encodeURIComponent(svg);
    await win.loadURL('data:text/html,' + encodeURIComponent(
      `<body style="margin:0"><img id="i" src="${svgDataUrl}" width="256" height="256"></body>`
    ));
    await new Promise((r) => setTimeout(r, 300));
    const img = await win.webContents.capturePage();

    fs.mkdirSync(outDir, { recursive: true });

    // 256px PNG for electron-builder + general use
    const png256 = img.toPNG();
    fs.writeFileSync(path.join(outDir, 'icon.png'), png256);
    console.log('icon written:', path.join(outDir, 'icon.png'));

    // Multi-size ICO: downscale the 256px raster for each size so Windows
    // taskbar/explorer picks a crisp one. PNG-compressed entries inside the
    // ICO are valid for Vista+ (256px must be PNG-encoded; smaller sizes are
    // fine as PNG too on every supported Windows).
    const sizes = [16, 24, 32, 48, 64, 128, 256];
    const entries = sizes.map((s) =>
      pngToIcoEntry(nativeImage.createFromBuffer(png256).resize({ width: s, height: s }).toPNG(), s)
    );
    fs.writeFileSync(path.join(outDir, 'icon.ico'), Buffer.concat(entries));
    console.log('icon written:', path.join(outDir, 'icon.ico'));
    win.destroy();
  } finally {
    app.quit();
  }
});
