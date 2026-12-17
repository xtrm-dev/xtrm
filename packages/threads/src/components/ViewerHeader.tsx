import { Breadcrumbs, type Crumb } from "@/components/Breadcrumbs"
import { RoleChip } from "@/components/RoleChip"
import { trailCrumbs, type Scope, type TrailCrumb } from "@/lib/scope"
import { IconButton } from "@/shell/IconButton"
import { modShortcut } from "@/shell/layout"
import { SEGMENTED_TRACK, segmentedItem } from "@/shell/segmented"

function Segmented({
  view,
  onChange,
}: {
  view: "channel" | "all"
  onChange: (view: "channel" | "all") => void
}) {
  return (
    <div className={SEGMENTED_TRACK} role="tablist" aria-label="View">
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
          className={segmentedItem(view === value)}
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
  inspector,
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
  inspector?: { expanded: boolean; onToggle: () => void }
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
        {inspector && <IconButton data-testid="inspector-toggle" icon="panelRight" label={inspector.expanded ? "Collapse inspector" : "Open inspector"} shortcut={modShortcut("I")} aria-expanded={inspector.expanded} aria-controls={inspector.expanded ? "thread-inspector" : undefined} onClick={inspector.onToggle} />}
      </div>
    </header>
  )
}
