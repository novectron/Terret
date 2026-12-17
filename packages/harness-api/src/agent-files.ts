import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { checkVersion, readVersionedText, writeVersionedText } from "./settings-json.ts";

export function agentPath(dir: string, filename: string, extension: string) {
  if (filename.length <= extension.length || !filename.toLowerCase().endsWith(extension) ||
      /[<>:"/\\|?*\x00-\x1f]/.test(filename) || /^(con|prn|aux|nul|(?:com|lpt)[1-9¹²³])(?:\.|$)/i.test(filename))
    throw new Error("Choose a valid filename in the agents folder.");
  return join(dir, filename);
}

export function readAgent(file: string) {
  const { source, version } = readVersionedText(file);
  return { text: source, version };
}

export function saveAgent(file: string, version: string, text: string | null, validate: (text: string) => void) {
  const current = readVersionedText(file);
  checkVersion(current.version, version);
  if (text === null) {
    if (version === "missing") throw new Error("This agent file no longer exists.");
    unlinkSync(file);
    return;
  }
  validate(text);
  writeVersionedText(file, current, text);
}

