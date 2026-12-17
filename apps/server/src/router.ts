import {
  ErrorCode,
  Methods,
  RpcError,
  type MethodName,
  type ResultOf,
} from "@terret/protocol";
import type { z } from "zod";

/** What a handler knows about the caller. */
export type CallContext = { clientId: string };

type ParsedParams<M extends MethodName> = z.output<(typeof Methods)[M]["params"]>;
export type Handler<M extends MethodName> = (
  params: ParsedParams<M>,
  ctx: CallContext,
) => ResultOf<M> | Promise<ResultOf<M>>;

/**
 * Maps protocol methods to handlers. Server modules (settings, sessions, terminals...)
 * each register their own methods, so the connection layer stays generic.
 */
export class Router {
  private readonly handlers = new Map<MethodName, Handler<MethodName>>();

  handle<M extends MethodName>(method: M, handler: Handler<M>): this {
    if (this.handlers.has(method)) throw new Error(`Handler already registered: ${method}`);
    this.handlers.set(method, handler as unknown as Handler<MethodName>);
    return this;
  }

  async dispatch(method: string, rawParams: unknown, ctx: CallContext): Promise<unknown> {
    const handler = this.handlers.get(method as MethodName);
    if (!handler) throw new RpcError(ErrorCode.MethodNotFound, `Unknown method: ${method}`);
    const schema = Methods[method as MethodName].params;
    const parsed = schema.safeParse(rawParams);
    if (!parsed.success) {
      throw new RpcError(ErrorCode.InvalidParams, `Invalid params for ${method}`, parsed.error.issues);
    }
    return handler(parsed.data as never, ctx);
  }
}
