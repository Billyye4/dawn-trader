// @ts-check
// PreToolUse hook for a Dawn bridge run. Allows only calls on the run's plan
// and denies everything else, including every non-Robinhood tool.
//
// Fails closed: any error exits 2, which blocks the call. The bridge also
// checks afterwards that every result it accepts was claimed here.

import { closeSync, openSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { decide, readStdin, runDir, safeId } from "./core.mjs";

try {
  const dir = runDir();
  writeFileSync(path.join(dir, "gate-ran"), "1");

  const plan = JSON.parse(readFileSync(path.join(dir, "plan.json"), "utf8"));
  const event = JSON.parse(await readStdin());
  const useId = safeId(event.tool_use_id);

  const decision = decide(plan, event, (slot) => {
    try {
      // "wx" fails if the file exists, so only one call can claim a slot.
      const fd = openSync(path.join(dir, `claim-${slot}`), "wx");
      writeFileSync(fd, useId);
      closeSync(fd);
      return true;
    } catch {
      return false;
    }
  });

  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: decision.allow ? "allow" : "deny",
        permissionDecisionReason: decision.allow ? "On Dawn's plan." : decision.reason,
      },
    }),
  );
  process.exit(0);
} catch (err) {
  process.stderr.write(`Dawn gate error: ${err instanceof Error ? err.message : err}\n`);
  process.exit(2);
}
