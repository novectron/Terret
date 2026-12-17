// From the repo root: node_modules/electron/dist/electron.exe apps/client/scripts/render-icons.mjs
import { app, BrowserWindow, nativeImage } from "electron";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const assets = join(import.meta.dirname, "../build/icon");
const log = message => appendFileSync(join(assets, "render-icons.log"), message + "\n");

// Render each SVG at the target resolution, independent of the display's DPI.
async function rasterize(source, size, width = size, height = size, background) {
  const svg = source.replace("<svg ", `<svg width="${size}" height="${size}" `);
  const image = new Image();
  image.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (background) {
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, width, height);
  }
  ctx.drawImage(image, (width - size) / 2, (height - size) / 2);
  return canvas.toDataURL("image/png").split(",")[1];
}

// NSIS expects bottom-up BGR rows aligned to four bytes. Electron supplies top-down BGRA.
function bitmap(png) {
  const image = nativeImage.createFromBuffer(png);
  const { width, height } = image.getSize();
  const pixels = image.toBitmap();
  const stride = Math.ceil(width * 3 / 4) * 4;
  const rows = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    let source = y * width * 4;
    let target = (height - 1 - y) * stride;
    for (let x = 0; x < width; x++) {
      pixels.copy(rows, target, source, source + 3);
      source += 4;
      target += 3;
    }
  }
  const header = Buffer.alloc(54);
  header.write("BM");
  header.writeUInt32LE(header.length + rows.length, 2);
  header.writeUInt32LE(header.length, 10);
  header.writeUInt32LE(40, 14);
  header.writeInt32LE(width, 18);
  header.writeInt32LE(height, 22);
  header.writeUInt16LE(1, 26);
  header.writeUInt16LE(24, 28);
  header.writeUInt32LE(rows.length, 34);
  header.writeInt32LE(3780, 38); // 96 dpi in pixels per meter
  header.writeInt32LE(3780, 42);
  return Buffer.concat([header, rows]);
}

async function render() {
  await app.whenReady();
  const win = new BrowserWindow({ show: false, webPreferences: { partition: "render-icons", sandbox: true } });
  try {
    await win.loadURL("about:blank");
    const appSource = JSON.stringify(readFileSync(join(assets, "app.svg"), "utf8"));
    for (const [name, size, width, height, background] of [
      ["installerSidebar", 96, 164, 314, "#16171b"],
      ["installerHeader", 40, 150, 57, "#ffffff"],
    ]) {
      const data = await win.webContents.executeJavaScript(
        `(${rasterize})(${appSource}, ${size}, ${width}, ${height}, ${JSON.stringify(background)})`);
      writeFileSync(join(assets, "..", name + ".bmp"), bitmap(Buffer.from(data, "base64")));
      log("Rendered " + name);
    }
  } finally {
    win.destroy();
  }
}

render().then(() => app.quit(), error => {
  try { log(error.stack ?? String(error)); } finally { app.exit(1); }
});
