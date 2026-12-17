import { SettingInput } from "./SettingsFields.tsx";
import { useRequest } from "../state/use-request.ts";
import type { ResultOf, Settings } from "@terret/protocol";
import { useState } from "react";
import { useConnection } from "../state/connection.ts";
import { FormRow, Switch } from "../ui/primitives.tsx";

export function EditorSettings({ value, onPath, onPrefer, onOptions }: {
  value: Settings["editor"]; onPath(path: string): Promise<boolean>; onPrefer(label: string): void;
  onOptions(patch: Pick<NonNullable<Settings["editor"]>, "vim" | "external">): void;
}) {
  const client = useConnection(s => s.client);
  const [editors, setEditors] = useState<ResultOf<"editors.list">>([]);
  const [error, setError] = useState("");
  useRequest([client], () => client ? client.request("editors.list", {}) : undefined,
    setEditors, setError);
  return <><h3 className="form-group-title">Editor</h3><div className="form-group">
    <FormRow label="Preferred editor"><select aria-label="Preferred editor" value={value?.preferred ?? ""} onChange={e => onPrefer(e.target.value)}>
      <option value="">Automatic</option>
      {/* Only installed editors, plus a saved choice that is no longer found so the setting never changes silently. */}
      {editors.filter(e => e.path || e.label === value?.preferred).map(e =>
        <option key={e.label} value={e.label}>{e.label}{e.path ? "" : " · Not found"}</option>)}
    </select></FormRow>
    <FormRow label="Executable path" help="Enter an executable for a custom installation.">
      <SettingInput className="settings-name" aria-label="Editor executable path" placeholder="Find automatically" key={value?.preferred} value={value?.executable ?? ""}
        save={onPath} />
    </FormRow>
    <FormRow label="Vim keys in composer" help="Press Esc for Normal mode and i to return to Insert.">
      <Switch aria-label="Vim keys in composer"
        checked={value?.vim ?? false} onChange={e => onOptions({ vim: e.target.checked })} />
    </FormRow>
    <FormRow label="External draft editor" help="Open a draft from the composer’s Add menu, then save and close its file to return. Automatic uses the editor your shell names in VISUAL or EDITOR, if any, and otherwise your preferred editor.">
      <select aria-label="External draft editor" value={value?.external ?? "automatic"} onChange={e => {
        const external = e.target.value;
        if (external === "automatic" || external === "preferred" || external === "off") onOptions({ external });
      }}>
        <option value="automatic">Automatic</option>
        <option value="preferred">Preferred editor</option>
        <option value="off">Off</option>
      </select>
    </FormRow>
    {error && <p role="alert" className="sheet-error">{error}</p>}
  </div></>;
}
