"use client";
import { useFormStatus } from "react-dom";

export function RunButton() {
  const { pending } = useFormStatus();
  return <button disabled={pending} className="rounded-full bg-primary px-5 py-2.5 text-sm font-semibold text-primary-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60">
    {pending ? "Screening..." : "Run screen"}
  </button>;
}
