import type { ComponentProps } from "react";
import { ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * The browser's own menu, with Dawn's arrow. Browsers draw theirs against the
 * edge and ignore the padding, which looks off on a rounded box. The arrow is
 * only a picture: a click on it reaches the menu.
 */
export function Dropdown({ className, children, ...props }: ComponentProps<"select">) {
  return (
    <span className="relative inline-flex max-w-full">
      <select
        {...props}
        className={cn("h-11 w-full appearance-none truncate rounded-full border border-input bg-background pr-10 pl-4 outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60", className)}
      >
        {children}
      </select>
      <ChevronDown aria-hidden className="pointer-events-none absolute top-1/2 right-4 size-4 -translate-y-1/2 text-muted-foreground" />
    </span>
  );
}
