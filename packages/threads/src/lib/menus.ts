// Row context menus as data (XTRM-1160; design note XTRM-1078 §5.2, after t3code's
// threadActionMenu.logic.ts). One pure builder per row kind feeds the Base UI menu and the tests.
//
// P1 shipped the copy items and each row's create item disabled (lead ruling A, 2026-11-28). P2 (XTRM-1163)
// enabled New session on the Sessions header; P2b (XTRM-1165, after CORE-2826) enables New window, Add pane
// and Add pane beside. Each create item opens the draft prefilled with its placement (§5.1). P4 (XTRM-1166)
// adds the Move submenus on agent, window and session rows (§5.2, §5.5); each item carries the exact
// /api/move body. P3 (XTRM-1172) adds Close thread… on agent rows (§5.2, §5.4): a danger item, last, after a
// separator; it opens the close dialog.
import type { IconName } from "@/shell/icon"
import type { AgentStatus } from "../shared/types.ts"
import { activationBlocked, activationLive, type ActivationPhase } from "../shared/specialists.ts"
import type { LaunchPlacement } from "../shared/launch.ts"
import type { MoveRequest } from "../shared/move.ts"

/**
 * The long press that opens a row menu on touch. Base UI's ContextMenu.Trigger has the same delay as an
 * internal constant with no prop; test/menus.test.ts pins the two together (#529 review).
 */
export const LONG_PRESS_MS = 500

export type MenuAction =
  | { kind: "copy"; text: string }
  | { kind: "collapse-all" }
  | { kind: "expand-all" }
  | { kind: "create"; placement: LaunchPlacement }
  /** A disabled item that only states why it is off. */
  | { kind: "none" }
  /** A move (§5.5): the /api/move body, and the destination in words for the Undo toast. */
  | { kind: "move"; request: MoveRequest; to: string }
  /** Close thread… (§5.4): opens the close dialog for this pane. */
  | { kind: "close"; paneId: string }
  /** Activation controls (§5.8): the runtime's own channel, never a guess. */
  | { kind: "activation-open"; paneId: string; activationId: string; rowKey: string }
  | { kind: "activation-stop"; paneId: string; activationId: string; specialist: string }
  | { kind: "activation-retry"; paneId: string; activationId: string }

/** The three actions a specialist row's menu can carry into the runtime (§5.6). */
export type ActivationMenuAction = Extract<MenuAction, { kind: "activation-open" | "activation-stop" | "activation-retry" }>

export interface MenuItem {
  type: "item"
  id: string
  label: string
  icon?: IconName
  /** Right-aligned quiet text: a value, a shortcut, or why the item is disabled. */
  detail?: string
  disabled?: boolean
  /** A destructive item: danger ink, always last after a separator (§5.2). */
  danger?: boolean
  action: MenuAction
}

export interface MenuSubmenu {
  type: "submenu"
  id: string
  label: string
  icon?: IconName
  items: (MenuItem | { type: "separator" })[]
}

export type MenuEntry = MenuItem | MenuSubmenu | { type: "separator" }

/**
 * A session and its windows: the places a Move submenu lists. They come from tmux itself (/api/topology, the
 * Placement picker's source), so windows without an agent are offered too (lead ruling on XTRM-1166).
 * `agent` is false for a window that holds no agent: it is a destination, but it cannot be moved itself.
 */
export interface MovePlace {
  session: string
  windows: { id: string; index: number; name: string; agent?: boolean }[]
}

export type MenuTarget =
  | { kind: "sessions" }
  | { kind: "session"; session: string; places?: MovePlace[] }
  | { kind: "window"; session: string; windowIndex: number; windowName: string; windowId?: string; places?: MovePlace[] }
  | {
      kind: "pane"
      session: string
      windowIndex: number
      windowName: string
      windowId?: string
      /** The pane is the only agent in its window (the tree's count). */
      alone?: boolean
      places?: MovePlace[]
      paneId: string
      cwd: string
      worktree: string | null
      branch: string | null
      /** The agent's state: Close thread… is off while it works (§5.2). */
      status?: AgentStatus
    }
  | {
      /** A specialist activation, a row of its own (§5.3, §5.8). */
      kind: "specialist"
      paneId: string
      rowKey: string
      activationId: string
      specialist: string
      phase: ActivationPhase
      /** The ask the runtime waits on, needed to offer Reply; null when there is none. */
      askMessageId: string | null
    }

const sep = { type: "separator" } as const

/** A create item: it opens the New-thread draft with this placement prefilled. */
function create(id: string, label: string, icon: IconName, placement: LaunchPlacement): MenuItem {
  return { type: "item", id, label, icon, action: { kind: "create", placement } }
}

function copy(id: string, label: string, text: string): MenuItem {
  return { type: "item", id, label, detail: text, action: { kind: "copy", text } }
}

const windowLabel = (w: { index: number; name: string }) => w.name || `window ${w.index}`

function move(id: string, label: string, request: MoveRequest, to: string): MenuItem {
  return { type: "item", id, label, action: { kind: "move", request, to } }
}

/**
 * Pane ▸ Move to ▸ (§5.2): the windows grouped by session, each group ending with "New window in <s>", then
 * "New session". The pane's own window is left out, and so is a new window in its own session when it
 * already has one to itself.
 */
function movePaneTo(paneId: string, session: string, windowId: string, alone: boolean, places: readonly MovePlace[]): MenuSubmenu {
  const items: MenuSubmenu["items"] = []
  for (const place of places) {
    const group: MenuItem[] = []
    for (const w of place.windows) {
      if (w.id === windowId) continue
      const to = `${place.session} › ${windowLabel(w)}`
      group.push(move(`move-to:${w.id}`, to, { paneId, to: { kind: "window", windowId: w.id } }, to))
    }
    if (!(alone && place.session === session)) {
      group.push(move(`move-new-window:${place.session}`, `New window in ${place.session}`, { paneId, to: { kind: "new-window", session: place.session } }, `a new window in ${place.session}`))
    }
    if (!group.length) continue
    if (items.length) items.push(sep)
    items.push(...group)
  }
  if (items.length) items.push(sep)
  items.push(move("move-new-session", "New session", { paneId, to: { kind: "new-session" } }, "a new session"))
  return { type: "submenu", id: "move", label: "Move to", icon: "window", items }
}

/** Window ▸ Move window to ▸ (§5.2): every other session, then "New session". */
function moveWindowTo(windowId: string, session: string, places: readonly MovePlace[]): MenuSubmenu {
  const items: MenuSubmenu["items"] = places
    .filter((place) => place.session !== session)
    .map((place) => move(`move-to:${place.session}`, place.session, { windowId, to: { kind: "session", session: place.session } }, place.session))
  if (items.length) items.push(sep)
  items.push(move("move-new-session", "New session", { windowId, to: { kind: "new-session" } }, "a new session"))
  return { type: "submenu", id: "move", label: "Move window to", icon: "session", items }
}

/** Session ▸ Move window here ▸ (§5.2): the windows of every other session. */
function moveWindowHere(session: string, places: readonly MovePlace[]): MenuEntry {
  const items: MenuItem[] = places
    .filter((place) => place.session !== session)
    .flatMap((place) =>
      place.windows.filter((w) => w.agent !== false).map((w) => move(`move-here:${w.id}`, `${place.session} › ${windowLabel(w)}`, { windowId: w.id, to: { kind: "session", session } }, session)),
    )
  if (!items.length) return { type: "item", id: "move-here", label: "Move window here", icon: "window", detail: "no window in another session", disabled: true, action: { kind: "none" } }
  return { type: "submenu", id: "move-here", label: "Move window here", icon: "window", items }
}

/** The menu for one row. Items name the structure they create (operator ruling, 2026-11-28). */
export function menuFor(target: MenuTarget): MenuEntry[] {
  switch (target.kind) {
    case "sessions":
      return [
        create("new-session", "New session", "session", { kind: "session" }),
        sep,
        { type: "item", id: "collapse-all", label: "Collapse all", icon: "foldAll", action: { kind: "collapse-all" } },
        { type: "item", id: "expand-all", label: "Expand all", icon: "unfoldAll", action: { kind: "expand-all" } },
      ]
    case "session":
      return [
        create("new-window", `New window in ${target.session}`, "window", { kind: "window", session: target.session }),
        sep,
        moveWindowHere(target.session, target.places ?? []),
        sep,
        { ...copy("copy-session", "Copy session name", target.session), icon: "copy", detail: undefined },
      ]
    case "window": {
      const ref = `${target.session}:${target.windowIndex}`
      const entries: MenuEntry[] = [create("add-pane", "Add pane to this window", "split", { kind: "pane", session: target.session, window: target.windowIndex })]
      if (target.windowId) entries.push(moveWindowTo(target.windowId, target.session, target.places ?? []))
      return [...entries, sep, { ...copy("copy-target", "Copy target", ref), icon: "copy" }]
    }
    case "specialist": {
      // The operator's row menu (2026-12-12): open, copy the id, then the controls the state allows,
      // and Stop last as the danger item (§5.2). Reply and Resume need text, so they open the
      // activation, where the runtime's own inputs already live; nothing is asked in a menu.
      const open = (id: string, label: string, icon: IconName): MenuItem => ({
        type: "item",
        id,
        label,
        icon,
        action: { kind: "activation-open", paneId: target.paneId, activationId: target.activationId, rowKey: target.rowKey },
      })
      const entries: MenuEntry[] = [open("open-activation", "Open activation", "open"), { ...copy("copy-activation", "Copy activation id", target.activationId), icon: "copy" }]
      const control: MenuEntry[] = []
      if (activationBlocked(target.phase) && target.askMessageId) control.push(open("reply-activation", "Reply to the ask…", "reply"))
      if (target.phase === "settled" || target.phase === "stopped" || target.phase === "waiting") control.push(open("resume-activation", "Resume…", "reply"))
      if (target.phase === "failed") {
        control.push({
          type: "item",
          id: "retry-activation",
          label: "Retry activation",
          icon: "retry",
          action: { kind: "activation-retry", paneId: target.paneId, activationId: target.activationId },
        })
      }
      const stoppable = activationLive(target.phase) || activationBlocked(target.phase)
      if (control.length) entries.push(sep, ...control)
      if (stoppable) {
        entries.push(sep, {
          type: "item",
          id: "stop-activation",
          label: "Stop activation…",
          icon: "stop",
          danger: true,
          action: { kind: "activation-stop", paneId: target.paneId, activationId: target.activationId, specialist: target.specialist },
        })
      }
      return entries
    }
    case "pane": {
      // The worktree is the pane's path; the cwd stands in only when @agent_worktree is unset (lead, 2026-11-28).
      const items: MenuItem[] = [
        copy("copy-pane-id", "Pane id", target.paneId),
        copy("copy-path", target.worktree ? "Worktree path" : "Path", target.worktree ?? target.cwd),
      ]
      if (target.branch) items.push(copy("copy-branch", "Branch", target.branch))
      const entries: MenuEntry[] = [create("add-pane-beside", "Add pane beside", "split", { kind: "pane", session: target.session, window: target.windowIndex })]
      if (target.windowId) entries.push(movePaneTo(target.paneId, target.session, target.windowId, target.alone ?? false, target.places ?? []))
      // Close thread… (§5.2, §5.4): danger, last, after a separator; a disabled item keeps its reason.
      const reason = !target.worktree ? "no worktree" : target.status === "working" ? "agent is working" : undefined
      const close: MenuItem = {
        type: "item",
        id: "close-thread",
        label: "Close thread…",
        icon: "trash",
        danger: true,
        ...(reason ? { disabled: true, detail: reason } : {}),
        action: { kind: "close", paneId: target.paneId },
      }
      return [...entries, sep, { type: "submenu", id: "copy", label: "Copy", icon: "copy", items }, sep, close]
    }
  }
}

/** The tooltip and aria-label of each row's "+" (design note §5.1). */
export function plusLabel(kind: "sessions" | "session" | "window"): string {
  if (kind === "sessions") return "New thread in new session"
  return kind === "session" ? "New thread in new window" : "New thread in this window"
}
