import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { SoundField } from "../src/renderer/shell/DesktopPreferences.tsx";

const testButton = vi.hoisted(() => vi.fn());
vi.mock("../src/renderer/ui/primitives.tsx", async importOriginal => ({
  ...await importOriginal<object>(),
  Button: (props: { children: string; disabled: boolean; onClick(): void }) => { testButton(props); return null; },
}));

afterEach(() => vi.unstubAllGlobals());

it("previews the selected tone with Test in Settings", () => {
  const start = vi.fn(), stop = vi.fn();
  const envelope = { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() };
  vi.stubGlobal("AudioContext", class {
    currentTime = 0;
    createOscillator() { return { frequency: envelope, connect: vi.fn(), start, stop }; }
    createGain() { return { gain: envelope, connect: vi.fn() }; }
  });
  const native = vi.fn();
  vi.stubGlobal("window", { terret: { testNotificationSound: native } });
  const render = (value: "bell" | "off" | "system") => {
    renderToStaticMarkup(createElement(SoundField, { value, onChange: vi.fn() }));
    return testButton.mock.lastCall![0];
  };
  expect(render("off").disabled).toBe(true);
  render("system").onClick();
  expect(native).toHaveBeenCalledExactlyOnceWith();
  expect(start).not.toHaveBeenCalled();
  render("bell").onClick();
  expect(start).toHaveBeenCalledTimes(1);
  expect(stop).toHaveBeenCalledWith(0.33);
});
