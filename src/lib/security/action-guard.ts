import { cookies, headers } from "next/headers";
import { isLocalHost, sameToken, sessionCookieName } from "./request-check";
import { sessionToken } from "./session-token";

// Every Server Action calls this first. The proxy already checked the request,
// but Server Actions are public endpoints, so each one checks for itself too
// (the Next.js data security guide asks the same).

export class SessionError extends Error {}

export async function assertSession(): Promise<void> {
  const h = await headers();
  const host = h.get("host");
  if (!isLocalHost(host)) throw new SessionError("Dawn only answers requests addressed to this computer.");
  const jar = await cookies();
  if (!sameToken(jar.get(sessionCookieName(host))?.value, sessionToken())) {
    throw new SessionError("Your session has expired. Reload the page and try again.");
  }
}
