'use strict';

/**
 * Renders src/renderer/icon.svg to build/icon.png (256px) for electron-builder.
 * Usage: npm run build-icon  (requires electron; run via `electron scripts/make-icon.js`)
 */

const { app } = require('electron');
const path = require('path');
const fs = require('fs');

app.whenReady().then(async () => {
  try {
    const { nativeImage } = require('electron');
    const svgPath = path.join(__dirname, '..', 'src', 'renderer', 'icon.svg');
    const outDir = path.join(__dirname, '..', 'build');
    const outPath = path.join(outDir, 'icon.png');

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
    fs.writeFileSync(outPath, img.toPNG());
    console.log('icon written:', outPath);
    win.destroy();
  } finally {
    app.quit();
  }
});
