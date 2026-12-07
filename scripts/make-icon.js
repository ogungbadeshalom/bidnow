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

// Encode PNG buffers (Buffer[]) as a proper multi-size ICO:
// one 6-byte header (count = entries), then one 16-byte directory entry per
// image, then the image data. The 256px frame is what electron-builder
// requires (it rejects ICONDIRs whose largest frame is < 256x256).
function pngToIco(pngs, sizes) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(pngs.length, 4); // image count
  const directory = Buffer.alloc(16 * pngs.length);
  let dataOffset = 6 + 16 * pngs.length;
  pngs.forEach((png, i) => {
    const size = sizes[i];
    const o = 16 * i;
    directory.writeUInt8(size >= 256 ? 0 : size, o); // width (0 = 256)
    directory.writeUInt8(size >= 256 ? 0 : size, o + 1); // height
    directory.writeUInt8(0, o + 2); // palette
    directory.writeUInt8(0, o + 3); // reserved
    directory.writeUInt16LE(1, o + 4); // color planes
    directory.writeUInt16LE(32, o + 6); // bits per pixel
    directory.writeUInt32LE(png.length, o + 8); // data size
    directory.writeUInt32LE(dataOffset, o + 12); // data offset
    dataOffset += png.length;
  });
  return Buffer.concat([header, directory, ...pngs]);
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
      `<body style="margin:0"><canvas id="c" width="256" height="256"></canvas><img id="i" src="${svgDataUrl}" width="256" height="256"></body>`
    ));
    // Draw the loaded SVG raster onto the canvas and read the pixels back via
    // toDataURL — deterministic, unlike capturePage which can race the first
    // paint and return a tiny/blank image.
    const pngDataUrl = await win.webContents.executeJavaScript(
      `(() => {
        const img = document.getElementById('i');
        if (!img.complete || img.naturalWidth === 0) throw new Error('svg did not load');
        const c = document.getElementById('c');
        const ctx = c.getContext('2d');
        ctx.drawImage(img, 0, 0, 256, 256);
        return c.toDataURL('image/png');
      })()`
    );
    const img = nativeImage.createFromDataURL(pngDataUrl);
    if (img.getSize().width !== 256) {
      throw new Error(`expected 256px raster, got ${JSON.stringify(img.getSize())}`);
    }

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
    const pngs = sizes.map((s) => {
      const png = nativeImage.createFromBuffer(png256).resize({ width: s, height: s }).toPNG();
      const w = nativeImage.createFromBuffer(png).getSize().width;
      if (w !== s) throw new Error(`resize produced ${w}px, expected ${s}px`);
      return png;
    });
    fs.writeFileSync(path.join(outDir, 'icon.ico'), pngToIco(pngs, sizes));
    console.log('icon written:', path.join(outDir, 'icon.ico'));
    win.destroy();
  } finally {
    app.quit();
  }
});
