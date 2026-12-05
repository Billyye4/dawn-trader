import { NextResponse, type NextRequest } from "next/server";
import { checkRequest, sessionCookieName } from "@/lib/security/request-check";
import { sessionToken } from "@/lib/security/session-token";

// Runs before every page request and Server Action. The rules and why are in
// src/lib/security/request-check.ts. Server Actions check the session again
// themselves (src/lib/security/action-guard.ts), so a gap in the matcher
// can't open them up.

export function proxy(request: NextRequest) {
  const host = request.headers.get("host");
  const cookieName = sessionCookieName(host);
  const token = sessionToken();
  const verdict = checkRequest(
    {
      method: request.method,
      host,
      origin: request.headers.get("origin"),
      secFetchSite: request.headers.get("sec-fetch-site"),
      cookieToken: request.cookies.get(cookieName)?.value,
    },
    token,
  );
  if (!verdict.ok) {
    return new NextResponse(verdict.reason, {
      status: verdict.status,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
  const response = NextResponse.next();
  if (verdict.setCookie) {
    response.cookies.set(cookieName, token, { httpOnly: true, sameSite: "strict", path: "/" });
  }
  return response;
}

export const config = {
  // Everything except build assets and the icon, which are the same for anyone.
  matcher: ["/((?!_next/|icon\\.svg$|favicon\\.ico$).*)"],
};
