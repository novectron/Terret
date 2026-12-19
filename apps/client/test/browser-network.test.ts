import { describe, expect, it } from "vitest";
import { allowedRequest, pageUrl, publicAddress, publicProxy } from "../src/main/browser/network.ts";
import { connect } from "node:net";
import { once } from "node:events";

describe("browser destinations", () => {
  it("pins a local tab to its origin including websocket connections", () => {
    const { local } = pageUrl("http://localhost:8000/start");
    expect(allowedRequest("ws://localhost:8000/live", local)).toBe(true);
    for (const url of ["http://localhost:8001", "https://localhost:8000", "http://127.0.0.1:8000", "https://example.org"])
      expect(allowedRequest(url, local)).toBe(false);
  });

  it("rejects credentials, other protocols and private or disguised addresses", () => {
    for (const url of ["file:///example", "javascript:void 0", "https://name@example.org", "http://127.1",
      "http://0x7f000001", "http://[::1]", "http://[::ffff:127.0.0.1]", "http://169.254.169.254",
      "http://[fd00::1]", "http://192.168.1.4", "ws://localhost:1234"]) expect(allowedRequest(url, null)).toBe(false);
    expect(publicAddress("8.8.8.8")).toBe(true);
    expect(publicAddress("2606:4700:4700::1111")).toBe(true);
    expect(publicAddress("::ffff:192.168.1.1")).toBe(false);
    expect(allowedRequest("https://example.org", null)).toBe(true);
  });

  it("rejects a name resolving to loopback before connecting", async () => {
    const proxy = await publicProxy();
    const socket = connect(proxy.port, "127.0.0.1");
    try {
      socket.write(Buffer.from([5, 1, 0]));
      expect((await once(socket, "data"))[0]).toEqual(Buffer.from([5, 0]));
      socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, 9]), Buffer.from("localhost"), Buffer.from([0, 80])]));
      await once(socket, "end");
    } finally { socket.destroy(); proxy.close(); }
  });
});
