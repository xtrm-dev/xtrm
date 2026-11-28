// Row context menus as data (XTRM-1160; design note XTRM-1078 §5.2, after t3code's
// threadActionMenu.logic.ts). One pure builder per row kind feeds the Base UI menu and the tests.
//
// P1 shipped the copy items and each row's create item disabled (lead ruling A, 2026-11-28). P2 (XTRM-1163)
// enabled New session on the Sessions header; P2b (XTRM-1165, after CORE-2826) enables New window, Add pane
// and Add pane beside. Each create item opens the draft prefilled with its placement (§5.1). Move and close
// items arrive in P3 and P4.
import type { IconName } from "@/shell/icon"
import type { LaunchPlacement } from "../shared/launch.ts"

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

export interface MenuItem {
  type: "item"
  id: string
  label: string
  icon?: IconName
  /** Right-aligned quiet text: a value, a shortcut, or why the item is disabled. */
  detail?: string
  disabled?: boolean
  action: MenuAction
}

export interface MenuSubmenu {
  type: "submenu"
  id: string
  label: string
  icon?: IconName
  items: MenuItem[]
}

export type MenuEntry = MenuItem | MenuSubmenu | { type: "separator" }

export type MenuTarget =
  | { kind: "sessions" }
  | { kind: "session"; session: string }
  | { kind: "window"; session: string; windowIndex: number; windowName: string }
  | {
      kind: "pane"
      session: string
      windowIndex: number
      windowName: string
      paneId: string
      cwd: string
      worktree: string | null
      branch: string | null
    }

const sep = { type: "separator" } as const

/** A create item: it opens the New-thread draft with this placement prefilled. */
function create(id: string, label: string, icon: IconName, placement: LaunchPlacement): MenuItem {
  return { type: "item", id, label, icon, action: { kind: "create", placement } }
}

function copy(id: string, label: string, text: string): MenuItem {
  return { type: "item", id, label, detail: text, action: { kind: "copy", text } }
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
        { ...copy("copy-session", "Copy session name", target.session), icon: "copy", detail: undefined },
      ]
    case "window": {
      const ref = `${target.session}:${target.windowIndex}`
      return [
        create("add-pane", "Add pane to this window", "split", { kind: "pane", session: target.session, window: target.windowIndex }),
        sep,
        { ...copy("copy-target", "Copy target", ref), icon: "copy" },
      ]
    }
    case "pane": {
      // The worktree is the pane's path; the cwd stands in only when @agent_worktree is unset (lead, 2026-11-28).
      const items: MenuItem[] = [
        copy("copy-pane-id", "Pane id", target.paneId),
        copy("copy-path", target.worktree ? "Worktree path" : "Path", target.worktree ?? target.cwd),
      ]
      if (target.branch) items.push(copy("copy-branch", "Branch", target.branch))
      return [
        create("add-pane-beside", "Add pane beside", "split", { kind: "pane", session: target.session, window: target.windowIndex }),
        sep,
        { type: "submenu", id: "copy", label: "Copy", icon: "copy", items },
      ]
    }
  }
}

/** The tooltip and aria-label of each row's "+" (design note §5.1). */
export function plusLabel(kind: "sessions" | "session" | "window"): string {
  if (kind === "sessions") return "New thread in new session"
  return kind === "session" ? "New thread in new window" : "New thread in this window"
}
