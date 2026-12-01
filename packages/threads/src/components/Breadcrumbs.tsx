import { cn } from "@/lib/utils"
import { Icon, type IconName } from "@/shell/icon"

/**
 * The console's breadcrumb (packages/xtrm-app/src/ui/breadcrumbs.tsx, used in the issue drawer), copied
 * for the same reason the icon registry is: this package has no dependency on xtrm-app and the workspace
 * hoists no node_modules for it. The props, the `onClick && !last` rule that makes the last crumb text
 * rather than a button, and `aria-current="page"` on that last crumb stay the console's. Two things differ
 * on purpose: the wrapper is a `span` (these crumbs sit inside the bar's line, not a block of their own),
 * and the separator sits before every crumb but the first, where the console puts it after.
 */
export interface Crumb {
  key: string
  label: string
  icon?: IconName | null
  /** Absent on the crumb that is the current page: it is text, not a link. */
  onClick?: () => void
  title?: string
  testId?: string
}

export function Breadcrumbs({
  items,
  className,
  separatorClassName,
}: {
  items: Crumb[]
  className?: string
  separatorClassName?: string
}) {
  return (
    <nav aria-label="Breadcrumb" className={cn("flex min-w-0 items-center gap-1 leading-5", className)}>
      {items.map((item, index) => {
        const last = index === items.length - 1
        return (
          <span key={item.key} className="flex min-w-0 items-center gap-1">
            {index > 0 ? (
              // The separator sits on the baseline like the text, and carries no ink of its own beyond the faint step.
              <Icon name="chevronRight" size="xs" className={cn("shrink-0 text-ink-faint", separatorClassName)} />
            ) : null}
            {item.icon ? (
              // Every item sits on the bar's single 44px line box: the glyph is centred like the text beside it,
              // the way a sidebar row centres its host glyph and its name.
              <span className="flex shrink-0 items-center text-icon-ink">
                <Icon name={item.icon} size="xs" />
              </span>
            ) : null}
            {item.onClick && !last ? (
              <button
                type="button"
                onClick={item.onClick}
                title={item.title}
                className="min-w-0 truncate rounded-sm text-ink-muted transition-colors outline-none hover:text-ink focus-visible:ring-1 focus-visible:ring-ring"
              >
                {item.label}
              </button>
            ) : (
              <span
                aria-current={last ? "page" : undefined}
                title={item.title}
                data-testid={item.testId}
                className={cn("min-w-0 truncate", last ? "font-medium text-read" : "text-ink-muted")}
              >
                {item.label}
              </span>
            )}
          </span>
        )
      })}
    </nav>
  )
}
