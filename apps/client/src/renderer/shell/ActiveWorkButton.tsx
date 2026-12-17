import { Activity } from "lucide-react";
import { useState } from "react";
import { IconButton } from "../ui/primitives.tsx";
import { WorkSheet } from "./WorkSheet.tsx";

export function ActiveWorkButton() {
  const [open, setOpen] = useState(false);
  return <>
    <IconButton icon={Activity} label="Active work" onClick={() => setOpen(true)} />
    {open && <WorkSheet close={() => setOpen(false)} />}
  </>;
}
