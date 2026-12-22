import { cookies, headers } from "next/headers";
import { portOf } from "@/lib/security/request-check";
import { pretendFromCookie } from "./pretend-amount";

// Reads and writes the pretend amount for the browser making the request. The
// name includes the port, like the session cookie's, so the demo and the real
// dashboard keep separate amounts.

const YEAR_SECONDS = 365 * 24 * 60 * 60;

export function pretendCookieName(host: string | null): string {
  return `dawn_pretend_${portOf(host)}`;
}

/** The amount in cents. Uses request data, so call it inside a Suspense boundary. */
export async function readPretendCents(): Promise<number> {
  const [jar, h] = await Promise.all([cookies(), headers()]);
  return pretendFromCookie(jar.get(pretendCookieName(h.get("host")))?.value);
}

/** Only a Server Action can call this, after it has checked the session and the amount. */
export async function writePretendCents(cents: number): Promise<void> {
  const [jar, h] = await Promise.all([cookies(), headers()]);
  jar.set(pretendCookieName(h.get("host")), String(cents), { httpOnly: true, sameSite: "strict", path: "/", maxAge: YEAR_SECONDS });
}
