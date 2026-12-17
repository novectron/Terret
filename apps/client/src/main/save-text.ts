import { writeFile } from "node:fs/promises";

/** The native dialog chooses the destination. Conversation exports require a new file. */
export async function saveText(content: string, extension: "md" | "txt" | "html", choose: () => Promise<{ canceled: boolean; filePath?: string }>, exclusive = false) {
  if (typeof content !== "string") throw new Error("Expected text");
  const { canceled, filePath } = await choose();
  if (canceled || !filePath) return false;
  if (!filePath.toLowerCase().endsWith("." + extension)) throw new Error(`Choose a file with the .${extension} extension.`);
  try { await writeFile(filePath, content, { encoding: "utf8", flag: exclusive ? "wx" : "w" }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("That file already exists. Choose a new filename.");
    throw error;
  }
  return true;
}
