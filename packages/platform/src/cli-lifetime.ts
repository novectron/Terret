import { fork, type ChildProcess } from "node:child_process";

function startWatcher() {
  const source = import.meta.url.endsWith(".ts");
  const worker = fork(new URL(source ? "./cli-worker.ts" : "./cli-worker.mjs", import.meta.url), {
    execArgv: source ? ["--experimental-strip-types"] : [],
    detached: true, windowsHide: true, stdio: "ignore",
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  worker.unref();
  worker.channel?.unref();
  worker.on("error", error => process.emitWarning(error));
  worker.once("exit", () => { watcher = undefined; });
  return worker;
}

let watcher: ChildProcess | undefined;

/** Track only harness roots. Terminal workers must outlive a server restart. */
export function trackCli(child: ChildProcess) {
  if (process.platform !== "win32") return;
  child.once("spawn", () => {
    const worker = watcher ??= startWatcher();
    const pid = child.pid!;
    worker.send({ pid, running: true });
    child.once("exit", () => worker.send({ pid, running: false }));
  });
}
