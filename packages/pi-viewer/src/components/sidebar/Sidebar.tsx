import { useCallback, useEffect, useMemo, useState } from "react"

import { HalfSwitch } from "@/shell/HalfSwitch"
import { IconButton } from "@/shell/IconButton"
import { modShortcut } from "@/shell/layout"
import type { Scope } from "@/lib/scope"
import { plusLabel, type MenuAction } from "@/lib/menus"
import { buildTree } from "@/lib/tree"
import type { ViewerSession } from "@/shared/types"

import { openMenuFromKeyboard } from "./menu-keys"
import { loadRowMenu, MenuRow, onRowMenuFailure, useRowMenuIdlePreload } from "./MenuRow"
import { PlusAffordance } from "./PlusAffordance"
import { SessionTree } from "./SessionTree"

const STORAGE_KEY = "pi-viewer-sidebar"

function readClosed(): Set<string> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null")
    if (typeof parsed === "object" && parsed !== null) {
      const closed = (parsed as Record<string, unknown>).closed
      if (Array.isArray(closed)) return new Set(closed.filter((key): key is string => typeof key === "string"))
    }
  } catch {
    // storage can be blocked or hold garbage; start open
  }
  return new Set()
}

/**
 * The sidebar content inside the console's container (src/shell/ConsoleShell.tsx): the console's
 * 44px header with the Work / Agent switcher and the collapse button, then the viewer's own
 * session > window > pane tree. Open, width and the narrow overlay belong to the shell; this
 * component keeps only which groups are folded, and persists that.
 */
export function Sidebar({
  sessions,
  scope,
  onSelect,
  onCollapse,
  onNewSession,
  draft = false,
  onNotice,
  emptyText,
}: {
  sessions: ViewerSession[]
  scope: Scope | null
  onSelect: (scope: Scope) => void
  onCollapse: () => void
  /** Opens the New-thread draft with a New session placement (entry point c, XTRM-1163). */
  onNewSession?: () => void
  /** A draft is open for a new session: the tree shows its dashed draft row (design note §5.3). */
  draft?: boolean
  /** Shows a short result line to the user (a failed copy, XTRM-1162 item 5). */
  onNotice?: (text: string) => void
  /** Why the tree is empty, when the server knows (no tmux server, and on which socket: XTRM-1162 item 2). */
  emptyText?: string | null
}) {
  const [closed, setClosed] = useState<Set<string>>(readClosed)

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ closed: [...closed] }))
    } catch {
      // keep the in-memory state
    }
  }, [closed])

  const tree = useMemo(() => buildTree(sessions), [sessions])
  const total = useMemo(() => tree.reduce((sum, session) => sum + session.count, 0), [tree])

  const toggleGroup = useCallback((key: string, open: boolean) => {
    setClosed((previous) => {
      const next = new Set(previous)
      if (open) next.delete(key)
      else next.add(key)
      return next
    })
  }, [])

  // Menu actions that act inside the viewer. Copy writes the clipboard; collapse and expand fold every
  // session and window group. Create items are disabled until launch lands (P2).
  useRowMenuIdlePreload()
  useEffect(() => (onNotice ? onRowMenuFailure(onNotice) : undefined), [onNotice])

  const onMenuAction = useCallback(
    (action: MenuAction) => {
      if (action.kind === "copy") {
        // A refused clipboard (no permission, an insecure origin) is said, not swallowed (XTRM-1162 item 5).
        const write = navigator.clipboard?.writeText(action.text)
        if (!write) onNotice?.("Copy failed: the clipboard is not available here")
        else void write.then(() => onNotice?.(`Copied ${action.text}`), () => onNotice?.("Copy failed: the browser refused the clipboard"))
      } else if (action.kind === "create") onNewSession?.()
      else if (action.kind === "collapse-all") setClosed(new Set(tree.flatMap((session) => [session.key, ...session.windows.map((window) => window.key)])))
      else if (action.kind === "expand-all") setClosed(new Set())
    },
    [tree, onNewSession, onNotice],
  )

  return (
    <aside
      aria-label="Sessions"
      data-testid="sidebar"
      // The menu chunk also starts loading on the first pointer or focus inside the sidebar (MenuRow.tsx).
      onPointerEnter={() => void loadRowMenu().catch(() => undefined)}
      onFocus={() => void loadRowMenu().catch(() => undefined)}
      className="flex h-full min-h-0 min-w-0 flex-col bg-sidebar">
      <div className="flex h-11 shrink-0 items-center gap-1.5 px-2">
        <HalfSwitch />
        <IconButton data-testid="sidebar-collapse" tooltipSide="right" icon="sidebar" label="Collapse sidebar" shortcut={modShortcut("B")} aria-expanded onClick={onCollapse} />
      </div>
      <MenuRow
        anchor="sessions-header"
        target={{ kind: "sessions" }}
        onAction={onMenuAction}
        trigger={
          <div
            data-testid="sessions-header"
            tabIndex={0}
            aria-label="Sessions, context menu with Shift+F10"
            onKeyDown={(event) => void openMenuFromKeyboard(event)}
            className="mx-1 flex h-8 shrink-0 items-center gap-1.5 rounded-md pr-1.5 pl-2 outline-none focus-visible:bg-hover"
          >
            {/* The console header row (xtrm-app AgentSidebar.tsx:223-224): text-sm medium in ink, count text-xs faint. */}
            <h2 className="text-sm font-medium text-ink">Sessions</h2>
            <span className="text-xs text-ink-faint tabular">{total || ""}</span>
            {/* Always visible (operator ruling 2026-11-28): the "+" on the fixed header adds a session. */}
            <PlusAffordance label={plusLabel("sessions")} className="ml-auto" onActivate={onNewSession} />
          </div>
        }
      />
      <div className="thin-scrollbar min-h-0 flex-1 overflow-y-auto px-1 pb-2">
        {draft ? (
          // The draft row at its placement (design note §5.3): a dashed row border and a static hollow dot;
          // the dot never spins here, so it cannot read as a loader.
          <div data-testid="draft-row" aria-hidden="true" className="mx-1 mb-0.5 flex h-8 items-center gap-2 rounded-md border border-dashed border-border-strong pl-3 text-sm text-ink-muted">
            <span className="size-[7px] shrink-0 rounded-full border border-ink-muted" />
            New thread
          </div>
        ) : null}
        {tree.length ? (
          <SessionTree tree={tree} scope={scope} collapsed={closed} onToggle={toggleGroup} onSelect={onSelect} onMenuAction={onMenuAction} />
        ) : (
          <p data-testid="sidebar-empty" className="px-3 py-2 text-xs text-ink-faint">
            {emptyText ?? "No pi or claude agent in tmux."} Start one with New session (+ above).
          </p>
        )}
      </div>
    </aside>
  )
}
