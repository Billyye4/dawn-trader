// @ts-check
// PostToolUse hook for a Dawn bridge run. Saves the raw tool result to its own
// file, so Dawn reads what the broker returned rather than the model's summary.
// One file per call avoids interleaved writes when calls run in parallel.

import { writeFileSync } from "node:fs";
import path from "node:path";
import { readStdin, runDir, safeId } from "./core.mjs";

try {
  const dir = runDir();
  const event = JSON.parse(await readStdin());
  const record = {
    tool_use_id: event.tool_use_id,
    tool_name: event.tool_name,
    tool_input: event.tool_input,
    tool_response: event.tool_response,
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
