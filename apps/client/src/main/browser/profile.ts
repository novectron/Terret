import { session, type Session } from "electron";
import { allowedRequest, publicProxy } from "./network.ts";

let shared: Promise<Session> | undefined;
export function browserProfile(local: string | null) {
  if (local) return configure(session.fromPartition("local-" + crypto.randomUUID()), local);
  return shared ??= configure(session.fromPartition("persist:sites"), null).catch(error => {
    shared = undefined;
    throw error;
  });
}

async function configure(profile: Session, local: string | null) {
  profile.setPermissionCheckHandler(() => false);
  profile.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
  profile.setDevicePermissionHandler(() => false);
  profile.on("will-download", event => event.preventDefault());
  profile.webRequest.onBeforeRequest((details, reply) => {
    const inline = /^(data|blob):/.test(details.url) && !["mainFrame", "subFrame"].includes(details.resourceType);
    reply({ cancel: !(inline || allowedRequest(details.url, local)) });
  });
  if (local) await profile.setProxy({ mode: "direct" });
  else {
    const proxy = await publicProxy();
    try {
      await profile.setProxy({ mode: "fixed_servers", proxyRules: "socks5://127.0.0.1:" + proxy.port, proxyBypassRules: "<-loopback>" });
    } catch (error) { proxy.close(); throw error; }
  }
  return profile;
}
