import { cn } from "@/lib/utils"

import { INDENT_REM } from "./geometry"

/**
 * The New-thread draft row (design note XTRM-1078 §5.3, XTRM-1168): a dashed row border and a static hollow dot
 * while it is a draft; the dot becomes a spinner only while the launch runs (F5), so it never reads as a loader
 * before Enter. It sits at the draft's placement, indented to its level. It is not in the tree's tab order.
 */
export function DraftRow({ level = 1, state = "idle" }: { level?: 1 | 2 | 3; state?: "idle" | "starting" }) {
  return (
    <div
      data-testid="draft-row"
      data-draft-level={level}
      data-draft-state={state}
      aria-hidden="true"
      className="mx-1 mb-0.5 flex h-8 items-center gap-2 rounded-[var(--thread-radius-sidebar-row)] border border-dashed border-border-strong pl-3 text-sm text-ink-muted"
      style={{ marginLeft: `calc(0.25rem + ${(level - 1) * INDENT_REM}rem)` }}
    >
      <span
        className={cn(
          "size-[7px] shrink-0 rounded-full border border-ink-muted",
          state === "starting" && "size-[9px] animate-spin border-t-transparent motion-reduce:animate-none",
        )}
      />
      New thread
    </div>
  )
}
