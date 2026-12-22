// Checks every request to the app before it reaches a page or a Server Action
// (ARCHITECTURE.md, "Security"). Dawn only listens on localhost, but a web
// page in the same browser can still send requests to localhost, so:
//
// - The Host header must name this machine. This stops DNS rebinding, where a
//   site points its own domain at 127.0.0.1 to read the dashboard.
// - Anything that can change state (POST and the other unsafe methods, which
//   includes every Server Action) must come from Dawn's own pages: an Origin
//   that matches the Host, Sec-Fetch-Site "same-origin" when the browser sends
//   it, and the session cookie.
// - The session cookie holds a random token made when the server starts. It is
//   HttpOnly and SameSite=Strict, so other sites can neither read it nor make
//   the browser send it.
//
// Pure, so the rules are tested without a server. src/proxy.ts applies it.

const LOCAL_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export interface RequestFacts {
  method: string;
  host: string | null;
  origin: string | null;
  secFetchSite: string | null;
  cookieToken: string | undefined;
}

export type RequestVerdict =
  | { ok: true; setCookie: boolean }
  | { ok: false; status: 403; reason: string };

/** The hostname part of a Host header ("127.0.0.1:3000" → "127.0.0.1", "[::1]:3000" → "[::1]"). */
export function hostnameOf(host: string): string {
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    return end === -1 ? host : host.slice(0, end + 1);
  }
  const colon = host.indexOf(":");
  return colon === -1 ? host : host.slice(0, colon);
}

export function isLocalHost(host: string | null): boolean {
  return host !== null && LOCAL_HOSTNAMES.has(hostnameOf(host.toLowerCase()));
}

/** The port in a Host header. Cookies ignore ports, so names carry it to keep a demo server's apart from the real one's. */
export function portOf(host: string | null): string {
  return host?.match(/:(\d+)$/)?.[1] ?? "80";
}

/** The session cookie's name. It includes the port, so a demo server and the real one don't share it. */
export function sessionCookieName(host: string | null): string {
  return `dawn_session_${portOf(host)}`;
}

/** Compares two strings in time that doesn't depend on where they first differ. */
export function sameToken(a: string | undefined, b: string): boolean {
  if (a === undefined || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function checkRequest(req: RequestFacts, token: string): RequestVerdict {
  if (!isLocalHost(req.host)) {
    return { ok: false, status: 403, reason: "Dawn only answers requests addressed to this computer." };
  }
  const method = req.method.toUpperCase();
  if (SAFE_METHODS.has(method)) {
    return { ok: true, setCookie: !sameToken(req.cookieToken, token) };
  }
  const origin = req.origin;
  if (!origin || (origin !== `http://${req.host}` && origin !== `https://${req.host}`)) {
    return { ok: false, status: 403, reason: "Changes must come from Dawn's own pages." };
  }
  if (req.secFetchSite !== null && req.secFetchSite !== "same-origin") {
    return { ok: false, status: 403, reason: "Changes must come from Dawn's own pages." };
  }
  if (!sameToken(req.cookieToken, token)) {
    return { ok: false, status: 403, reason: "Your session has expired. Reload the page and try again." };
  }
  return { ok: true, setCookie: false };
}
