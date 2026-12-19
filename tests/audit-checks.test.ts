import { describe, expect, it } from "vitest";
import {
  MUST_BE_IGNORED, auditFailed, bitlocker, codexEntries, commandRow, denyRules, formatAudit, ignoredPaths,
  listeners, npmAudit, probeFolder, robinhoodRegistration, sandboxAccess, tempFolders, type Row,
} from "@/lib/audit/checks";
import { LOCKED_TOOLS, ORDER_TOOLS, READ_TOOLS, mcpToolName } from "@/lib/broker/tools";

// Made-up settings and outputs only: nothing here comes from a real PC.
const allDenied = [...LOCKED_TOOLS, ...ORDER_TOOLS].map(mcpToolName);
const settings = (deny: unknown) => JSON.stringify({ permissions: { deny } });

describe("denyRules", () => {
  it("passes when every locked tool and order tool is denied", () => {
    const r = denyRules(settings([...allDenied, "Bash(rm -rf:*)"]));
    expect(r.status).toBe("ok");
    expect(r.detail).toBe(`all ${allDenied.length} present`);
    expect(allDenied).toHaveLength(43);
  });

  it("names the missing tools without the server prefix", () => {
    const r = denyRules(settings(allDenied.filter((t) => !t.endsWith("place_equity_order"))));
    expect(r.status).toBe("fail");
    expect(r.detail).toContain("1 of 43 missing: place_equity_order");
  });

  it("shortens a long list of missing tools", () => {
    const r = denyRules(settings([]));
    expect(r.status).toBe("fail");
    expect(r.detail).toMatch(/^43 of 43 missing: (\w+, ){4}\w+, …$/);
  });

  it("fails on a missing, broken or odd settings file", () => {
    expect(denyRules(null).status).toBe("fail");
    expect(denyRules("{not json").status).toBe("fail");
    expect(denyRules("[1,2]").status).toBe("fail");
    expect(denyRules(JSON.stringify({ permissions: { deny: "everything" } })).status).toBe("fail");
  });

  it("ignores non-string entries", () => {
    expect(denyRules(settings([...allDenied, 42, null])).status).toBe("ok");
  });

  it("isn't fooled by a read tool denied in place of a locked one", () => {
    const swapped = [...allDenied.slice(1), mcpToolName(READ_TOOLS[0])];
    expect(denyRules(settings(swapped)).status).toBe("fail");
  });
});

describe("robinhoodRegistration", () => {
  const server = { "robinhood-trading": { type: "http", url: "https://example.invalid/mcp" } };
  const project = "C:\\Users\\someone\\Documents\\Dawn";
  const config = (o: object) => JSON.stringify(o);

  it("passes when only this project has it", () => {
    const r = robinhoodRegistration(config({ projects: { "C:/Users/someone/Documents/Dawn": { mcpServers: server }, "C:/other": {} } }), project);
    expect(r.status).toBe("ok");
  });

  it("matches the project path regardless of slashes, case and a trailing slash", () => {
    const r = robinhoodRegistration(config({ projects: { "c:/users/SOMEONE/documents/dawn/": { mcpServers: server } } }), project);
    expect(r.status).toBe("ok");
  });

  it("fails when registered globally", () => {
    const r = robinhoodRegistration(config({ mcpServers: server, projects: {} }), project);
    expect(r.status).toBe("fail");
    expect(r.detail).toContain("globally");
  });

  it("fails when another folder has it, without naming the folder", () => {
    const r = robinhoodRegistration(config({ projects: { [project]: { mcpServers: server }, "C:/secret-place": { mcpServers: server } } }), project);
    expect(r.status).toBe("fail");
    expect(r.detail).toBe("also registered for 1 other folder(s)");
  });

  it("warns when it isn't registered at all", () => {
    expect(robinhoodRegistration(config({ projects: { [project]: { mcpServers: {} } } }), project).status).toBe("warn");
    expect(robinhoodRegistration(null, project).status).toBe("warn");
  });

  it("fails on a broken file", () => {
    expect(robinhoodRegistration("nope", project).status).toBe("fail");
  });
});

describe("codexEntries", () => {
  it("passes with no Robinhood entry and no repo folder", () => {
    expect(codexEntries('[mcp_servers.docs]\ncommand = "x"\n', false).status).toBe("ok");
    expect(codexEntries(null, false).status).toBe("ok");
  });

  it("finds a Robinhood section, quoted or not, and its URL", () => {
    expect(codexEntries("[mcp_servers.robinhood-trading]\n", false).status).toBe("fail");
    expect(codexEntries('  [ mcp_servers."robinhood_trading" ]\r\n', false).status).toBe("fail");
    expect(codexEntries('url = "https://agent.robinhood.com/mcp/trading"\n', false).detail).toContain("1 line(s)");
  });

  it("ignores a commented-out URL", () => {
    expect(codexEntries("# url = https://agent.robinhood.com/mcp/trading\n", false).status).toBe("ok");
  });

  it("fails when the repo has a .codex folder", () => {
    const r = codexEntries(null, true);
    expect(r.status).toBe("fail");
    expect(r.detail).toContain(".codex folder");
  });
});

describe("sandboxAccess", () => {
  it("fails when icacls lists Codex's sandbox users", () => {
    expect(sandboxAccess("x", "C:\\x PC\\CodexSandboxUsers:(OI)(CI)(RX)\n").status).toBe("fail");
  });
  it("passes otherwise, and skips a missing folder", () => {
    expect(sandboxAccess("x", "C:\\x NT AUTHORITY\\SYSTEM:(OI)(CI)(F)\n").status).toBe("ok");
    expect(sandboxAccess("x", null).status).toBe("skip");
  });
});

describe("listeners", () => {
  it("passes localhost node servers and ignores other programs", () => {
    const r = listeners([
      { address: "127.0.0.1", port: 3000, process: "node" },
      { address: "::1", port: 3001, process: "node.exe" },
      { address: "0.0.0.0", port: 445, process: "System" },
    ]);
    expect(r.status).toBe("ok");
    expect(r.detail).toBe("localhost only: 127.0.0.1:3000, ::1:3001");
  });

  it("fails a node server on any other address", () => {
    for (const address of ["0.0.0.0", "::", "192.168.1.20"]) {
      const r = listeners([{ address, port: 3000, process: "node" }]);
      expect(r.status).toBe("fail");
      expect(r.detail).toContain(`${address}:3000`);
    }
  });

  it("says none, and skips when it couldn't list them", () => {
    expect(listeners([]).detail).toBe("none");
    expect(listeners(null).status).toBe("skip");
  });

  it("lists a port once even when it's listed twice", () => {
    const r = listeners([{ address: "127.0.0.1", port: 3000, process: "node" }, { address: "127.0.0.1", port: 3000, process: "node" }]);
    expect(r.detail).toBe("localhost only: 127.0.0.1:3000");
  });
});

describe("small checks", () => {
  it("reads BitLocker's state", () => {
    expect(bitlocker(1).status).toBe("ok");
    expect(bitlocker(3).detail).toBe("encrypting");
    expect(bitlocker(2).status).toBe("warn");
    expect(bitlocker(null).detail).toBe("couldn't read it");
    expect(bitlocker(6).detail).toBe("state 6");
  });

  it("warns on probe files and leftover temp folders", () => {
    expect(probeFolder(0).status).toBe("ok");
    expect(probeFolder(null).status).toBe("ok");
    expect(probeFolder(2).status).toBe("warn");
    expect(tempFolders(0).status).toBe("ok");
    expect(tempFolders(7).detail).toBe("7; safe to delete");
  });

  it("checks the private paths git must ignore", () => {
    expect(MUST_BE_IGNORED.map(([p]) => p)).toEqual(expect.arrayContaining([".env", "data/x.db", "data/probe/x.json"]));
    expect(ignoredPaths([]).status).toBe("ok");
    expect(ignoredPaths(["environment file"]).detail).toBe("not ignored: environment file");
  });
});

describe("npmAudit", () => {
  const audit = (v: object) => JSON.stringify({ metadata: { vulnerabilities: v } });
  it("passes with none, warns on low or moderate, fails on high or critical", () => {
    expect(npmAudit(audit({ low: 0, moderate: 0, high: 0, critical: 0 })).status).toBe("ok");
    expect(npmAudit(audit({ low: 1, moderate: 2 })).detail).toBe("3 low or moderate");
    expect(npmAudit(audit({ moderate: 1, critical: 1 })).detail).toBe("1 high or critical, 2 in all");
  });
  it("fails when its output can't be read", () => {
    expect(npmAudit(null).status).toBe("fail");
    expect(npmAudit("npm ERR! network").status).toBe("fail");
    expect(npmAudit("{}").status).toBe("fail");
  });
});

describe("commandRow", () => {
  it("keeps the last line on success, without colours or the check's name", () => {
    const r = commandRow("repo", "x", true, "\x1b[32mstarting\x1b[0m\ncheck-sensitive: OK (3 files)\n\n");
    expect(r).toEqual({ part: "repo", label: "x", status: "ok", detail: "OK (3 files)" });
  });
  it("picks the summary line when given one, and squeezes its spaces", () => {
    const r = commandRow("quality", "Tests", true, " Test Files  3 passed (3)\n      Tests  12 passed (12)\n   Duration  1.2s\n", /^Tests\s+\d/);
    expect(r.detail).toBe("Tests 12 passed (12)");
    expect(commandRow("quality", "x", true, "only line\n", /nothing matches/).detail).toBe("only line");
  });

  it("warns when a passing command reported warnings", () => {
    expect(commandRow("quality", "Lint", true, "✖ 1 problem (0 errors, 1 warning)\n").status).toBe("warn");
    expect(commandRow("quality", "Lint", true, "✖ 3 problems (0 errors, 3 warnings)\n").status).toBe("warn");
    expect(commandRow("quality", "Lint", true, "0 warnings\n").status).toBe("ok");
    expect(commandRow("quality", "Lint", true, "\n")).toMatchObject({ status: "ok", detail: "passed" });
  });

  it("picks the first error-looking line on failure", () => {
    const r = commandRow("quality", "Tests", false, "running\n × adds up\n Tests 1 failed\n");
    expect(r.status).toBe("fail");
    expect(r.detail).toBe("× adds up");
  });
  it("falls back to the last line, or a plain word", () => {
    expect(commandRow("quality", "x", false, "something odd\n").detail).toBe("something odd");
    expect(commandRow("quality", "x", false, "").detail).toBe("failed");
  });
});

describe("formatAudit", () => {
  const rows: Row[] = [
    { part: "quality", label: "Tests", status: "ok", detail: "12 passed" },
    { part: "repo", label: "npm audit", status: "warn", detail: "1 low" },
    { part: "pc", label: "BitLocker (C:)", status: "fail", detail: "off" },
  ];

  it("starts with the completion reminder and numbers the parts", () => {
    const text = formatAudit(rows, ["quality", "repo", "pc"]);
    expect(text.split("\n")[0]).toMatch(/^1\. Completion: not automatic/);
    expect(text).toContain("2. Quality\n   OK    Tests  12 passed");
    expect(text).toContain("3. Privacy and security: repo\n   WARN  npm audit  1 low");
    expect(text).toContain("4. Privacy and security: this PC\n   FAIL  BitLocker (C:)  off");
    expect(text.trim().split("\n").at(-1)).toBe("Audit FAILED: 1 ok, 1 warnings, 1 failures.");
  });

  it("leaves out skipped parts and renumbers", () => {
    const text = formatAudit(rows.slice(1), ["repo", "pc"]);
    expect(text).not.toContain("Quality");
    expect(text).toContain("2. Privacy and security: repo");
  });

  it("passes when nothing failed, and counts skips", () => {
    const ok: Row[] = [{ part: "pc", label: "x", status: "skip", detail: "" }, { part: "pc", label: "y", status: "warn", detail: "" }];
    expect(auditFailed(ok)).toBe(false);
    expect(auditFailed(rows)).toBe(true);
    expect(formatAudit(ok, ["pc"])).toContain("Audit passed: 0 ok, 1 warnings, 0 failures, 1 skipped.");
  });
});
