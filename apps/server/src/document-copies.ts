import { relativePath } from "@terret/platform";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { checkAttachmentSize } from "@terret/protocol";
import type { Repos } from "@terret/store";

const managedCopy = /[\\/]\.terret-attachments[\\/][a-f\d]{64}\.[a-z\d]+$/i;

export function removeDocumentCopy(path: string): void {
  if (managedCopy.test(path) && existsSync(path) && relativePath(dirname(path), realpathSync(dirname(path))) === "") rmSync(path);
}

export function sessionDocumentCopies(repos: Repos, sessionId: string) {
  return {
    retain(path: string): (() => void) | undefined {
      if (!managedCopy.test(path) || !existsSync(path)) return undefined;
      return repos.sessions.retainDocumentCopy(sessionId, realpathSync(path), removeDocumentCopy, true);
    },
    copy(source: string, name: string, cwd: string): { path: string; release: () => void } {
      const dir = join(cwd, ".terret-attachments");
      mkdirSync(dir, { recursive: true });
      if (relativePath(dir, realpathSync(dir)) !== "") throw new Error("Attachment directory redirects elsewhere");
      // The folder sits in the person's project. Keep its copies out of Git without touching their own ignore files.
      const ignore = join(dir, ".gitignore");
      if (!existsSync(ignore)) writeFileSync(ignore, "*\n", { flag: "wx" });
      const bytes = readFileSync(source);
      checkAttachmentSize(name, bytes.length);
      const hash = createHash("sha256").update(bytes).digest("hex");
      const copy = join(dir, hash + (extname(name).toLowerCase() || ".txt"));
      const exists = existsSync(copy);
      if (exists && (relativePath(copy, realpathSync(copy)) || statSync(copy).size !== bytes.length || !readFileSync(copy).equals(bytes))) {
        throw new Error("Attachment copy changed");
      }
      const release = repos.sessions.retainDocumentCopy(sessionId, copy, removeDocumentCopy)!;
      try {
        if (!exists) writeFileSync(copy, bytes, { flag: "wx" });
      } catch (err) {
        release();
        throw err;
      }
      return { path: copy, release };
    },
  };
}
