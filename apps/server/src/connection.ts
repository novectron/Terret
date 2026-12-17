import { ConflictError } from "@terret/harness-api";
import { randomUUID, timingSafeEqual } from "node:crypto";
import {
  ErrorCode,
  DeliveryError,
  Methods,
  PROTOCOL_VERSION,
  RpcError,
  RpcRequest,
  type NotificationName,
  type NotificationOf,
  type ResultOf,
} from "@terret/protocol";
import type { WebSocket } from "ws";
import type { Logger } from "./log.ts";
import type { Router } from "./router.ts";

export type HelloHandler = (
  client: { kind: string; name: string; terretPid?: number },
  firstHello: boolean,
) => ResultOf<"hello">;

/**
 * One client connection. The first request must be `hello` with the server token;
 * everything else is rejected until then.
 */
export class Connection {
  readonly id = randomUUID();
  private authenticated = false;
  private accepting = true;
  private readonly onRequest: (work: Promise<void>, method: string) => void;

  private readonly socket: WebSocket;
  private readonly token: string;
  private readonly router: Router;
  private readonly onHello: HelloHandler;
  private readonly log: Logger;

  constructor(socket: WebSocket, token: string, router: Router, onHello: HelloHandler, log: Logger,
    onRequest: (work: Promise<void>, method: string) => void) {
    this.socket = socket;
    this.token = token;
    this.router = router;
    this.onHello = onHello;
    this.log = log;
    this.onRequest = onRequest;
    socket.on("message", (data, isBinary) => {
      if (isBinary) return this.sendError(null, new RpcError(ErrorCode.InvalidRequest, "Binary frames not supported"));
      this.receive(data.toString());
    });
  }

  notify<N extends NotificationName>(method: N, params: NotificationOf<N>): void {
    if (!this.authenticated) return;
    this.send({ jsonrpc: "2.0", method, params });
  }

  stopAccepting() { this.accepting = false; }

  close(code = 1000, reason = ""): void {
    this.socket.close(code, reason);
  }

  private receive(text: string): void {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return this.sendError(null, new RpcError(ErrorCode.ParseError, "Invalid JSON"));
    }
    const req = RpcRequest.safeParse(json);
    if (!req.success) return this.sendError(null, new RpcError(ErrorCode.InvalidRequest, "Invalid request"));
    const { id, method, params } = req.data;
    if (!this.accepting) return this.sendError(id, new RpcError(ErrorCode.Conflict, "The server is stopping"));
    this.onRequest(this.dispatch(id, method, params), method);
  }

  private async dispatch(id: string | number, method: string, params: unknown): Promise<void> {
    try {
      const result = method === "hello" ? this.hello(params) : await this.call(method, params);
      this.send({ jsonrpc: "2.0", id, result });
    } catch (err) {
      if (err instanceof DeliveryError) {
        const { operation, category } = err.failure;
        this.log.warn("delivery failed", { operation, category });
        return this.sendError(id, err);
      }
      if (err instanceof ConflictError) err = new RpcError(ErrorCode.Conflict, err.message);
      if (!(err instanceof RpcError)) this.log.error("handler failed", { method, err: String(err) });
      // Clients are authenticated and local, so the real reason is more useful than a generic one.
      const message = err instanceof Error ? err.message : String(err);
      this.sendError(id, err instanceof RpcError ? err : new RpcError(ErrorCode.InternalError, message || "Internal error"));
    }
  }

  private hello(raw: unknown): ResultOf<"hello"> {
    const parsed = Methods.hello.params.safeParse(raw);
    if (!parsed.success) throw new RpcError(ErrorCode.InvalidParams, "Invalid hello", parsed.error.issues);
    const { protocolVersion, token, client } = parsed.data;
    if (protocolVersion !== PROTOCOL_VERSION) {
      throw new RpcError(ErrorCode.IncompatibleProtocol, "Incompatible protocol version", {
        server: PROTOCOL_VERSION,
        client: protocolVersion,
      });
    }
    if (!tokensMatch(token, this.token)) {
      setTimeout(() => this.close(4001, "unauthorized"), 50);
      throw new RpcError(ErrorCode.Unauthorized, "Unauthorized");
    }
    const firstHello = !this.authenticated;
    this.authenticated = true;
    const result = this.onHello(client, firstHello);
    if (firstHello) this.log.info("client connected", { clientId: this.id, ...client });
    return result;
  }

  private call(method: string, params: unknown): Promise<unknown> {
    if (!this.authenticated) throw new RpcError(ErrorCode.Unauthorized, "Send hello first");
    return this.router.dispatch(method, params, { clientId: this.id });
  }

  private sendError(id: string | number | null, err: RpcError): void {
    this.send({ jsonrpc: "2.0", id, error: err.toObject() });
  }

  private send(frame: unknown): void {
    if (this.socket.readyState === this.socket.OPEN) this.socket.send(JSON.stringify(frame));
  }
}

function tokensMatch(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}
