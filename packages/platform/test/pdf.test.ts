import { deflateSync } from "node:zlib";
import { expect, it } from "vitest";
import { pdfPageCount } from "../src/pdf.ts";

it("uses the current catalog and inherits /Root through /Prev in incremental PDFs", () => {
  const initial = "%PDF-1.7\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n" +
    "2 0 obj << /Type /Pages /Count 3 >> endobj\n";
  const xref = initial.length;
  const revision = initial + `xref\n0 1\n0000000000 65535 f\ntrailer << /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n` +
    "1 0 obj << /Type /Catalog /Pages 3 0 R >> endobj\n" +
    "3 0 obj << /Type /Pages /Private << /Count 1 >> /Kids [4 0 R] /Count 250 >> endobj\n";
  const pdf = revision + `xref\n1 0\ntrailer << /Prev ${xref} >>\nstartxref\n${revision.length}\n%%EOF`;
  expect(pdfPageCount(Buffer.from(pdf))).toBe(250);
});

it("counts a linearized file with a forward /Prev and a Flate-compressed page tree", () => {
  const catalog = "<< /Type /Catalog /Pages 2 0 R >> ";
  const header = `1 0 2 ${catalog.length} `;
  const packed = deflateSync(Buffer.from(header + catalog + "<< /Type /Pages /Count 149 >>"));
  const lead = "%PDF-1.7\n9 0 obj << /Linearized 1 /N 149 >> endobj\n";
  const prefix = lead + "xref\n0 0\ntrailer << /Prev 000000 >>\n" +
    `8 0 obj << /Type /ObjStm /N 2 /First ${header.length} /Length ${packed.length} /Filter [/FlateDecode] >>\nstream\n`;
  const objects = Buffer.concat([Buffer.from(prefix), packed, Buffer.from("\nendstream\nendobj\n")]);
  objects.write(String(objects.length).padStart(6, "0"), prefix.indexOf("000000"));
  const tail = `xref\n0 0\ntrailer << /Root 1 0 R >>\nstartxref\n${lead.length}\n%%EOF`;
  expect(pdfPageCount(Buffer.concat([objects, Buffer.from(tail)]))).toBe(149);
});

it("leaves unreadable, ambiguous and encrypted page trees unknown", () => {
  const tree = "1 0 obj << /Type /Pages /Count 50 >> endobj\n";
  for (const pdf of ["%PDF-1.7", tree + tree.replace("1 0 obj", "2 0 obj"),
    tree + "trailer << /Encrypt 2 0 R >>", tree.replace("/Count 50", "/Count 5 0 R")]) {
    expect(pdfPageCount(Buffer.from(pdf))).toBeUndefined();
  }
});
