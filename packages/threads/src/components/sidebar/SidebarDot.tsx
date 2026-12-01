import { ShieldAlertIcon } from "lucide-react"

import { StatusDot } from "@/components/StatusDot"
import { SIDEBAR_DOT, SIDEBAR_DOT_SHOWN, SIDEBAR_MARK, sidebarDotLabel } from "@/lib/status-dot"
import type { AgentStatus } from "@/shared/types"
import { cn } from "@/lib/utils"

/**
 * The status carrier of a sidebar row: the shared status dot (src/components/StatusDot.tsx), wearing
 * the sidebar's classes from `SIDEBAR_DOT` for the 3:1 contrast floor of the sidebar plane. The dot
 * carries the state alone — the row's second line no longer repeats it — so the label and the tooltip
 * hold the word (`Working`, `Needs you`, `Quiet 16m`) and the row's aria-label includes it.
 *
 * `attention` is the one state that is not a dot: it draws the same shield the permission card carries,
 * in `danger`, on the same 14px slot (operator, 2026-12-01 — a worker waiting for approval must be
 * unmistakable, and the accent dot is also "working"'s hue). The slot never changes size, so the tree
 * does not shift when a state changes.
 *
 * An idle agent draws no dot: the absence is the state (operator 2026-11-26, XTRM-1058). The same box
 * stays in the tree as an empty slot, so a state change moves nothing, and the row's aria-label keeps
 * saying `Idle`.
 */
export function SidebarDot({
  status,
  note,
  className,
}: {
  status: AgentStatus
  /** The server's status note; the quiet state reads its age from it. */
  note?: string | null
  className?: string
}) {
  const label = sidebarDotLabel(status, note)
  if (!SIDEBAR_DOT_SHOWN[status]) {
    return <span aria-hidden data-testid="sidebar-dot-slot" className={cn("inline-flex size-3.5 shrink-0", className)} />
  }
  const shield = SIDEBAR_MARK[status] === "shield"
  return (
    <span
      data-testid="sidebar-dot"
      data-mark={shield ? "shield" : "dot"}
      role="img"
      aria-label={label}
      title={label}
      className={cn("inline-flex size-3.5 shrink-0 items-center justify-center", className)}
    >
      {shield ? (
        <ShieldAlertIcon data-testid="sidebar-dot-shield" className="size-3.5 shrink-0 text-danger" aria-hidden />
      ) : (
        <StatusDot status={status} className={SIDEBAR_DOT[status]} decorative />
      )}
    </span>
  )
}
