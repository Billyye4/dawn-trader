"use client";
import { useFormStatus } from "react-dom";
export function RunAgentButton({ disabled }: { disabled: boolean }) {
  const { pending } = useFormStatus();
  return <button disabled={disabled || pending} className="rounded-full bg-primary px-5 py-2.5 text-sm font-semibold text-primary-foreground disabled:opacity-50">
    {pending ? "Agent running..." : "Run suggestions"}
  </button>;
}
