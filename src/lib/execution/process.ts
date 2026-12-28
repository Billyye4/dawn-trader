import { fork, type ChildProcess } from "node:child_process";
import path from "node:path";
import type { Loop } from "./loop";

// Starts and stops the order process (worker/orders.ts). If it ends by itself
// it's started again; if this process ends, however that happens, the channel
// between them closes and the order process stops after its current pass.

const RESTART_MS = 5_000;
/** A pass makes a few broker calls; one still going after this is ended. Anything it was sending is looked up at the next start. */
const STOP_MS = 60_000;

/** Its output passes through here: Windows ignores windowsHide for a program that shares this one's output (see runCli in cli-bridge.ts). */
const start = (env: NodeJS.ProcessEnv): ChildProcess => {
  const child = fork(path.resolve("worker/orders.ts"), [], { env, execArgv: ["--import", "tsx"], stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true });
  child.stdout?.pipe(process.stdout, { end: false });
  child.stderr?.pipe(process.stderr, { end: false });
  return child;
};

export function startOrderProcess(log: (line: string) => void, env: NodeJS.ProcessEnv = process.env, spawn: (env: NodeJS.ProcessEnv) => ChildProcess = start, restartMs = RESTART_MS): Loop {
  let child: ChildProcess;
  let ended: Promise<void>;
  let stopping = false;
  let timer: NodeJS.Timeout | undefined;
  const run = () => {
    child = spawn(env);
    ended = new Promise((resolve) => {
      let over = false;
      const end = (why: string) => {
        if (over) return;
        over = true;
        resolve();
        if (stopping) return;
        log(`order process ended (${why}), starting it again`);
        timer = setTimeout(run, restartMs);
      };
      child.once("exit", (code, signal) => end(signal ?? `exit code ${code}`));
      child.once("error", (error) => end(error.message));
    });
  };
  run();
  return {
    stop: async () => {
      stopping = true;
      clearTimeout(timer);
      if (child.connected) child.disconnect();
      const force = setTimeout(() => child.kill(), STOP_MS);
      await ended;
      clearTimeout(force);
    },
  };
}
