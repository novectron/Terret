export function BaseBranchPicker({ refs, value, onChange, disabled, id }: { refs: string[]; value: string; onChange(value: string): void; disabled?: boolean; id?: string }) {
  return <select id={id} value={value} disabled={disabled} onChange={e => onChange(e.target.value)}>
    {value && !refs.includes(value) && <option value={value} disabled>Branch no longer exists</option>}
    {(["refs/heads/", "refs/remotes/"] as const).map(prefix => <optgroup key={prefix}
      label={prefix === "refs/heads/" ? "Local branches" : "Remote branches"}>
      {refs.filter(ref => ref.startsWith(prefix)).map(ref => <option key={ref} value={ref}>{ref.slice(prefix.length)}</option>)}
    </optgroup>)}
  </select>;
}
