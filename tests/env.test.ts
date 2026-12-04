import { describe, expect, it } from "vitest";
import { parseEnv } from "@/lib/env";

describe("parseEnv", () => {
  it("accepts a SQLite file URL and defaults NODE_ENV", () => {
    const env = parseEnv({ DATABASE_URL: "file:./stockdash.db" });
    expect(env.DATABASE_URL).toBe("file:./stockdash.db");
    expect(env.NODE_ENV).toBe("development");
  });

  it("rejects a missing DATABASE_URL", () => {
    expect(() => parseEnv({})).toThrow(/DATABASE_URL/);
  });

  it("rejects a non-SQLite DATABASE_URL", () => {
    expect(() => parseEnv({ DATABASE_URL: "postgres://localhost/db" })).toThrow(
      /SQLite file: URL/,
    );
  });
});
