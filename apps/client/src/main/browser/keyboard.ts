// An unfocused native view drops key events. Keep the action inside the focused
// page element, without moving keyboard focus away from the desktop editor.
export function backgroundKey(this: HTMLElement, code: string) {
  if (document.activeElement !== this) return false;
  const key = code === "Space" ? " " : code;
  const init = { key, code, bubbles: true, cancelable: true, composed: true };
  const dispatch = (type: string) => this.dispatchEvent(new KeyboardEvent(type, init));
  const proceed = dispatch("keydown");
  if (proceed && document.activeElement === this) {
    if (code === "Enter" && dispatch("keypress") && this.isConnected && document.activeElement === this) {
      if (this instanceof HTMLInputElement && this.form) this.form.requestSubmit();
      else if (this.matches("button,a[href],input[type=submit]")) this.click();
      else if (this instanceof HTMLTextAreaElement) document.execCommand("insertText", false, "\n");
    } else if (code === "Space" && this.matches("button,input[type=checkbox],input[type=radio]")) this.click();
    else if (code === "Space" && this.matches("input,textarea")) document.execCommand("insertText", false, " ");
    else if (code === "Tab") {
      const candidates = Array.from(document.querySelectorAll<HTMLElement>("a[href],button,input,select,textarea,[tabindex]"))
        .filter(el => el.tabIndex >= 0 && !el.matches(":disabled") && el.getClientRects().length);
      candidates[(candidates.indexOf(this) + 1) % candidates.length]?.focus();
    } else if (this instanceof HTMLInputElement || this instanceof HTMLTextAreaElement) {
      if (code === "ArrowLeft" || code === "ArrowRight") {
        const position = code === "ArrowLeft" ? this.selectionStart : this.selectionEnd;
        if (position !== null) {
          const next = Math.max(0, position + (code === "ArrowLeft" ? -1 : 1));
          this.setSelectionRange(next, next);
        }
      }
    }
  }
  dispatch("keyup");
  return true;
}
