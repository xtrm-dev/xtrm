import { Tooltip } from "radix-ui"

import { cn } from "@/lib/utils"
import { Icon } from "@/shell/icon"

/**
 * The "+" affordance (design note §5.1, operator ruling 2026-11-28): a pointer affordance only, out of the
 * tab order, labelled for its tooltip. In P1 it is present but disabled; the label carries the reason.
 */
export function PlusAffordance({ label, className }: { label: string; className?: string }) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>
        <button
          type="button"
          tabIndex={-1}
          aria-label={label}
          aria-disabled="true"
          data-plus=""
          onClick={(event) => {
            event.stopPropagation()
            event.preventDefault()
          }}
          onKeyDown={(event) => event.stopPropagation()}
          className={cn(
            "inline-flex size-5 shrink-0 cursor-default items-center justify-center rounded-[5px] text-ink-muted outline-none hover:bg-pressed hover:text-ink",
            className,
          )}
        >
          <Icon name="plus" size="xs" />
        </button>
      </Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content side="right" sideOffset={6} className="z-50 rounded-md bg-raised px-2 py-1 text-xs text-ink shadow-float">
          {label}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  )
}
