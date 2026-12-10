// Typed RPC client. Types come straight from `server/src/actions.ts` — no
// codegen. The proxy POSTs `{action, args}` to `./actions` and returns the
// typed response. (In the Muse edition this is provided by the platform
// SDK; here it is a few lines of fetch.)
import type { Actions } from "../../server/src/actions";
import type { z } from "zod";

type ActionResponse<A> = A extends { response: infer S extends z.ZodType } ? z.infer<S> : never;
type ActionRequest<A> = A extends { request: infer S extends z.ZodType } ? z.infer<S> : never;

export type ApiResponse<T, K extends keyof T> =
  T[K] extends (...args: never[]) => Promise<infer R> ? R : never;

export const api = new Proxy(
  {},
  {
    get(_target, prop: string) {
      return async (args?: unknown) => {
        const res = await fetch("./actions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: prop, args: args ?? {} }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data?.error ?? `request failed: ${res.status}`);
        return data;
      };
    },
  },
) as {
  [K in keyof typeof Actions]: (args?: ActionRequest<(typeof Actions)[K]>) => Promise<ActionResponse<(typeof Actions)[K]>>;
};
