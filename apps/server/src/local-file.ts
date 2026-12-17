import { open } from "node:fs/promises";

export function validWindowsFileName(path: string) {
  const name = path.replaceAll("\\", "/");
  return !!name && !/[\x00-\x1f]/.test(name) && !/^\/\/[?.]\//.test(name) &&
    !name.replace(/^[a-z]:\//i, "").includes(":") &&
    !/(?:^|\/)(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|\/|$)/i.test(name);
}

type FileIdentity = { dev: bigint; ino: bigint; size: bigint };

export async function readBoundedFile(path: string, before: FileIdentity, changed: string, size: (info: FileIdentity) => number, exact: boolean) {
  const file = await open(path, "r");
  try {
    const info = await file.stat({ bigint: true });
    if (info.dev !== before.dev || info.ino !== before.ino) throw new Error(changed);
    const expected = size(info);
    const bytes = Buffer.alloc(expected + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > expected || exact && length !== expected) throw new Error(changed);
    return bytes.subarray(0, length);
  } finally { await file.close(); }
}
