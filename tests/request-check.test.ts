import { describe, expect, it } from "vitest";
import {
  checkRequest,
  hostnameOf,
  isLocalHost,
  sameToken,
  sessionCookieName,
  type RequestFacts,
} from "@/lib/security/request-check";

const TOKEN = "t".repeat(43);

function req(overrides: Partial<RequestFacts> = {}): RequestFacts {
  return {
    method: "GET",
    host: "127.0.0.1:3000",
    origin: null,
    secFetchSite: null,
    cookieToken: undefined,
    ...overrides,
  };
}

const post = (overrides: Partial<RequestFacts> = {}) =>
  req({
    method: "POST",
    origin: "http://127.0.0.1:3000",
    secFetchSite: "same-origin",
    cookieToken: TOKEN,
    ...overrides,
  });

describe("host check", () => {
  it("accepts this computer's names on any port", () => {
    for (const host of ["127.0.0.1:3000", "localhost:3000", "LOCALHOST:3001", "[::1]:3000", "localhost"]) {
      expect(isLocalHost(host), host).toBe(true);
    }
  });

  it("refuses other names, including look-alikes used for DNS rebinding", () => {
    for (const host of ["evil.example:3000", "127.0.0.1.evil.example", "localhost.evil.example", "0.0.0.0:3000", "192.168.1.5:3000", "", null]) {
      expect(isLocalHost(host), String(host)).toBe(false);
    }
    expect(checkRequest(req({ host: "rebind.example:3000" }), TOKEN)).toMatchObject({ ok: false, status: 403 });
  });

  it("splits hostnames from ports, IPv6 included", () => {
    expect(hostnameOf("[::1]:3000")).toBe("[::1]");
    expect(hostnameOf("localhost:3000")).toBe("localhost");
    expect(hostnameOf("localhost")).toBe("localhost");
  });
});

describe("page loads", () => {
  it("sets the session cookie when it's missing or stale", () => {
    expect(checkRequest(req(), TOKEN)).toEqual({ ok: true, setCookie: true });
    expect(checkRequest(req({ cookieToken: "old" }), TOKEN)).toEqual({ ok: true, setCookie: true });
    expect(checkRequest(req({ cookieToken: TOKEN }), TOKEN)).toEqual({ ok: true, setCookie: false });
  });

  it("names the cookie by port, so two servers don't overwrite each other", () => {
    expect(sessionCookieName("127.0.0.1:3000")).toBe("dawn_session_3000");
    expect(sessionCookieName("localhost:3001")).toBe("dawn_session_3001");
  });
});

describe("changes (POST, Server Actions)", () => {
  it("allows a same-origin request with the session cookie", () => {
    expect(checkRequest(post(), TOKEN)).toEqual({ ok: true, setCookie: false });
    expect(checkRequest(post({ secFetchSite: null }), TOKEN)).toEqual({ ok: true, setCookie: false });
  });

  it("refuses a missing or foreign Origin", () => {
    expect(checkRequest(post({ origin: null }), TOKEN).ok).toBe(false);
    expect(checkRequest(post({ origin: "null" }), TOKEN).ok).toBe(false);
    expect(checkRequest(post({ origin: "https://evil.example" }), TOKEN).ok).toBe(false);
    expect(checkRequest(post({ origin: "http://localhost:3000" }), TOKEN).ok).toBe(false); // host is 127.0.0.1
    expect(checkRequest(post({ origin: "http://127.0.0.1:3001" }), TOKEN).ok).toBe(false);
  });

  it("refuses cross-site and same-site fetches even with a matching Origin", () => {
    expect(checkRequest(post({ secFetchSite: "cross-site" }), TOKEN).ok).toBe(false);
    expect(checkRequest(post({ secFetchSite: "same-site" }), TOKEN).ok).toBe(false);
  });

  it("refuses a missing or wrong session cookie", () => {
    expect(checkRequest(post({ cookieToken: undefined }), TOKEN)).toMatchObject({ ok: false, reason: expect.stringContaining("Reload") });
    expect(checkRequest(post({ cookieToken: "x".repeat(43) }), TOKEN).ok).toBe(false);
  });

  it("treats every unsafe method the same", () => {
    for (const method of ["PUT", "PATCH", "DELETE", "post"]) {
      expect(checkRequest(post({ method, origin: null }), TOKEN).ok, method).toBe(false);
    }
  });
});

describe("token comparison", () => {
  it("matches only identical tokens", () => {
    expect(sameToken(TOKEN, TOKEN)).toBe(true);
    expect(sameToken(undefined, TOKEN)).toBe(false);
    expect(sameToken(TOKEN.slice(1), TOKEN)).toBe(false);
    expect(sameToken(`${TOKEN.slice(0, -1)}u`, TOKEN)).toBe(false);
  });
});
