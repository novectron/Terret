import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { openNativeConsole } from "../src/native-console.ts";

vi.mock("node:child_process", { spy: true });
vi.mock("@terret/platform", async importOriginal => ({
  ...await importOriginal<typeof import("@terret/platform")>(),
  refreshedPath: async () => "",
}));

it("uses a separate Windows console without routing input or output through Terret", async () => {
  const driver = Object.assign(new EventEmitter(), { unref: vi.fn() });
  const launch = vi.mocked(spawn).mockReturnValueOnce(driver as unknown as ReturnType<typeof spawn>);
  const cwd = "C:/Workspace with spaces";
  const command = ["C:/Native CLI/agent.exe", "auth", "login"];
  const opening = openNativeConsole(cwd, command);
  await vi.waitFor(() => expect(launch).toHaveBeenCalled());
  const [, args, options] = launch.mock.calls.at(-1)!;
  const script = Buffer.from((args as string[]).at(-1)!, "base64").toString("utf16le");
  expect(script).toContain("Start-Process -FilePath 'C:/Native CLI/agent.exe' -ArgumentList '\"auth\" \"login\"'");
  expect(script).toContain(" -WorkingDirectory 'C:/Workspace with spaces' -WindowStyle Normal -PassThru");
  expect(script).toContain("$p.WaitForExit()");
  expect(options).toMatchObject({ cwd, stdio: "ignore", windowsHide: true });
  expect(driver.unref).toHaveBeenCalledOnce();
  driver.emit("exit", 0);
  await expect(opening).resolves.toBeUndefined();
});
