import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { Dropdown } from "@/components/Dropdown";

it("is a real menu with one arrow that clicks and screen readers pass over", () => {
  const html = renderToStaticMarkup(createElement(Dropdown, { id: "why", name: "reason", required: true, defaultValue: "b", className: "h-10" }, createElement("option", { value: "a" }, "A"), createElement("option", { value: "b" }, "B")));
  expect(html).toMatch(/<select[^>]*id="why"[^>]*name="reason"[^>]*required/);
  expect(html).toContain('<option value="b" selected="">B</option>');
  expect(html).toMatch(/<select[^>]*class="[^"]*appearance-none/); // hides the browser's own arrow
  expect(html).toMatch(/class="[^"]*\bh-10\b/);
  expect(html).not.toMatch(/\bh-11\b/); // the caller's height replaces the default
  const arrows = html.match(/<svg[^>]*>/g)!;
  expect(arrows).toHaveLength(1);
  expect(arrows[0]).toContain('aria-hidden="true"');
  expect(arrows[0]).toContain("pointer-events-none");
});

it("is the only native menu in the app, so every arrow lines up", () => {
  const files = readdirSync("src", { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".tsx"));
  expect(files.filter((f) => /<select\b/.test(readFileSync(path.join("src", f), "utf8"))).map((f) => path.basename(f))).toEqual(["Dropdown.tsx"]);
});
