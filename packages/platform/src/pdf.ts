import { inflateSync } from "node:zlib";
// Bound decompression independently of the size of the compressed attachment.
const maxObjectStreamBytes = 20 * 1024 * 1024;

// Keep only top-level dictionary entries. Strings, comments and nested dictionaries
// can contain arbitrary text, including /Count, /Pages and even "endobj".
function dictionary(source: string, start: number) {
  if (!source.startsWith("<<", start)) return;
  const tokens = /<<|>>|\[\s*\/FlateDecode\s*\]|\[|\]|%[^\r\n]*|<[^<>]*>|\(|[^<>()%\[\]]+|./gy;
  tokens.lastIndex = start + 2;
  let depth = 1, body = "";
  for (let token; (token = tokens.exec(source));) {
    const value = token[0];
    if (value === ">>" || value === "]") {
      if (!--depth) return { body, end: tokens.lastIndex };
    } else if (value === "<<" || value === "[") {
      depth++;
    } else if (value === "(") {
      let nested = 1, i = tokens.lastIndex;
      while (nested && i < source.length) {
        const c = source[i++];
        if (c === "\\") i++;
        else if (c === "(") nested++;
        else if (c === ")") nested--;
      }
      tokens.lastIndex = i;
    } else if (depth === 1 && !value.startsWith("%") && !value.startsWith("<")) {
      body += value;
      continue;
    }
    if (depth === 1) body += " ";
  }
}

const ref = (dict: string, key: string) => new RegExp("/" + key + "\\s+(\\d+\\s+\\d+)\\s+R\\b").exec(dict)?.[1]?.replace(/\s+/, " ");
const integer = (dict: string, key: string) => {
  const match = new RegExp("/" + key + "\\s+(\\d+)(?=[\\s/\\[\\]]|$)(?!\\s+\\d+\\s+R\\b)").exec(dict);
  return match ? Number(match[1]) : NaN;
};

/** Resolve the catalog's page tree across incremental updates and Flate object streams. */
export function pdfPageCount(bytes: Uint8Array): number | undefined {
  const decoder = new TextDecoder("latin1");
  const pdf = decoder.decode(bytes);
  const objects = new Map<string, string>();
  const trailers = new Map<number, string>();
  const headers = /\b(\d+)\s+(\d+)\s+obj\b\s*|\b(xref|trailer)\b\s*/g;
  let lastXref = -1, root: string | undefined, inflated = 0;
  for (let match; (match = headers.exec(pdf));) {
    if (match[3] === "xref") { lastXref = match.index; continue; }
    const dict = dictionary(pdf, headers.lastIndex);
    if (!dict) {
      if (!match[3]) {
        objects.delete(match[1] + " " + match[2]);
        const end = pdf.indexOf("endobj", headers.lastIndex);
        if (end < 0) return;
        headers.lastIndex = end + 6;
      }
      continue;
    }
    headers.lastIndex = dict.end;
    const body = dict.body;
    if (match[3] === "trailer" || /\/Type\s*\/XRef\b/.test(body)) {
      trailers.set(match[3] ? lastXref : match.index, body);
      root = ref(body, "Root") ?? root;
      if (/\/Encrypt\b/.test(body)) return;
    }
    if (match[3]) continue;
    objects.set(match[1] + " " + match[2], body);
    const stream = /\s*stream(?:\r\n|\n|\r)/y;
    stream.lastIndex = dict.end;
    if (!stream.test(pdf)) continue;
    const start = stream.lastIndex, length = integer(body, "Length");
    const end = Number.isSafeInteger(length) ? start + length : pdf.indexOf("endstream", start);
    if (end < start || end > pdf.length) return;
    headers.lastIndex = end;
    if (!/\/Type\s*\/ObjStm\b/.test(body)) continue;
    let decoded = bytes.subarray(start, end);
    if (/\/Filter\b/.test(body)) {
      if (!/\/Filter\s*(?:\/FlateDecode\b|\[\s*\/FlateDecode\s*\])/.test(body)) return;
      if (inflated >= maxObjectStreamBytes) return;
      try { decoded = inflateSync(decoded, { maxOutputLength: maxObjectStreamBytes - inflated }); }
      catch { return; }
    }
    inflated += decoded.length;
    if (inflated > maxObjectStreamBytes) return;
    const packed = decoder.decode(decoded);
    const first = integer(body, "First"), n = integer(body, "N");
    if (!(first > 0 && first <= packed.length && n > 0)) return;
    const index = packed.slice(0, first).trim().split(/\s+/);
    if (index.length !== 2 * n || !index.every(s => /^\d+$/.test(s))) return;
    for (let i = 0; i < index.length; i += 2) {
      const at = first + Number(index[i + 1]);
      const end = i + 3 < index.length ? first + Number(index[i + 3]) : packed.length;
      if (at < first || at >= end || end > packed.length) return;
      const dict = dictionary(packed.slice(at, end).trimStart(), 0);
      objects.set(index[i] + " 0", dict?.body ?? "");
    }
  }
  // Linearized files can point forward to their main xref. Follow the trailer chain
  // in revision order when the newest trailer inherits its catalog.
  const at = pdf.lastIndexOf("startxref");
  let offset = Number(/^startxref\s+(\d+)/.exec(pdf.slice(at))?.[1]);
  const seen = new Set<number>();
  while (trailers.has(offset) && !seen.has(offset)) {
    seen.add(offset);
    const trailer = trailers.get(offset)!;
    root = ref(trailer, "Root");
    if (root) break;
    offset = integer(trailer, "Prev");
  }
  const trees = [...objects.values()].filter(body => /\/Type\s*\/Pages\b/.test(body) && !/\/Parent\b/.test(body));
  const tree = root ? objects.get(ref(objects.get(root) ?? "", "Pages") ?? "") : trees.length === 1 ? trees[0] : undefined;
  if (!tree || !/\/Type\s*\/Pages\b/.test(tree)) return;
  const count = integer(tree, "Count");
  return Number.isSafeInteger(count) && count > 0 ? count : undefined;
}
