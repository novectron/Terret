import { dialog, WebContentsView, type BrowserWindow } from "electron";
import { BrowserAnswer, BrowserControl, BrowserState, type BrowserBounds, type BrowserPointer, type BrowserRequest, type BrowserResult } from "@terret/protocol";
import { IPC } from "../../shared/bridge.ts";
import { allowedRequest, pageUrl } from "./network.ts";
import { browserProfile } from "./profile.ts";
import { browserAccess, type Controls } from "./access.ts";
import { pageDriver } from "./driver.ts";

export type Tab = {
  id: string;
  view?: WebContentsView;
  driver?: ReturnType<typeof pageDriver>;
  local: string | null;
  error?: string;
  url: string;
  revision: number;
  redirect?: (url: string) => void;
};
type Chat = { tabs: Map<string, Tab>; active: string | null; pointer?: BrowserPointer };
const blank = (): Tab => ({ id: crypto.randomUUID(), url: "", local: null, revision: 0 });

export function createBrowserHost(external: (url: string) => Promise<void>, reservedPort: () => Promise<number>) {
  const chats = new Map<string, Chat>();
  let window: BrowserWindow | undefined;
  let shown: { sessionId: string; bounds: BrowserBounds } | undefined;
  let visible: WebContentsView | undefined;
  const access = browserAccess(changed, remove, execute);

  async function execute({ sessionId, operation }: BrowserRequest, controls: Controls): Promise<BrowserResult> {
    const unavailable = { error: true, text: "Browser tab unavailable. List approved tabs or request a new tab." };
    if (!window || window.isDestroyed()) return unavailable;
    const chat = chatFor(sessionId);
    const granted = (tab: Tab) => !!tab.view && !tab.error && !!tab.url && controls.allowed(tab.url) &&
      !tab.view.webContents.isLoadingMainFrame() && controls.allowed(tab.view.webContents.getURL());
    const args = operation.args;
    if (operation.op === "tabs") {
      if (operation.args.action === "list") {
        const tabs = [...chat.tabs.values()].filter(granted).map(t => ({ tabId: t.id, site: new URL(t.url).origin }));
        return { text: JSON.stringify(tabs) };
      }
      if (operation.args.action === "new") {
        const input = operation.args.url;
        if (!input) return unavailable;
        const tab = blank();
        try {
          const settled = await visit(sessionId, tab, input, controls);
          if (settled === undefined) return declined;
          return { text: JSON.stringify({ tabId: tab.id, settled }) };
        } finally {
          if (!tab.view) close(sessionId, tab.id);
        }
      }
    }
    const tab = args.tabId && chat.tabs.get(args.tabId);
    if (!tab || !granted(tab) || !tab.view) return unavailable;
    if (operation.op === "tabs") {
      if (operation.args.action === "close") close(sessionId, tab.id);
      else if (shown?.sessionId !== sessionId) { chat.active = tab.id; changed(sessionId); }
      else return { text: "Use this tab ID directly. The visible tab stays under user control." };
      return { text: "Tab updated." };
    }
    if (operation.op === "navigate") {
      const settled = await visit(sessionId, tab, operation.args.url, controls);
      if (settled === undefined) return declined;
      return { text: settled ? "Page settled. Request a fresh snapshot." : "Page still loading or changing. Check again before acting." };
    }
    return withDriver(tab, chat, driver => driver.run(operation, controls));
  }

  function chatFor(id: string): Chat {
    const chat = chats.get(id) ?? { tabs: new Map(), active: null };
    chats.set(id, chat);
    return chat;
  }

  const declined = { error: true, text: "Site access declined. Stop browsing this site." };

  // Explicit browser navigations are GETs. Pause before following a redirect into another
  // origin, including a different local port, which needs its own isolated profile.
  async function visit(sessionId: string, tab: Tab, input: string, controls: Controls) {
    const chat = chats.get(sessionId)!;
    for (let hops = 0; hops < 10; hops++) {
      const { url, local } = pageUrl(input);
      const revision = tab.revision;
      if (local && Number(url.port) === await reservedPort()) throw Error("This port belongs to Terret.");
      if (!await controls.authorize(url.origin)) return;
      controls.check();
      if (revision !== tab.revision || chats.get(sessionId) !== chat) throw Error("Tab changed.");
      chat.tabs.set(tab.id, tab);
      chat.active ??= tab.id;
      let redirect: string | undefined;
      tab.redirect = target => { redirect = target; };
      try {
        const settled = await navigate(sessionId, tab, url.href, controls);
        if (!redirect) return settled;
      } catch (err) {
        if (!redirect) throw err;
      } finally { tab.redirect = undefined; }
      controls.check();
      input = redirect;
    }
    throw Error("Too many redirects.");
  }

  async function withDriver<T>(tab: Tab, chat: Chat, action: (driver: ReturnType<typeof pageDriver>) => Promise<T>) {
    const view = tab.view!;
    if (visible !== view && window) {
      const { width, height } = view.getBounds();
      const w = width || 1024;
      view.setBounds({ x: -w - 1, y: 0, width: w, height: height || 720 });
      window.contentView.addChildView(view);
    }
    const driver = tab.driver ??= pageDriver(view.webContents, () => visible === view ? chat.pointer : undefined);
    try { return await action(driver); }
    finally {
      if (visible !== view && window && !window.isDestroyed() && tab.view === view) window.contentView.removeChildView(view);
    }
  }

  function state(sessionId: string): BrowserState {
    const chat = chats.get(sessionId);
    const tabs = Array.from(chat?.tabs.values() ?? [], tab => {
      const wc = tab.view?.webContents;
      return { id: tab.id, url: tab.url, title: (wc?.getTitle() || tab.url || "New tab").slice(0, 160),
        loading: !!wc?.isLoading(), back: !!wc?.navigationHistory.canGoBack(), forward: !!wc?.navigationHistory.canGoForward(),
        error: tab.error, local: !!tab.local };
    });
    return BrowserState.parse({ sessionId, active: chat?.active ?? null, tabs, ...access.state(sessionId) });
  }

  function layout() {
    if (!window || window.isDestroyed()) return;
    const chat = shown && chats.get(shown.sessionId);
    const view = chat?.tabs.get(chat.active ?? "")?.view;
    if (visible && visible !== view) {
      window.contentView.removeChildView(visible);
      visible = undefined;
    }
    if (!shown || !view) return;
    view.setBounds(shown.bounds);
    if (visible !== view) window.contentView.addChildView(view);
    visible = view;
  }

  function changed(sessionId: string) {
    if (access.state(sessionId).access !== "allowed")
      for (const tab of chats.get(sessionId)?.tabs.values() ?? []) tab.driver?.detach();
    if (!window || window.isDestroyed()) return;
    layout();
    window.webContents.send(IPC.browserState, state(sessionId));
  }

  function dispose(tab: Tab) {
    tab.revision++;
    tab.driver?.detach();
    tab.driver = undefined;
    const view = tab.view;
    tab.view = undefined;
    if (!view) return;
    if (visible === view) {
      if (window && !window.isDestroyed()) window.contentView.removeChildView(view);
      visible = undefined;
    }
    const wc = view.webContents;
    if (wc.isDestroyed()) return;
    const profile = wc.session;
    wc.close();
    if (tab.local) void profile.clearData().catch(() => {});
  }

  function close(sessionId: string, id: string) {
    const chat = chats.get(sessionId);
    const tab = chat?.tabs.get(id);
    if (!chat || !tab) return;
    chat.tabs.delete(id);
    if (!chat.tabs.size) access.revoke(sessionId);
    dispose(tab);
    if (chat.active === id) chat.active = chat.tabs.keys().next().value ?? null;
    changed(sessionId);
  }

  function remove(sessionId: string) {
    access.revoke(sessionId);
    const chat = chats.get(sessionId);
    if (chat) for (const tab of chat.tabs.values()) dispose(tab);
    chats.delete(sessionId);
  }

  function reset() {
    shown = undefined;
    for (const id of chats.keys()) remove(id);
  }

  function attach(owner: BrowserWindow) {
    window = owner;
    owner.webContents.on("did-start-loading", reset);
    owner.on("closed", () => { reset(); window = undefined; });
  }

  async function navigate(sessionId: string, tab: Tab, input: string, controls?: Controls) {
    const { url, local } = pageUrl(input);
    const revision = ++tab.revision;
    if (local && Number(url.port) === await reservedPort()) throw Error("This port belongs to Terret.");
    if (revision !== tab.revision) return;
    if (!tab.view || tab.local !== local) {
      const profile = await browserProfile(local);
      controls?.check();
      if (revision !== tab.revision || !window) return;
      dispose(tab);
      tab.local = local;
      const view = tab.view = new WebContentsView({ webPreferences: {
        session: profile, sandbox: true, nodeIntegration: false, contextIsolation: true, webSecurity: true,
        backgroundThrottling: false, disableDialogs: true, navigateOnDragDrop: false, spellcheck: false,
      } });
      const wc = view.webContents;
      wc.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
      wc.setWindowOpenHandler(() => ({ action: "deny" }));
      const refresh = () => { if (tab.view === view) changed(sessionId); };
      const update = () => {
        if (tab.view !== view) return;
        if (allowedRequest(wc.getURL(), local)) tab.url = wc.getURL();
        refresh();
      };
      const guard = (e: { url: string; isMainFrame: boolean; preventDefault(): void }) => {
        const permissions = access.state(sessionId);
        const site = URL.parse(e.url)?.origin;
        const unapproved = e.isMainFrame && permissions.access === "allowed" && !permissions.origins.includes(site ?? "");
        if (unapproved || !allowedRequest(e.url, local)) {
          e.preventDefault();
          if (e.isMainFrame) {
            tab.error = unapproved ? "Take over before visiting a different site." : "Open this destination in a new tab.";
            refresh();
          }
        }
      };
      wc.on("will-frame-navigate", guard);
      wc.on("will-redirect", event => {
        if (event.isMainFrame && tab.redirect && tab.view === view && URL.parse(event.url)?.origin !== URL.parse(tab.url)?.origin) {
          event.preventDefault();
          tab.redirect(event.url);
        } else guard(event);
      });
      wc.on("did-navigate", update);
      wc.on("did-navigate-in-page", update);
      wc.on("page-title-updated", refresh);
      wc.on("did-start-loading", refresh);
      wc.on("did-stop-loading", refresh);
      wc.on("did-fail-load", (_e, code, _description, _url, main) => {
        if (main && code !== -3 && tab.view === view) { tab.error = "Page unavailable. Check the address or reload."; refresh(); }
      });
      wc.on("render-process-gone", () => {
        if (tab.view !== view) return;
        access.revoke(sessionId);
        dispose(tab);
        tab.error = "Page stopped. Reload to try again.";
        changed(sessionId);
      });
    }
    controls?.check();
    tab.url = url.href;
    tab.error = undefined;
    changed(sessionId);
    if (controls) return withDriver(tab, chats.get(sessionId)!, driver => driver.navigate(url.href, controls));
    void tab.view.webContents.loadURL(url.href).catch(() => { /* did-fail-load owns the visible error. */ });
  }

  async function command(sessionId: string, raw: unknown) {
    const action = BrowserControl.parse(raw);
    const chat = chatFor(sessionId);
    const tab = chat.active ? chat.tabs.get(chat.active) : undefined;
    if (action.type === "appearance") {
      chat.pointer = action.pointer;
      return state(sessionId);
    }
    if (action.type === "allow") {
      if (!tab?.view || tab.id !== action.tabId || tab.error || tab.view.webContents.isLoading() ||
          pageUrl(tab.view.webContents.getURL()).url.origin !== action.origin) throw Error("Page changed.");
      await access.allow(sessionId, action.origin);
    } else if (action.type === "take" || action.type === "stop") access.revoke(sessionId, action.type === "take");
    else if (action.type === "show") {
      if (action.bounds) shown = { sessionId, bounds: action.bounds };
      else if (shown?.sessionId === sessionId) shown = undefined;
      layout();
    } else if (action.type === "new" || (action.type === "navigate" && !tab)) {
      const next = blank();
      chat.tabs.set(next.id, next);
      chat.active = next.id;
      if (action.type === "navigate") await navigate(sessionId, next, action.url);
    } else if (action.type === "select" && chat.tabs.has(action.tabId)) chat.active = action.tabId;
    else if (action.type === "close") close(sessionId, action.tabId);
    else if (action.type === "clear" && window) {
      const answer = await dialog.showMessageBox(window, { type: "question", title: "Clear browser data",
        message: "Close all public tabs and clear website sign-ins across chats?", buttons: ["Cancel", "Clear"], cancelId: 0 });
      if (answer.response === 1) {
        for (const [id, entry] of chats) for (const item of entry.tabs.values()) if (!item.local) close(id, item.id);
        await (await browserProfile(null)).clearData();
      }
    } else if (tab) {
      const history = tab.view?.webContents.navigationHistory;
      if (action.type === "navigate") await navigate(sessionId, tab, action.url);
      if (action.type === "external" && tab.url) await external(tab.url);
      if (action.type === "back" && history?.canGoBack()) history.goBack();
      if (action.type === "forward" && history?.canGoForward()) history.goForward();
      if (action.type === "reload" && tab.url) {
        tab.error = undefined;
        if (tab.view) tab.view.webContents.reload();
        else await navigate(sessionId, tab, tab.url);
      }
    }
    layout();
    return state(sessionId);
  }
  function hide() { shown = undefined; layout(); }
  function answer(sessionId: string, raw: unknown) {
    const { requestId, allow } = BrowserAnswer.parse(raw);
    access.answer(sessionId, requestId, allow);
  }
  return { attach, command, hide, answer, connect: access.connect };
}
