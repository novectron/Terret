type PageOptions = { limit: number; offset: number };

export async function* offsetPages<T>(read: (page: PageOptions) => Promise<T[]>, id: (row: T) => string): AsyncGenerator<T[]> {
  const limit = 100;
  const seen = new Set<string>();
  for (let offset = 0; ; offset += limit) {
    const rows = await read({ limit, offset });
    // Native sessions can change order if another conversation writes during a scan.
    const fresh = rows.filter(row => {
      const key = id(row);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (fresh.length) yield fresh;
    if (rows.length < limit) return;
  }
}
