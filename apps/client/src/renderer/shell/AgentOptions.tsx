import type { SessionOptionDescriptor, SessionSettings } from "@terret/protocol";
import { ChevronDown, SlidersHorizontal } from "lucide-react";
import { Button, FormRow, Switch } from "../ui/primitives.tsx";
import { Popover } from "../ui/Popover.tsx";

type Props = {
  options: SessionOptionDescriptor[];
  values: SessionSettings["adapterOptions"];
  change(patch: Partial<SessionSettings>): void;
};

export function AgentOptionFields({ options, values, change }: Props) {
  return <div className="form-group">{options.map(option => {
    const current = values?.[option.id];
    const apply = (value: string | boolean) => change({ adapterOptions: { [option.id]: value } });
    return <FormRow key={option.id} label={option.label} help={option.description}>
      {option.control === "boolean"
        ? <Switch checked={current === true}
          onChange={e => apply(e.target.checked)} />
        : <select value={typeof current === "string" ? current : ""} onChange={e => apply(e.target.value)}>
          {!option.choices.some(c => c.id === current) && <option value="" disabled>Choose…</option>}
          {option.choices.map(c => <option key={c.id} value={c.id}>{c.label}</option>)}
        </select>}
    </FormRow>;
  })}</div>;
}

export function AgentOptions(props: Props) {
  return <Popover width={350} trigger={({ open, toggle }) =>
    <Button aria-haspopup="dialog" aria-expanded={open} aria-label="Agent options" title="Agent options" onClick={toggle}>
      <SlidersHorizontal size={15} /><ChevronDown size={12} />
    </Button>}>
    {() => <div role="dialog" aria-label="Agent options"><AgentOptionFields {...props} /></div>}
  </Popover>;
}
