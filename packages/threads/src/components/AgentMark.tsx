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
 * `--x-role-worker` grey, and anything else uses `--x-agent-bubble` (the message plane).
 * The monogram is Figtree, normal weight (`--font-sans`), not the mono face (operator, 2026-12-15).
 */
export function AgentMark({
  name,
  role,
  sender = "header",
  className,
}: {
  name: string
  role?: string | null
  /** Bubble headers are inset; standalone lifecycle headers are not. */
  sender?: "bubble" | "header"
  className?: string
}) {
  const tone = roleTone(role)
  return (
    <div
      data-slot="agent-mark"
      data-role-tone={tone}
      data-sender-layout={sender}
      className={cn(
        "flex size-6 shrink-0 self-start items-center justify-center rounded-[var(--thread-radius-avatar)] font-normal text-2xs",
        tone === "manager"
          ? "bg-role-manager text-white"
          : tone === "lead"
            ? "bg-role-lead text-white"
            : tone === "worker"
              ? "bg-role-worker text-white"
              : "bg-[var(--x-agent-bubble)] text-ink-muted",
        className,
      )}
    >
      {monogram(name)}
    </div>
  )
}
