import { Tooltip } from "radix-ui"

import { cn } from "@/lib/utils"
import { Icon } from "@/shell/icon"

/**
 * The "+" affordance (design note §5.1, operator ruling 2026-11-28): a pointer affordance only, out of the
 * tab order, labelled for its tooltip. With `onActivate` it opens the draft (the Sessions header's, P2);
 * without it, it is present but disabled and the label carries the reason (window and pane rows until CORE-2826).
 */
export function PlusAffordance({ label, className, onActivate }: { label: string; className?: string; onActivate?: () => void }) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>
        <button
          type="button"
          tabIndex={-1}
          aria-label={label}
          aria-disabled={onActivate ? undefined : "true"}
          data-plus=""
          onClick={(event) => {
            event.stopPropagation()
            event.preventDefault()
            onActivate?.()
          }}
          onKeyDown={(event) => event.stopPropagation()}
          className={cn(
            "inline-flex size-5 shrink-0 items-center justify-center rounded-[5px] text-ink-muted outline-none hover:bg-pressed hover:text-ink",
            !onActivate && "cursor-default",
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
