import { expect, it, vi } from "vitest";
import { trayHost } from "../src/main/tray-host.ts";
import { ensureServer, prepareServerUpdate } from "../src/main/server-launcher.ts";

const mock = vi.hoisted(() => ({ stopping: () => {}, destroy: vi.fn() }));
vi.mock("../src/main/desktop-log.ts", () => ({ log: vi.fn() }));
vi.mock("../src/main/paths.ts", () => ({ dataDir: () => "", serverScript: () => "" }));
vi.mock("../src/main/server-launcher.ts", () => ({
  ensureServer: vi.fn(async () => ({ pid: 1 })), matchesBuild: () => true, prepareServerUpdate: vi.fn(),
}));
vi.mock("../src/main/tray-activity.ts", () => ({ watchActivity: async () => {} }));
vi.mock("../src/main/tray.ts", () => ({
  DesktopTray: class { destroy = mock.destroy; update() {} },
}));
vi.mock("@terret/client-sdk", () => ({
  TerretClient: class {
    connect = async () => ({ settings: { server: {} } });
    request = async () => [];
    on(name: string, cb: () => void) { if (name === "server.stopping") mock.stopping = cb; }
    onState() {}
    close() {}
  },
}));

it("suspends reconnect and quit until the installer is authorized, then restores attachment on a launch failure", async () => {
  const exit = vi.fn(), event = { preventDefault: vi.fn() };
  const tray = trayHost(vi.fn(), () => false, () => true, exit, vi.fn());
  await tray.getEndpoint();
  vi.mocked(prepareServerUpdate).mockResolvedValueOnce({ accepted: false, turns: 0, terminals: 2, teams: 1 });
  await tray.prepareForUpdate(false);
  await tray.getEndpoint();
  expect(mock.destroy).not.toHaveBeenCalled();
  const wait = Promise.withResolvers<{ accepted: true }>();
  vi.mocked(prepareServerUpdate).mockReturnValueOnce(wait.promise);
  const preparing = tray.prepareForUpdate(true);
  mock.stopping();
  tray.beforeQuit(event);
  expect(event.preventDefault).toHaveBeenCalledOnce();
  expect(exit).not.toHaveBeenCalled();
  await expect(tray.getEndpoint()).rejects.toThrow(/preparing/);
  wait.resolve({ accepted: true });
  await preparing;
  expect(mock.destroy).toHaveBeenCalledOnce();
  tray.allowUpdateQuit();
  tray.beforeQuit(event);
  expect(event.preventDefault).toHaveBeenCalledOnce();
  tray.cancelUpdate();
  await tray.getEndpoint();
  expect(ensureServer).toHaveBeenCalledTimes(2);
});
