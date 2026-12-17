import { killProcessTree } from "./executables.ts";

const roots = new Set<number>();
process.on("message", ({ pid, running }: { pid: number; running: boolean }) => {
  if (running) roots.add(pid);
  else roots.delete(pid);
});

// Windows closes the IPC pipe even when the server cannot run exit handlers.
process.once("disconnect", () => {
  for (const pid of roots) killProcessTree(pid);
});
