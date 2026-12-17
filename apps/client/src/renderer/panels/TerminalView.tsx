import { errorText } from "../../shared/error-text.ts";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "../ui/primitives.tsx";
import { useConnection } from "../state/connection.ts";

/** xterm expects traditional CSS color syntax for transparent colors. */
function themeFromCss(host: HTMLElement) {
  const css = getComputedStyle(host);
  const v = (name: string) => css.getPropertyValue(name).trim();
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const context = canvas.getContext("2d")!;
  context.fillStyle = getComputedStyle(host, "::selection").backgroundColor;
  context.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data;
  return {
    background: v("--bg-window"),
    foreground: v("--label"),
    cursor: v("--label"),
    cursorAccent: v("--bg-window"),
    selectionBackground: "rgba(" + [r, g, b, a! / 255].join(",") + ")",
    black: v("--terminal-black"),
    brightBlack: v("--label-tertiary"),
    red: v("--red"),
    green: v("--green"),
    yellow: v("--amber"),
    blue: v("--blue"),
    white: v("--terminal-white"),
    brightWhite: v("--terminal-bright-white"),
  };
}

/**
 * One server-side terminal. Opening an existing key attaches to it and
 * repaints its scrollback, so terminals survive reloads and tab switches.
 */
export function TerminalView({ termKey, launchId, attachId, attachOnly, onAttach, cwd, command, onExit, active, focusOnOpen, onFocused, onSelection }: {
  termKey: string; launchId: string; cwd: string; command?: string[]; onExit?(code: number): void; active: boolean; focusOnOpen: boolean; onFocused(): void; onSelection(text: string): void;
  attachOnly?: boolean; attachId?: string; onAttach(id: string | undefined): void;
}) {
  const restartFocus = useRef(false);
  const host = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal | null>(null);
  const client = useConnection((s) => s.client);
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selection, setSelection] = useState("");
  const connected = useConnection(s => s.state === "open");
  const [generation, setGeneration] = useState(0);
  const commandKey = command?.join("\u0000") ?? "";

  useLayoutEffect(() => {
    if (terminal.current?.textarea) terminal.current.textarea.tabIndex = active ? 0 : -1;
  }, [active]);

  useEffect(() => {
    const element = host.current;
    if (!connected || !client || !element) return;
    setSelection("");
    setExitCode(null);
    setError(null);
    const restoreFocus = element.contains(document.activeElement);
    const css = getComputedStyle(element);
    const reducedMotion = () => document.documentElement.dataset.reducedMotion === "true";
    const term = new Terminal({
      fontFamily: css.getPropertyValue("--font-mono"),
      fontSize: parseFloat(css.getPropertyValue("--code-size")),
      lineHeight: 1.2,
      cursorBlink: !reducedMotion(),
      scrollback: 5000,
      allowProposedApi: false,
      theme: themeFromCss(element),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(element);
    terminal.current = term;
    if (term.textarea) {
      term.textarea.tabIndex = active ? 0 : -1;
      term.textarea.setAttribute("aria-description", "Press Shift+Escape to leave the terminal");
    }
    term.attachCustomKeyEventHandler(e => {
      if (e.type === "keydown" && e.key === "Escape" && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
        element.closest<HTMLElement>(".terminal-panel")?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
        return false;
      }
      return true;
    });
    if (focusOnOpen || restoreFocus || restartFocus.current) term.focus();
    restartFocus.current = false;
    if (focusOnOpen) onFocused();
    fit.fit();

    let terminalId: string | null = null;
    let disposed = false;
    const exited = (code: number) => {
      term.options.disableStdin = true;
      setExitCode(code);
      onExit?.(code);
    };
    const offData = client.on("terminal.data", (e) => e.terminalId === terminalId && term.write(e.data));
    const offExit = client.on("terminal.exit", (e) => {
      if (e.terminalId !== terminalId) return;
      exited(e.exitCode);
    });
    client
      .request("terminal.open", { key: termKey, cwd, launchId, attachId, attachOnly, ...(command ? { command } : {}), cols: term.cols, rows: term.rows })
      .then((info) => {
        if (disposed) return;
        terminalId = info.terminalId;
        onAttach(terminalId);
        if (info.buffer) term.write(info.buffer);
        if (info.exitCode !== null) exited(info.exitCode);
      })
      .catch((err: unknown) => { if (!disposed) setError(errorText(err)); });

    const selectionChange = term.onSelectionChange(() => setSelection(term.getSelection()));
    const report = (err: Error) => { if (!disposed) setError(errorText(err)); };
    const input = term.onData((data) => terminalId && void client.request("terminal.write", { terminalId, data }).catch(report));
    const observer = new ResizeObserver(() => {
      try {
        fit.fit();
      } catch {
        return;
      }
      if (terminalId && !term.options.disableStdin) void client.request("terminal.resize", { terminalId, cols: term.cols, rows: term.rows }).catch(report);
    });
    observer.observe(element);
    const themeObserver = new MutationObserver(() => {
      term.options.theme = themeFromCss(element);
      term.options.cursorBlink = !reducedMotion();
    });
    const panel = element.closest(".terminal-panel");
    if (panel) themeObserver.observe(panel, { attributes: true, attributeFilter: ["style"] });
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-palette", "data-reduced-motion", "style"] });

    return () => {
      disposed = true;
      observer.disconnect();
      themeObserver.disconnect();
      input.dispose();
      selectionChange.dispose();
      offData();
      offExit();
      void client.request("terminal.detach", { key: termKey }).catch(() => {});
      terminal.current = null;
      term.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, connected, termKey, launchId, cwd, attachOnly, commandKey, generation]);

  const restart = async () => {
    if (!client) return;
    // Reopening after close starts a fresh process under the same key.
    try {
      if (attachId) await client.request("terminal.close", { terminalId: attachId });
      else await client.request("terminal.closeTab", { key: termKey });
      restartFocus.current = true;
      onAttach(undefined);
      setGeneration(g => g + 1);
    } catch (err) { setError(errorText(err)); }
  };

  return (
    <div className="terminal-view">
      {error && <div className="terminal-banner is-error" role="alert">{error}</div>}
      {exitCode !== null && (
        <div className="terminal-banner">
          <span role="status">Process exited with code {exitCode}.</span>{" "}
          {!attachOnly && <Button onClick={() => void restart()}>
            Start again
          </Button>}
        </div>
      )}
      <div className="terminal-host" ref={host} />
      {selection && <div className="terminal-selection">
        <Button onMouseDown={e => e.preventDefault()} onClick={() => onSelection(selection)}>
          Add selection to prompt
        </Button>
      </div>}
    </div>
  );
}
