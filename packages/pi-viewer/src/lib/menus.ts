// Row context menus as data (XTRM-1160; design note XTRM-1078 §5.2, after t3code's
// threadActionMenu.logic.ts). One pure builder per row kind feeds the Base UI menu and the tests.
//
// P1 ships the copy items and, per the lead's ruling A of 2026-11-28, each row's create item
// disabled with the reason "coming with launch (P2)". Move and close items arrive in P3 and P4.
import type { IconName } from "@/shell/icon"

export const P2_REASON = "coming with launch (P2)"

export type MenuAction =
  | { kind: "copy"; text: string }
  | { kind: "collapse-all" }
  | { kind: "expand-all" }
  | { kind: "create" }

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

function create(id: string, label: string, icon: IconName): MenuItem {
  return { type: "item", id, label, icon, detail: P2_REASON, disabled: true, action: { kind: "create" } }
}

function copy(id: string, label: string, text: string): MenuItem {
  return { type: "item", id, label, detail: text, action: { kind: "copy", text } }
}

/** The menu for one row. Items name the structure they create (operator ruling, 2026-11-28). */
export function menuFor(target: MenuTarget): MenuEntry[] {
  switch (target.kind) {
    case "sessions":
      return [
        create("new-session", "New session", "session"),
        sep,
        { type: "item", id: "collapse-all", label: "Collapse all", icon: "foldAll", action: { kind: "collapse-all" } },
        { type: "item", id: "expand-all", label: "Expand all", icon: "unfoldAll", action: { kind: "expand-all" } },
      ]
    case "session":
      return [
        create("new-window", `New window in ${target.session}`, "window"),
        sep,
        { ...copy("copy-session", "Copy session name", target.session), icon: "copy", detail: undefined },
      ]
    case "window": {
      const ref = `${target.session}:${target.windowIndex}`
      return [create("add-pane", "Add pane to this window", "split"), sep, { ...copy("copy-target", "Copy target", ref), icon: "copy" }]
    }
    case "pane": {
      // The worktree is the pane's path; the cwd stands in only when @agent_worktree is unset (lead, 2026-11-28).
      const items: MenuItem[] = [
        copy("copy-pane-id", "Pane id", target.paneId),
        copy("copy-path", target.worktree ? "Worktree path" : "Path", target.worktree ?? target.cwd),
      ]
      if (target.branch) items.push(copy("copy-branch", "Branch", target.branch))
      return [
        create("add-pane-beside", "Add pane beside", "split"),
        sep,
        { type: "submenu", id: "copy", label: "Copy", icon: "copy", items },
      ]
    }
  }
}

/** The tooltip of each row's "+" (design note §5.1), with the P1 reason while launch is absent. */
export function plusLabel(kind: "sessions" | "session" | "window"): string {
  const base = kind === "sessions" ? "New thread in new session" : kind === "session" ? "New thread in new window" : "New thread in this window"
  return `${base} · ${P2_REASON}`
}
