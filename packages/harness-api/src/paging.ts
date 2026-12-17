type Page<T> = { data: T[]; nextCursor: string | null };

export async function* cursorPages<T>(read: (cursor: string | null) => Promise<Page<T>>): AsyncGenerator<T[]> {
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    const page = await read(cursor);
    cursor = page.nextCursor;
    if (cursor !== null && seen.has(cursor)) {
      throw new Error("CLI repeated a pagination cursor");
    }
    if (cursor !== null) seen.add(cursor);
    yield page.data;
  } while (cursor !== null);
}

export async function collectPages<T>(pages: AsyncIterable<T[]>) {
  const rows: T[] = [];
  for await (const page of pages) rows.push(...page);
  return rows;
}
