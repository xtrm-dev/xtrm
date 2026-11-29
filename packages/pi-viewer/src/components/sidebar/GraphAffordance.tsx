import { Tooltip } from "radix-ui"

import { cn } from "@/lib/utils"
import { Icon } from "@/shell/icon"

/** The agent graph shortcut, as its tooltip and the App listener spell it (XTRM-1181, design note §4.1). */
export const GRAPH_SHORTCUT = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? "") ? "⌃⌥G" : "Ctrl+Alt+G"

/**
 * The agent graph button on the Sessions header, left of the "+" (XTRM-1181, design note §4.1, G1/G4).
 * Same size and fills as the "+" beside it, and like it out of the tab order: the keyboard path is
 * Ctrl+Alt+G. Pressed while the graph is open.
 */
export function GraphAffordance({ open, onActivate }: { open: boolean; onActivate: () => void }) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>
        <button
          type="button"
          tabIndex={-1}
          aria-label="Agent graph"
          aria-pressed={open}
          data-testid="graph-button"
          onClick={(event) => {
            event.stopPropagation()
            event.preventDefault()
            onActivate()
          }}
          onKeyDown={(event) => event.stopPropagation()}
          className={cn(
            "ml-auto inline-flex size-5 shrink-0 items-center justify-center rounded-[5px] text-ink-muted outline-none hover:bg-pressed hover:text-ink",
            open && "bg-pressed text-ink",
          )}
        >
          <Icon name="network" size="xs" />
        </button>
      </Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content side="right" sideOffset={6} className="z-50 flex items-center gap-2 rounded-md bg-raised px-2 py-1 text-xs text-ink shadow-float">
          Agent graph
          <span className="text-ink-faint">{GRAPH_SHORTCUT}</span>
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  )
}
