// The bar under the header, on every page, while the worker is off or stuck.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { WorkerNoticeView } from "@/components/shell/WorkerNoticeView";
import { readHeartbeat, workerState, type WorkerState } from "@/lib/worker/heartbeat";

const NOW = new Date("2026-12-28T15:10:00Z"); // 10:10 AM ET
const AT = new Date("2026-12-28T14:59:00Z");
const html = (worker: WorkerState, now = NOW) => renderToStaticMarkup(createElement(WorkerNoticeView, { worker, now }));
const text = (worker: WorkerState, now = NOW) => html(worker, now).replace(/<[^>]*>/g, "").replaceAll("&#x27;", "'");

describe("what it says", () => {
  it("nothing while the worker runs", () => {
    expect(html({ state: "running", since: AT, at: NOW })).toBe("");
  });
  it("red, with the time and the command, when it ended without being stopped", () => {
    const out = html({ state: "gone", at: AT });
    expect(out).toContain('role="alert"');
    expect(out).toContain("bg-loss/10");
    expect(text({ state: "gone", at: AT })).toMatch(/^The worker stopped responding.*since 9:59 AM\..*npm\.cmd run worker:task -- -Start\.$/);
  });
  it("red and different when a job is stuck", () => {
    const stuck = { state: "stuck", at: NOW, tickStartedAt: AT } as const;
    expect(html(stuck)).toContain('role="alert"');
    expect(text(stuck)).toMatch(/^A worker job looks stuck.*since 9:59 AM.*-- -Stop.*-- -Start/);
  });
  it("plain when it was stopped on purpose, or never ran", () => {
    for (const w of [{ state: "stopped", at: AT }, { state: "never" }] as const) {
      expect(html(w)).toContain('role="status"');
      expect(html(w)).not.toContain("loss");
      expect(text(w)).toContain("npm.cmd run worker:task -- -Start");
    }
    expect(text({ state: "stopped", at: AT })).toMatch(/^The worker is off.*on purpose.*since 9:59 AM/);
  });
  it("reads well for yesterday and earlier", () => {
    expect(text({ state: "gone", at: new Date("2026-12-27T14:59:00Z") })).toContain("since yesterday 9:59 AM.");
    expect(text({ state: "gone", at: new Date("2026-12-05T14:59:00Z") })).toContain("since Dec 5, 9:59 AM.");
  });
  it("doesn't change from minute to minute, so a screen reader isn't told again", () => {
    for (const w of [{ state: "gone", at: AT }, { state: "stuck", at: AT, tickStartedAt: AT }, { state: "stopped", at: AT }, { state: "never" }] as const) {
      expect(html(w, new Date(NOW.getTime() + 60_000))).toBe(html(w));
    }
  });
  it("has a name for screen readers", () => {
    const out = html({ state: "gone", at: AT });
    expect(out).toContain('aria-labelledby="worker-notice"');
    expect(out).toContain('id="worker-notice"');
    expect(out).toMatch(/<svg[^>]*aria-hidden="true"/);
  });
});

describe("on the pages", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "dawn-notice-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  afterEach(() => { vi.resetModules(); vi.unstubAllEnvs(); vi.doUnmock("next/server"); });

  async function notice(database: string) {
    vi.resetModules();
    vi.doMock("next/server", () => ({ connection: async () => {} }));
    vi.stubEnv("DATABASE_URL", `file:${path.join(dir, database)}`);
    const { WorkerNotice } = await import("@/components/shell/WorkerNotice");
    const element = await WorkerNotice();
    return element ? renderToStaticMarkup(element) : "";
  }
  const beat = (at: string, over = {}) => JSON.stringify({ pid: 5, startedAt: at, at, tickStartedAt: null, stoppedAt: null, ...over });

  it("reads the heartbeat next to the database, and clears once the worker reports again", async () => {
    const file = path.join(dir, "a.db.heartbeat");
    writeFileSync(file, beat("2026-12-01T00:00:00Z"));
    expect(await notice("a.db")).toContain("stopped responding");
    writeFileSync(file, beat(new Date().toISOString()));
    expect(await notice("a.db")).toBe("");
  });
  it("a missing or broken file never breaks the page", async () => {
    expect(await notice("none.db")).toContain("The worker isn&#x27;t on");
    writeFileSync(path.join(dir, "b.db.heartbeat"), "{");
    expect(await notice("b.db")).toContain("The worker isn&#x27;t on");
    expect(workerState(readHeartbeat(dir), NOW).state).toBe("never"); // a folder in its place
  });
  it("the demo has no worker, so it says nothing there unless a state was made up", async () => {
    expect(await notice("demo.db")).toBe("");
    writeFileSync(path.join(dir, "demo.db.heartbeat"), beat("2026-12-01T00:00:00Z"));
    expect(await notice("demo.db")).toContain("stopped responding");
  });
  it("is part of the layout all pages share, once, and can't hold a page up", () => {
    const layout = readFileSync("src/app/layout.tsx", "utf8");
    expect(layout).toMatch(/<Header \/>\s*<Suspense fallback=\{null\}>\s*<WorkerNotice \/>\s*<\/Suspense>\s*<main/);
    expect(readFileSync("src/app/page.tsx", "utf8")).not.toContain("WorkerAlert");
  });
});
