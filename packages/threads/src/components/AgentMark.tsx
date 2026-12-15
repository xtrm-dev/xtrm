import { monogram } from "@/lib/format"
import { roleTone } from "@/components/RoleChip"
import { cn } from "@/lib/utils"

/**
 * The agent's tile: the 24 px mark at the start of a turn (`ChannelView.tsx`, design note
 * docs/design/specialist-events.md §4.1). One component, so a specialist's lifecycle row and an
 * agent's turn draw the same mark and the thread keeps one column (tile 24 + `gap-3` 12 = 36 px).
 *
 * The tile takes its colour from the role's own tokens (operator, 2026-12-15), the same three the
 * RoleChip paints: manager `--x-role-manager` blue, lead `--x-role-lead` green, worker
 * `--x-role-worker` grey, and anything else stays on `--x-control` (the specialist chip's own pair).
 * The monogram is Figtree, normal weight (`--font-sans`), not the mono face (operator, 2026-12-15).
 */
export function AgentMark({
  name,
  role,
  className,
}: {
  name: string
  role?: string | null
  /** The tile's top offset; a turn's tile sits on the sender line inside the bubble, not on a bare row. */
  className?: string
}) {
  const tone = roleTone(role)
  return (
    <div
      data-slot="agent-mark"
      data-role-tone={tone}
      className={cn(
        "flex size-6 shrink-0 items-center justify-center rounded-md text-2xs",
        tone === "manager"
          ? "bg-role-manager text-white"
          : tone === "lead"
            ? "bg-role-lead text-white"
            : tone === "worker"
              ? "bg-role-worker text-white"
              : "bg-control text-ink-muted",
        className ?? "mt-0.5",
      )}
    >
      {monogram(name)}
    </div>
  )
}
