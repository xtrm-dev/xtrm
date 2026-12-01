import { cn } from "@/lib/utils"
import { Icon, type IconName } from "@/shell/icon"

/**
 * One full-width action row under the Sessions header: a leading glyph and a label, one 28px row.
 *
 * The geometry is the tree's own (geometry.ts `ROW_BASE`/`ROW_ONE_LINE`: h-7, px-2, gap-1.5, rounded-md,
 * the hover and focus fill), and the label takes the console sidebar's header-row weight
 * (xtrm-app AgentSidebar.tsx:238, `text-sm font-medium text-read`), so the two rows read as the head of
 * the tree rather than as controls floating on it.
 *
 * Unlike the "+" and the graph button it replaces (both `tabIndex={-1}` pointer affordances), this row is
 * a real button: it is the first thing a keyboard user meets in the sidebar, and Enter activates it.
 */
export function ActionRow({
  icon,
  label,
  testId,
  pressed,
  onClick,
}: {
  icon: IconName
  label: string
  testId?: string
  /** Set only for a toggle: renders `aria-pressed` and keeps the pressed fill while it is on. */
  pressed?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      aria-pressed={pressed}
      onClick={onClick}
      className={cn(
        "mx-1 flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-sm font-medium text-read outline-none transition-colors hover:bg-hover focus-visible:bg-hover",
        pressed && "bg-pressed",
      )}
    >
      <Icon name={icon} size="xs" className="shrink-0 text-icon-ink" />
      <span className="min-w-0 truncate">{label}</span>
    </button>
  )
}
