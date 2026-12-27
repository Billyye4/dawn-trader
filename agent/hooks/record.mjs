// @ts-check
// PostToolUse hook for a Dawn bridge run. In an order run it also hears about calls
// that failed (PostToolUseFailure), whose result is the error's text, saved with
// failed: true. Saves the raw tool result to its own
// file, so Dawn reads what the broker returned rather than the model's summary.
// One file per call avoids interleaved writes when calls run in parallel.
//
// Large results arrive as a note pointing to a file the CLI saved (and deletes
// when the run ends), so the recorder reads that file now. See spillPath.

import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { readStdin, runDir, safeId, spillPath } from "./core.mjs";

try {
  const dir = runDir();
  const event = JSON.parse(await readStdin());
  const failed = event.hook_event_name === "PostToolUseFailure";
  let response = failed ? event.error : event.tool_response;
  let spilled = false;

  const configRoot = process.env.CLAUDE_CONFIG_DIR || path.join(homedir(), ".claude");
  const win = process.platform === "win32";
  const file = spillPath(response, String(event.tool_name), configRoot, path, win);
  if (file) {
    // Check again after resolving links, so a link can't point outside the folder.
    const real = realpathSync(file);
    const realRoot = realpathSync(configRoot) + path.sep;
    const norm = (/** @type {string} */ s) => (win ? s.toLowerCase() : s);
    if (!norm(real).startsWith(norm(realRoot)) || path.basename(real) !== path.basename(file)) {
      throw new Error("Saved result is outside the Claude config folder.");
    }
    response = readFileSync(real, "utf8");
    spilled = true;
  }

  const record = {
    tool_use_id: event.tool_use_id,
    tool_name: event.tool_name,
    tool_input: event.tool_input,
    tool_response: response,
    spilled,
    // An interrupted call may still have gone through, so it's no answer at all.
    ...(failed ? { failed, interrupted: event.is_interrupt === true } : {}),
  };
  writeFileSync(path.join(dir, `result-${safeId(event.tool_use_id)}.json`), JSON.stringify(record), {
    flag: "wx",
  });
  process.exit(0);
} catch (err) {
  // Recording can't block a call that already ran. The bridge treats a missing
  // result as a failed call.
  process.stderr.write(`Dawn recorder error: ${err instanceof Error ? err.message : err}\n`);
  process.exit(1);
}
