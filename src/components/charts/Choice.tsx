"use client";

/** A row of round buttons, one of them pressed. */
export function Choice<T extends string>({ label, options, value, onChange }: { label: string; options: readonly T[]; value: T; onChange: (value: T) => void }) {
  return (
    <div role="group" aria-label={label} className="flex rounded-full bg-background/60 p-1">
      {options.map((o) => (
        <button
          key={o}
          type="button"
          aria-pressed={value === o}
          onClick={() => onChange(o)}
          className={`min-h-9 min-w-11 rounded-full px-3 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring ${
            value === o ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground"
          }`}
        >
          {o}
        </button>
      ))}
    </div>
  );
}
