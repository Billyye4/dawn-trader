import { CircleAlert, OctagonAlert } from "lucide-react";
import { etWhen } from "@/lib/format";
import { WORKER_START, WORKER_STOP, type WorkerState } from "@/lib/worker/heartbeat";

/** Times are fixed ("since 9:59 AM"), not "5 minutes ago": the page refreshes every minute, and a screen reader would read each change out loud. */
function texts(w: Exclude<WorkerState, { state: "running" }>, now: Date) {
  const start = <code>{WORKER_START}</code>;
  const since = (then: Date) => etWhen(then, now).replace("Yesterday", "yesterday");
  switch (w.state) {
    case "gone":
      return {
        title: "The worker stopped responding",
        body: <>Dawn hasn&apos;t heard from it since {since(w.at)}. It wasn&apos;t stopped by hand, so it may have crashed, or the PC slept or restarted. Until it&apos;s back, prices, the portfolio, the unknown-order check, alerts and backups don&apos;t run. If it isn&apos;t back within 15 minutes, start it with {start}.</>,
      };
    case "stuck":
      return {
        title: "A worker job looks stuck",
        body: <>One job has been running since {since(w.tickStartedAt)}, so nothing else runs. Stop the worker with <code>{WORKER_STOP}</code>, then start it with {start}. If it doesn&apos;t stop, sign out of Windows and back in.</>,
      };
    case "stopped":
      return { title: "The worker is off", body: <>It was stopped on purpose, and has been off since {since(w.at)}. Prices, alerts and backups wait until you start it with {start}.</> };
    case "never":
      return { title: "The worker isn't on", body: <>It hasn&apos;t run yet, or Dawn can&apos;t read its state. Start it with {start}.</> };
  }
}

/** The bar under the header while the worker is off or stuck: red for a fault, plain when it was stopped on purpose. */
export function WorkerNoticeView({ worker, now }: { worker: WorkerState; now: Date }) {
  if (worker.state === "running") return null;
  const fault = worker.state === "gone" || worker.state === "stuck";
  const { title, body } = texts(worker, now);
  const Icon = fault ? OctagonAlert : CircleAlert;
  return (
    <div className="mx-auto w-full max-w-[1120px] px-5 pt-5 sm:px-8">
      <section
        role={fault ? "alert" : "status"}
        aria-labelledby="worker-notice"
        className={`flex items-start gap-3 rounded-[22px] border px-5 py-4 ${fault ? "border-loss/40 bg-loss/10" : "border-muted-foreground/15 bg-card"}`}
      >
        <Icon aria-hidden="true" className={`mt-0.5 size-[18px] shrink-0 ${fault ? "text-loss" : "text-muted-foreground"}`} />
        <div className="flex min-w-0 flex-col gap-1">
          <h2 id="worker-notice" className="font-medium">{title}</h2>
          <p className="text-sm text-muted-foreground [&_code]:break-words [&_code]:text-foreground/85">{body}</p>
        </div>
      </section>
    </div>
  );
}
