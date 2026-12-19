import { lookup } from "node:dns/promises";
import { BlockList, connect, createServer, isIP, type Socket } from "node:net";
import { once } from "node:events";

const reserved = new BlockList();
for (const cidr of ["0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
  "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16",
  "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/3"]) {
  const [address, bits] = cidr.split("/");
  reserved.addSubnet(address!, Number(bits));
}
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
for (const prefix of ["2001::", "2001:db8::", "2002::", "3fff::"])
  reserved.addSubnet(prefix, prefix === "2001::" || prefix === "2002::" ? 16 : 32, "ipv6");

export function publicAddress(address: string) {
  if (isIP(address) === 4) return !reserved.check(address);
  return isIP(address) === 6 && globalV6.check(address, "ipv6") && !reserved.check(address, "ipv6");
}

export function pageUrl(input: string) {
  const url = URL.parse(input);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password)
    throw Error("Enter an HTTP or HTTPS address without credentials.");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const local = host === "localhost" || host === "127.0.0.1" || host === "::1";
  if (!local && isIP(host) && !publicAddress(host)) throw Error("Private network addresses are unavailable.");
  return { url, local: local ? url.origin : null };
}

export function allowedRequest(input: string, local: string | null) {
  try {
    const target = pageUrl(input.replace(/^ws(s?):/, "http$1:"));
    return target.local === local;
  } catch { return false; }
}

// Pin the proxy connection to the checked address so a second DNS lookup
// cannot change a public name to a private address.
export async function publicProxy() {
  const server = createServer(socket => {
    socket.on("error", () => socket.destroy());
    socket.setTimeout(15_000, () => socket.destroy());
    let greeting = true, data = Buffer.alloc(0);
    function receive(chunk: Buffer) {
      data = Buffer.concat([data, chunk]);
      if (data.length < 2) return;
      if (greeting) {
        const length = data[1]! + 2;
        if (data.length < length) return;
        if (data[0] !== 5 || !data.subarray(2, length).includes(0)) return socket.destroy();
        socket.write(Buffer.from([5, 0]));
        data = data.subarray(length);
        greeting = false;
      }
      if (data.length < 5) return;
      // Accept only SOCKS5 CONNECT requests with a domain name.
      if (data[0] !== 5 || data[1] !== 1 || data[2] !== 0 || data[3] !== 3) return socket.destroy();
      const end = 5 + data[4]!;
      if (data.length < end + 2) return;
      socket.off("data", receive);
      socket.pause();
      const host = data.toString("utf8", 5, end);
      if (!/^[a-zA-Z0-9.\-:]+$/.test(host)) return socket.destroy();
      void tunnel(socket, host, data.readUInt16BE(end), data.subarray(end + 2)).catch(() => socket.destroy());
    }
    socket.on("data", receive);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  server.unref();
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Browser connection unavailable.");
  return { port: address.port, close: () => server.close() };
}

async function tunnel(socket: Socket, host: string, port: number, remaining: Buffer) {
  const addresses = await lookup(host, { all: true });
  const choice = addresses.find(a => a.family === 4) ?? addresses[0];
  if (socket.destroyed || !choice || addresses.some(a => !publicAddress(a.address))) return socket.destroy();
  const remote = connect({ host: choice.address, family: choice.family, port });
  socket.once("close", () => remote.destroy());
  remote.on("error", () => socket.destroy());
  remote.once("close", () => socket.destroy());
  remote.once("connect", () => {
    socket.setTimeout(0);
    socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
    if (remaining.length) remote.write(remaining);
    remote.pipe(socket).pipe(remote);
  });
}
