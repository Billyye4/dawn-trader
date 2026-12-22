import { spawn } from "node:child_process";
import path from "node:path";
import { isDemoDatabase } from "@/lib/env";
import type { SendAlert, SendResult } from "./deliver";
import type { AlertText } from "./kinds";

// Shows a Windows notification through scripts/notify.ps1. The text travels in
// two environment variables and the arguments never change, so no text can
// become part of a command. Nothing leaves this computer.

const TIMEOUT_MS = 15_000;
export const OFF_IN_WINDOWS = "Notifications are turned off in Windows.";
export const NOT_SHOWN = "Windows didn't show it.";

/** Windows PowerShell 5.1 by its full path: the notification needs it, and a lookalike earlier on PATH is never run. */
const powershell = () => path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

export interface ToastOptions {
  /** Only tests change these. */
  command?: string;
  args?: string[];
  timeoutMs?: number;
  platform?: NodeJS.Platform;
}

export function showToast(text: AlertText, options: ToastOptions = {}): Promise<SendResult> {
  if ((options.platform ?? process.platform) !== "win32") return Promise.resolve({ shown: false, error: "Alerts need Windows.", final: true });
  const args = options.args ?? ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.resolve("scripts/notify.ps1")];
  return new Promise((resolve) => {
    const child = spawn(options.command ?? powershell(), args, {
      env: { ...process.env, DAWN_NOTIFY_TITLE: text.title, DAWN_NOTIFY_BODY: text.body }, stdio: "ignore", windowsHide: true,
    });
    const timer = setTimeout(() => {
      child.kill();
      resolve({ shown: false, error: NOT_SHOWN });
    }, options.timeoutMs ?? TIMEOUT_MS);
    const done = (result: SendResult) => {
      clearTimeout(timer);
      resolve(result);
    };
    child.on("error", () => done({ shown: false, error: NOT_SHOWN }));
    child.on("close", (code) => done(code === 0 ? { shown: true } : { shown: false, error: code === 3 ? OFF_IN_WINDOWS : NOT_SHOWN }));
  });
}

export const DEMO_ERROR = "Demo mode doesn't show alerts.";

/** The sender for this database: a demo database records its alerts but never shows them. */
export function senderFor(databaseUrl: string, show: SendAlert = showToast): SendAlert {
  return isDemoDatabase(databaseUrl) ? async () => ({ shown: false, error: DEMO_ERROR, final: true }) : show;
}
