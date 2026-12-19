import { useLayoutEffect } from "react";
import { harnessBranding } from "../harness-presentation.ts";
import { useConnection } from "../state/connection.ts";

// Only pass a fixed-size alpha mask into the page. Artwork and asset URLs stay in the renderer.
async function logoMask(mark: (typeof harnessBranding)[string]["mark"]) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 28;
  const ctx = canvas.getContext("2d")!;
  if ("src" in mark) {
    const image = new Image();
    image.src = mark.src;
    await image.decode();
    ctx.drawImage(image, 0, 0, 28, 28);
  } else {
    const [x, y, w, h] = mark.viewBox.split(" ").map(Number) as [number, number, number, number];
    const scale = 28 / Math.max(w, h);
    ctx.translate(14, 14);
    ctx.scale(scale, scale);
    ctx.translate(-x - w / 2, -y - h / 2);
    ctx.fill(new Path2D(mark.d), mark.fillRule);
    if (mark.inner) {
      ctx.globalAlpha = 0.4;
      ctx.fill(new Path2D(mark.inner));
    }
  }
  return Array.from(ctx.getImageData(0, 0, 28, 28).data).filter((_, i) => i % 4 === 3);
}

export function useBrowserPointer(sessionId: string, harness?: string, name?: string) {
  const dynamic = useConnection(s => s.settings?.appearance.dynamic);
  useLayoutEffect(() => {
    if (!harness || !name) return;
    const brand = Object.hasOwn(harnessBranding, harness) ? harnessBranding[harness] : undefined;
    const root = document.documentElement;
    let disposed = false;
    let logo: number[] | undefined;
    function update() {
      const colors = dynamic && brand ? brand[root.dataset.theme === "dark" ? "dark" : "light"] : undefined;
      const css = getComputedStyle(root);
      const token = (key: string) => css.getPropertyValue(key).trim();
      const pointer = { name: name!.slice(0, 80), logo, outline: token("--label"),
        accent: colors?.accent ?? token("--accent"), contrast: colors?.buttonText ?? token("--accent-contrast") };
      void window.terret.browser(sessionId, { type: "appearance", pointer }).catch(() => {});
    }
    const observer = new MutationObserver(update);
    observer.observe(root, { attributes: true, attributeFilter: ["data-theme", "data-palette", "style"] });
    update();
    if (brand) void logoMask(brand.mark).then(mask => {
      logo = mask;
      if (!disposed) update();
    }).catch(() => {});
    return () => { disposed = true; observer.disconnect(); };
  }, [sessionId, harness, name, dynamic]);
}
