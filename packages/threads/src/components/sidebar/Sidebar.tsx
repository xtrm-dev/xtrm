import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { HalfSwitch } from "@/shell/HalfSwitch"
import { IconButton } from "@/shell/IconButton"
import { modShortcut } from "@/shell/layout"
import type { Scope } from "@/lib/scope"
import { fetchTopology, type TopologyPayload } from "@/lib/api"
import { copyText } from "@/lib/clipboard"
import { type ActivationMenuAction, type MenuAction } from "@/lib/menus"
import { draftSlot, type DraftRowState } from "@/lib/draft-row"
import { readStored, writeStored } from "@/lib/storage"
import { buildTree, flatten } from "@/lib/tree"
import type { LaunchPlacement } from "@/shared/launch"
import { OverlayScrollbar } from "@/components/ui/overlay-scrollbar"
import type { MoveRequest } from "@/shared/move"
import type { ChatWidth } from "@/lib/chat-width"
import type { ViewerAgent, ViewerSession } from "@/shared/types"

import { loadRowMenu, MenuRow, onRowMenuFailure, useRowMenuIdlePreload } from "./MenuRow"
import { DraftRow } from "./DraftRow"
import { ActionRow } from "./ActionRow"
import { SessionTree } from "./SessionTree"
import { SystemFooter } from "./SystemFooter"

const STORAGE_KEY = "threads-sidebar"

/** The keys a stored preference list holds, or an empty set when storage is blocked or holds garbage. */
function readKeys(field: "closed" | "open"): Set<string> {
  try {
    const parsed: unknown = JSON.parse(readStored(STORAGE_KEY) ?? "null")
    if (typeof parsed === "object" && parsed !== null) {
      const list = (parsed as Record<string, unknown>)[field]
      if (Array.isArray(list)) return new Set(list.filter((key): key is string => typeof key === "string"))
    }
  } catch {
    // storage can be blocked or hold garbage; start from the defaults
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
  localHostId,
  controlReady = true,
  scope,
  onSelect,
  onCollapse,
  onNewThread,
  onMove,
  onCloseThread,
  onActivationControl,
  flashKey = null,
  draftRow = null,
  onNotice,
  emptyText,
  onToggleGraph,
  graphOpen = false,
  activationKey = null,
  onSelectActivation,
  theme,
  onThemeChange,
  chatWidth,
  onChatWidthChange,
}: {
  sessions: ViewerSession[]
  localHostId?: string | null
  controlReady?: boolean
  scope: Scope | null
  onSelect: (scope: Scope) => void
  onCollapse: () => void
  /** Opens the New-thread draft prefilled with a placement: entry points c, b, a and a' (design note §5.1). */
  onNewThread?: (placement: LaunchPlacement) => void
  /** Runs a Move menu item (design note §5.5): the /api/move body and the destination in words. */
  onMove?: (request: MoveRequest, to: string) => void
  /** Close thread… on an agent row (XTRM-1172): opens the close dialog for that pane. */
  onCloseThread?: (paneId: string) => void
  /** The activation's own controls (§5.8): the runtime's channel, reached by its menu. */
  onActivationControl?: (action: ActivationMenuAction) => void
  /** The row that just arrived by a move, which fades in once. */
  flashKey?: string | null
  /** The open draft's placement and state: the tree shows its dashed draft row there (design note §5.3). */
  draftRow?: { placement: LaunchPlacement; state: DraftRowState } | null
  /** Shows a short result line to the user (a failed copy, XTRM-1162 item 5). */
  onNotice?: (text: string) => void
  /** Why the tree is empty, when the server knows (no tmux server, and on which socket: XTRM-1162 item 2). */
  emptyText?: string | null
  /** Opens or closes the agent graph (XTRM-1181, design note §4.1); the button shows pressed while it is open. */
  onToggleGraph?: () => void
  graphOpen?: boolean
  /** The specialist activation the main pane shows, so its row reads as selected (XTRM-1062 §5.3). */
  activationKey?: string | null
  /** Selects an activation: the main pane shows its transcript read-only. */
  onSelectActivation?: (agent: ViewerAgent, activationId: string, key: string) => void
  /** The theme and the appearance settings: the bottom popover owns them since 2026-12-01. */
  theme: "light" | "dark"
  onThemeChange: (theme: "light" | "dark") => void
  chatWidth: ChatWidth
  onChatWidthChange: (width: ChatWidth) => void
}) {
  const [closed, setClosed] = useState<Set<string>>(() => readKeys("closed"))
  // The nests the operator opened explicitly (design note §5.1). A nest is open by default while a child
  // is live; an explicit open keeps it open after the child settles, an explicit close hides it.
  const [open, setOpen] = useState<Set<string>>(() => readKeys("open"))

  useEffect(() => {
    writeStored(STORAGE_KEY, JSON.stringify({ closed: [...closed], open: [...open] }))
  }, [closed, open])

  const tree = useMemo(() => buildTree(sessions, localHostId), [sessions, localHostId])
  const treeScrollRef = useRef<HTMLDivElement | null>(null)
  // The Move submenus list tmux's own windows, the Placement picker's source (/api/topology), read again on
  // every discovery poll so a move or a new window shows up in the next menu.
  const [tmuxWindows, setTmuxWindows] = useState<TopologyPayload["windows"] | null>(null)
  useEffect(() => {
    let live = true
    void fetchTopology().then(
      (topology) => live && setTmuxWindows(topology.windows.length ? topology.windows : null),
      () => undefined,
    )
    return () => {
      live = false
    }
  }, [sessions])
  const toggleGroup = useCallback((key: string, opened: boolean) => {
    setClosed((previous) => {
      const next = new Set(previous)
      if (opened) next.delete(key)
      else next.add(key)
      return next
    })
    setOpen((previous) => {
      const next = new Set(previous)
      if (opened) next.add(key)
      else next.delete(key)
      return next
    })
  }, [])

  // Menu actions that act inside the viewer. Copy writes the clipboard; collapse and expand fold every
  // session and window group. A create item, or a row's "+", opens the draft at its placement.
  useRowMenuIdlePreload()
  useEffect(() => (onNotice ? onRowMenuFailure(onNotice) : undefined), [onNotice])

  const onMenuAction = useCallback(
    (action: MenuAction) => {
      // A refused clipboard (no permission, an insecure origin) is said, not swallowed (XTRM-1162 item 5).
      if (action.kind === "copy") void copyText(action.text, onNotice)
      else if (action.kind === "create") onNewThread?.(action.placement)
      else if (action.kind === "move") onMove?.(action.request, action.to)
      else if (action.kind === "close") onCloseThread?.(action.paneId)
      else if (action.kind === "activation-open" || action.kind === "activation-stop" || action.kind === "activation-retry") onActivationControl?.(action)
      else if (action.kind === "collapse-all") setClosed(new Set(tree.flatMap((session) => [session.key, ...session.windows.map((window) => window.key)])))
      else if (action.kind === "expand-all") setClosed(new Set())
    },
    [tree, onNewThread, onMove, onCloseThread, onActivationControl, onNotice],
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
      {/* Two action rows above the tree, not two 20px affordances on the header (operator, 2026-11-30):
          the "+" and the graph button each take a row of their own, in the header row's weight. */}
      {onNewThread ? <ActionRow testId="new-thread-row" icon="plus" label="New thread" onClick={() => onNewThread({ kind: "session" })} /> : null}
      {onToggleGraph ? <ActionRow testId="graph-button" icon="network" label="Agent graph" pressed={graphOpen} onClick={onToggleGraph} /> : null}
      {/* A half row of air between the actions and the tree's header (operator, 2026-11-30). */}
      <div data-testid="sidebar-actions-gap" aria-hidden className="h-2 shrink-0" />
      {/* The header is static since the New-thread row carries the create path (operator, 2026-11-30):
          the console's section header, text-xs in the secondary ink, and no count. It is not in the tab
          order and draws no affordance; a right-click or a long press still opens the session-scope
          menu, which is where Collapse all and Expand all live. */}
      <MenuRow
        anchor="sessions-header"
        target={{ kind: "sessions" }}
        onAction={onMenuAction}
        trigger={
          <div data-testid="sessions-header" className="mx-1 flex h-8 shrink-0 items-center px-2">
            {/* The console's SectionHeader (`packages/xtrm-app/src/ui/section.tsx:57`): text-xs medium.
                One step stronger ink than its faint: faint does not clear 4.5:1 on the sidebar plane. */}
            <h2 className="text-xs font-medium text-ink-muted">Sessions</h2>
          </div>
        }
      />
      <div ref={treeScrollRef} className="overlay-scroll min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-1 pr-2 pb-2">
        {/* A draft whose place is the top of the tree: a new session, or a session the tree does not show. */}
        {draftRow && draftSlot(flatten(tree, closed, open), draftRow.placement).at === "top" ? <DraftRow state={draftRow.state} /> : null}
        {tree.length ? (
          <SessionTree
            tree={tree}
            localHostId={localHostId}
            controlReady={controlReady}
            scope={scope}
            collapsed={closed}
            open={open}
            onToggle={toggleGroup}
            onSelect={onSelect}
            onMenuAction={onMenuAction}
            flashKey={flashKey}
            tmuxWindows={tmuxWindows}
            draftRow={draftRow}
            activationKey={activationKey}
            onSelectActivation={onSelectActivation}
          />
        ) : (
          <p data-testid="sidebar-empty" className="px-3 py-2 text-xs text-ink-faint">
            {emptyText ?? "No pi or claude agent in tmux."} Start one with New thread above.
          </p>
        )}
      </div>
      <OverlayScrollbar target={treeScrollRef} />
      {/* The console's bottom popover (packages/xtrm-app SourceFooter): the appearance settings the
          top bar used to carry now live at the foot of the sidebar (operator, 2026-12-01). */}
      <SystemFooter theme={theme} onThemeChange={onThemeChange} chatWidth={chatWidth} onChatWidthChange={onChatWidthChange} />
    </aside>
  )
}
