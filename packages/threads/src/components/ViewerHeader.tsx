import { Breadcrumbs, type Crumb } from "@/components/Breadcrumbs"
import { RoleChip } from "@/components/RoleChip"
import { trailCrumbs, type Scope, type TrailCrumb } from "@/lib/scope"
import { cn } from "@/lib/utils"
import { IconButton } from "@/shell/IconButton"
import { modShortcut } from "@/shell/layout"

function Segmented({
  view,
  onChange,
}: {
  view: "channel" | "all"
  onChange: (view: "channel" | "all") => void
}) {
  return (
    <div className="flex items-center rounded-sm bg-control p-0.5" role="tablist" aria-label="View">
      {(
        [
          ["channel", "Channel"],
          ["all", "All events"],
        ] as const
      ).map(([value, label]) => (
        <button
          key={value}
          type="button"
          role="tab"
          aria-selected={view === value}
          onClick={() => onChange(value)}
          className={cn(
            "h-6 rounded-[4px] px-2 text-xs font-medium whitespace-nowrap transition-colors",
            view === value
              ? "bg-segment text-ink shadow-[0_0_0_1px_var(--x-border-muted)]"
              : "text-ink-muted hover:text-ink",
          )}
        >
          {label}
        </button>
      ))}
    </div>
  )
}


export function ViewerHeader({
  trail,
  role,
  onScopeSelect,
  view,
  onViewChange,
  sidebarOpen,
  onOpenSidebar,
  onNewThread,
}: {
  trail: TrailCrumb[]
  role: string | null
  onScopeSelect: (scope: Scope) => void
  view: "channel" | "all"
  onViewChange: (view: "channel" | "all") => void
  sidebarOpen: boolean
  onOpenSidebar: () => void
  /** The phone's top-bar "+": the sidebar is a drawer there, so the draft keeps a visible entry (design note §5.1, M2). */
  onNewThread?: () => void
}) {
  const crumbs: Crumb[] = trailCrumbs(trail, onScopeSelect).map((crumb, index) => ({
    ...crumb,
    // The leaf keeps the title's test id: the bar's one stable handle for "what am I looking at".
    testId: index === trail.length - 1 ? "scope-title" : undefined,
  }))
  return (
    // The console's top bar is 44px (h-11) and carries the sidebar reopen button while the sidebar is closed.
    <header className="flex h-11 shrink-0 items-center gap-3 px-3 sm:px-4" data-testid="top-bar">
      {sidebarOpen ? null : (
        <IconButton data-testid="sidebar-reopen" icon="sidebar" label="Open sidebar" shortcut={modShortcut("B")} aria-expanded={false} onClick={onOpenSidebar} />
      )}
      {onNewThread ? <IconButton data-testid="top-bar-new-thread" className="md:hidden" icon="plus" label="New thread" onClick={onNewThread} /> : null}
      <div className="flex min-w-0 items-center gap-2">
        {trail.length ? (
          <Breadcrumbs items={crumbs} className="text-sm" />
        ) : (
          <span className="truncate text-sm font-semibold text-ink" data-testid="scope-title">
            No agent
          </span>
        )}
        {role ? <RoleChip role={role} /> : null}
      </div>

      <div className="ml-auto flex items-center gap-2">
        <Segmented view={view} onChange={onViewChange} />
      </div>
    </header>
  )
}
