export function errorText(error: unknown) {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/^(?:Error(?: invoking remote method '[^']+')?:\s*)+/, "");
}
