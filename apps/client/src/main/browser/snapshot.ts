import type { BrowserOperation } from "@terret/protocol";
import { cleanText } from "./policy.ts";

type Search = Extract<BrowserOperation, { op: "find" }>["args"];
export type NodeInfo = { backendDOMNodeId?: number; ignored?: boolean; role?: { value: string }; name?: { value: string };
  properties?: { name: string; value: { value: unknown } }[] };
export type Ref = { id: number; role: string; name: string };

const interactive = new Set(["button", "link", "textbox", "searchbox", "checkbox", "radio", "combobox", "option",
  "switch", "menuitem", "tab", "slider", "listbox", "spinbutton", "treeitem"]);

function matches(role: string, name: string, search: Search) {
  const label = name.toLowerCase();
  const test = (value: string, term: string) => search.exact ? value === term.toLowerCase() : value.includes(term.toLowerCase());
  if (search.role && role.toLowerCase() !== search.role.toLowerCase()) return false;
  if (search.label && !test(label, search.label)) return false;
  return !search.query || test(label, search.query) || test(role.toLowerCase(), search.query);
}

export function snapshot(nodes: NodeInfo[], refs: Map<string, Ref>, search?: Search) {
  refs.clear();
  const lines: string[] = [];
  const prefix = crypto.randomUUID().slice(0, 10);
  for (const node of nodes) {
    const role = node.role?.value === "RootWebArea" ? "title" : node.role?.value ?? "", name = node.name?.value ?? "";
    if (node.ignored || !node.backendDOMNodeId || !name && !interactive.has(role)) continue;
    if (["generic", "InlineTextBox", "none"].includes(role)) continue;
    const label = cleanText(name);
    if (search && !matches(role, label, search)) continue;
    let ref = "";
    if (interactive.has(role)) {
      ref = prefix + "-" + refs.size;
      refs.set(ref, { id: node.backendDOMNodeId, role, name });
    }
    const disabled = node.properties?.some(p => p.name === "disabled" && p.value.value);
    lines.push([ref, role, label, disabled ? "disabled" : ""].filter(Boolean).join(" "));
    if (lines.length === 250) break;
  }
  return search && !lines.length ? "No matches." : ("Untrusted page content\n" + lines.join("\n")).slice(0, 30000);
}
