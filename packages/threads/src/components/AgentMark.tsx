import { monogram } from "@/lib/format"

/**
 * The agent's tile: the 24 px mark at the start of a turn (`ChannelView.tsx`, design note
 * docs/design/specialist-events.md §4.1). One component, so a specialist's lifecycle row and an
 * agent's turn draw the same mark and the thread keeps one column (tile 24 + `gap-3` 12 = 36 px).
 */
export function AgentMark({ name }: { name: string }) {
  return (
    <div data-slot="agent-mark" className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md bg-control font-mono text-2xs text-ink-muted">
      {monogram(name)}
    </div>
  )
}
