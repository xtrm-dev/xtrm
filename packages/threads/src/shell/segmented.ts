import { cn } from "@/lib/utils"

export const SEGMENTED_TRACK = "flex items-center gap-0.5 rounded-sm bg-control p-0.5"

/** A 6px label inset fits the Sidebar and Chat options inside the default settings popover. */
export function segmentedItem(selected: boolean): string {
  return cn(
    "h-6 rounded-[4px] px-1.5 text-[12px] leading-4 font-normal whitespace-nowrap text-ink-muted outline-none transition-colors hover:text-ink focus-visible:ring-2 focus-visible:ring-accent/40",
    selected && "bg-segment font-medium text-ink shadow-[0_0_0_1px_var(--x-border-muted)]",
  )
}
