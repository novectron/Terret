import { CircleAlert } from "lucide-react";
import type { ReactNode } from "react";

/** Past failures in the transcript shouldn't be announced again when opening a chat. */
export function ChatError({ children, action, historical }: { children: ReactNode; action?: ReactNode; historical?: boolean }) {
  return <div className="chat-error form-group" role={historical ? undefined : "alert"}>
    <CircleAlert size={16} aria-hidden="true" />
    <span className="selectable">{children}</span>
    {action}
  </div>;
}
