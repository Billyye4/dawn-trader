import { describe, expect, it } from "vitest";
import { isLogoId, isModeId, isThemeId, themeScript } from "@/lib/themes";

// Runs the pre-paint script against a fake <html> element and localStorage,
// and returns the attributes it set.
function runThemeScript(stored: Record<string, string>) {
  const attributes: Record<string, string> = {};
  const document = {
    documentElement: {
      setAttribute: (name: string, value: string) => {
        attributes[name] = value;
      },
    },
  };
  const localStorage = { getItem: (key: string) => stored[key] ?? null };
  new Function("document", "localStorage", themeScript)(document, localStorage);
  return attributes;
}

describe("theme ids", () => {
  it("accepts only known values", () => {
    expect(isThemeId("honey")).toBe(true);
    expect(isThemeId("neon")).toBe(false);
    expect(isModeId("dark")).toBe(true);
    expect(isModeId("dim")).toBe(false);
    expect(isLogoId("theme")).toBe(true);
    expect(isLogoId("mono")).toBe(true);
    expect(isLogoId("gold")).toBe(false);
    expect(isLogoId(undefined)).toBe(false);
  });
});

describe("themeScript", () => {
  it("applies saved theme, mode, and logo", () => {
    expect(
      runThemeScript({ "dawn-theme": "peach", "dawn-mode": "light", "dawn-logo": "salmon" }),
    ).toEqual({ "data-theme": "peach", "data-mode": "light", "data-logo": "salmon" });
  });

  it("sets no attribute for the defaults that follow something else", () => {
    expect(runThemeScript({ "dawn-mode": "system", "dawn-logo": "theme" })).toEqual({});
  });

  it("ignores tampered values", () => {
    expect(
      runThemeScript({
        "dawn-theme": '"><script>',
        "dawn-mode": "light;",
        "dawn-logo": "url(evil)",
      }),
    ).toEqual({});
  });
});
