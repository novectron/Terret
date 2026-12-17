import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it.each([
  { name: "installerSidebar", width: 164, height: 314, ringY: 127 },
  { name: "installerHeader", width: 150, height: 57, ringY: 16 },
])("$name ships as a bottom-up 24-bit BMP", ({ name, width, height, ringY }) => {
  const bmp = readFileSync(new URL(`../build/${name}.bmp`, import.meta.url));
  const offset = bmp.readUInt32LE(10);
  const stride = Math.ceil(width * 3 / 4) * 4;
  expect(bmp.toString("ascii", 0, 2)).toBe("BM");
  expect(bmp.readInt32LE(18)).toBe(width);
  expect(bmp.readInt32LE(22)).toBe(height);
  expect(bmp.readUInt16LE(28)).toBe(24);
  expect(bmp.readUInt32LE(34)).toBe(stride * height);
  expect(bmp.readUInt32LE(2)).toBe(bmp.length);
  expect(bmp.length).toBe(offset + stride * height);

  // The SVG's cyan ring and blue base land on opposite file rows.
  const centerBgr = (fileRow: number) => {
    const start = offset + fileRow * stride + (width / 2) * 3;
    return bmp.toString("hex", start, start + 3);
  };
  expect(centerBgr(height - 1 - ringY)).toBe("ffde65");
  expect(centerBgr(ringY)).toBe("d9aa2c");
});
