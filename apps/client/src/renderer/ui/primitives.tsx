import type { LucideIcon } from "lucide-react";
import { createPortal } from "react-dom";
import { cloneElement, createContext, isValidElement, useContext, useId, useLayoutEffect, useRef, type ButtonHTMLAttributes, type ComponentPropsWithRef, type ReactNode } from "react";
import { moveControlFocus } from "./control-focus.ts";
import { closeOpenPopups, hasOpenPopup, popupReturnFocus } from "./open-popups.ts";

// A sheet that asks for a decision puts Cancel beside its default button.
/** The sheet's Cancel action, disabled while the sheet is busy. */
const SheetCancel = createContext<{ cancel: () => void; disabled: boolean } | null>(null);

type ButtonVariant = "plain" | "gray" | "filled" | "destructive";

export function Button({
  variant = "plain",
  className = "",
  ...rest
}: ComponentPropsWithRef<"button"> & { variant?: ButtonVariant }) {
  return <button type="button" className={`btn btn-${variant} ${className}`} {...rest} />;
}

export function Switch(props: Omit<ComponentPropsWithRef<"input">, "className" | "role" | "type">) {
  return <input type="checkbox" role="switch" {...props} className="settings-switch" />;
}

/** Square icon-only button. `label` is required: it becomes the tooltip and accessible name. */
export function IconButton({
  icon: Icon,
  children,
  round,
  strokeWidth = 1.75,
  label,
  shortcut,
  active,
  className = "",
  size = 16,
  small,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  ref?: React.Ref<HTMLButtonElement>;
  variant?: ButtonVariant;
  round?: boolean;
  strokeWidth?: number;
  label: string;
  shortcut?: string;
  active?: boolean;
  size?: number;
  small?: boolean;
} & ({ icon: LucideIcon; children?: never } | { children: ReactNode; icon?: never })) {
  return (
    <Button
      aria-label={label}
      aria-pressed={active}
      title={shortcut ? `${label} (${shortcut})` : label}
      className={`btn-icon ${round ? "btn-round" : ""} ${small ? "btn-small" : ""} ${active ? "is-active" : ""} ${className}`}
      {...rest}
    >
      {Icon ? <Icon size={size} strokeWidth={strokeWidth} /> : children}
    </Button>
  );
}

export function SegmentedControl<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  /** A badge counts what waits behind an option. It needs a description that says what it counts. */
  options: readonly { value: T; label: string; disabled?: boolean; badge?: number; description?: string }[];
  onChange: (v: T) => void;
  label: string;
}) {
  const tabStop = options.find(o => o.value === value && !o.disabled) ?? options.find(o => !o.disabled);
  return (
    <div className="segmented" role="radiogroup" aria-label={label} onKeyDown={e => moveControlFocus(e, '[role="radio"]', "both", true)}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          disabled={o.disabled}
          tabIndex={o === tabStop ? 0 : -1}
          aria-checked={o.value === value}
          aria-label={o.description}
          onClick={() => onChange(o.value)}
        >
          {o.label}{!!o.badge && <span className="segmented-badge">{o.badge}</span>}
        </button>
      ))}
    </div>
  );
}

/** Modal sheet. Esc or a click on the scrim closes it; focus moves inside on open. */
export function Sheet({
  title,
  onClose,
  closeLabel = "Done",
  confirm = false,
  size,
  busy = false,
  status,
  children,
}: {
  title: string;
  onClose: () => void;
  closeLabel?: string;
  confirm?: boolean;
  size?: "wide";
  /** Disables Cancel while the sheet's action runs. */
  busy?: boolean;
  status?: ReactNode;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const pressedScrim = useRef(false);
  const dismiss = () => { if (!busy) onClose(); };
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const previous = popupReturnFocus(document.activeElement as HTMLElement | null);
    closeOpenPopups();
    dialog.showModal();
    return () => {
      dialog.close();
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  return createPortal(
    <dialog className="sheet-scrim" ref={ref} aria-label={title}
      onCancel={event => {
        event.preventDefault();
        event.stopPropagation();
        if (hasOpenPopup(event.currentTarget)) closeOpenPopups();
        else dismiss();
      }}
      onMouseDown={(e) => { pressedScrim.current = e.target === e.currentTarget; }}
      onClick={(e) => { if (pressedScrim.current && e.target === e.currentTarget) dismiss(); }}
    >
      <div className="sheet" data-size={size} tabIndex={confirm ? undefined : -1}>
        <div className="sheet-top">
          <div className="sheet-header">
            <span>{title}</span>
            {!confirm && closeLabel && <Button variant="gray" disabled={busy} onClick={dismiss}>
              {closeLabel}
            </Button>}
          </div>
          {status}
        </div>
        <div className="sheet-body">
          <SheetCancel.Provider value={confirm ? { cancel: dismiss, disabled: busy } : null}>{children}</SheetCancel.Provider>
        </div>
      </div>
    </dialog>,
    document.body,
  );
}

/** Keep path components intact while allowing a long directory tree to wrap. */
export function PathText({ path }: { path: string }) {
  return <span title={path}>{path.match(/[^\\/]*[\\/]|[^\\/]+$/g)?.map((part, i) =>
    <span key={i} className="path-component">{part}</span>)}</span>;
}

type FieldProps = { id?: string; "aria-describedby"?: string };

export function FormRow({ label, htmlFor, help, stacked, children }: { label: ReactNode; htmlFor?: string; help?: string; stacked?: boolean; children: ReactNode }) {
  const id = useId();
  const control = isValidElement<FieldProps>(children) && ["input", "select", "textarea"].includes(String(children.type)) ? children : null;
  const fieldId = htmlFor ?? (control ? control.props.id ?? id : undefined);
  const helpId = help && fieldId ? id + "-help" : undefined;
  return (
    <div className={stacked ? "form-row form-row-stacked" : "form-row"}>
      <div>
        {fieldId ? <label className="form-label" htmlFor={fieldId}>{label}</label> : <div className="form-label">{label}</div>}
        {help && <div className="form-help" id={helpId}>{help}</div>}
      </div>
      {control ? cloneElement(control, { id: fieldId,
        "aria-describedby": [control.props["aria-describedby"], helpId].filter(Boolean).join(" ") || undefined,
      }) : children}
    </div>
  );
}

/** The button row at the foot of a sheet; adds Cancel first when the sheet was opened in confirm mode. */
export function SheetActions({ children }: { children: ReactNode }) {
  const cancel = useContext(SheetCancel);
  return <div className="sheet-actions">{cancel && <Button variant="gray" disabled={cancel.disabled} onClick={cancel.cancel}>Cancel</Button>}{children}</div>;
}

export function DestructiveSheet({ title, action, disabled, onClose, onConfirm, children }: {
  title: string; action: string; disabled?: boolean; onClose(): void; onConfirm(): void; children?: ReactNode;
}) {
  return <Sheet title={title} confirm onClose={onClose}>
    {children}
    <SheetActions><Button variant="destructive" disabled={disabled} onClick={() => {
      onConfirm();
      onClose();
    }}>{action}</Button></SheetActions>
  </Sheet>;
}
