import { randomBytes } from "node:crypto";

// One random session token per server process, shared by the proxy and the
// Server Actions. Kept on globalThis because Next.js may load this module more
// than once in the same process (the proxy and the app are bundled
// separately, and dev reloads modules). Restarting the server makes a new
// token, so open tabs get a fresh cookie on their next page load.

const holder = globalThis as unknown as { __dawnSessionToken?: string };

export function sessionToken(): string {
  holder.__dawnSessionToken ??= randomBytes(32).toString("base64url");
  return holder.__dawnSessionToken;
}
