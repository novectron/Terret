// The SDK can use different API hosts and context windows. Use the smaller request budgets.
export const claudeDocumentLimits = {
  maxBytes: 32_000_000, maxPages: 100,
  tooLarge: "These attachments are too large together. Choose smaller files or start a new session (32 MB including encoding).",
  tooManyPages: "These PDFs exceed 100 pages together. Choose a smaller PDF or start a new session.",
  unknownPreviousPages: "Claude could not count the pages in an earlier PDF. Start a new session to attach another PDF.",
  unknownPages: "Claude could not count the pages in {name}. Export a new PDF or choose another file.",
};

export function checkClaudeDocumentLimits(bytes: number, pages: number) {
  const { maxBytes, maxPages, tooLarge, tooManyPages, unknownPreviousPages } = claudeDocumentLimits;
  if (bytes >= maxBytes) throw new Error(tooLarge);
  if (!Number.isFinite(pages)) throw new Error(unknownPreviousPages);
  if (pages > maxPages) throw new Error(tooManyPages);
}

export function unknownPdfPages(name: string) {
  return new Error(claudeDocumentLimits.unknownPages.replace("{name}", () => name));
}
