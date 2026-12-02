// Where the New-thread draft row sits in the sidebar (XTRM-1168; design note XTRM-1078 §5.3). Pure: it reads
// the flattened rows the tree renders and a placement, and answers "at the top" or "after this row, at this
// level". The tests read it directly.
import type { LaunchPlacement } from "../shared/launch.ts"
import type { FlatRow } from "./tree.ts"

export type DraftSlot = { at: "top" } | { at: "after"; key: string; level: 2 | 3 }

/** The draft row's state: a static hollow dot while it is a draft, a spinner while the launch runs. */
export type DraftRowState = "idle" | "starting"

const sessionOf = (row: FlatRow) => (row.node.kind === "session" ? row.node.name : row.node.session)
const windowOf = (row: FlatRow) => (row.node.kind === "window" ? row.node.index : row.node.kind === "pane" ? row.node.agent.windowIndex : null)

/**
 * The draft row's place for a placement:
 * - a new session: at the top of the tree;
 * - a new window: the last child of its session;
 * - a pane: the last child of its window, or, when the window has no row (one agent), right after that agent's
 *   row, at the same level;
 * - a collapsed session or window: right under its row, so the draft stays visible without expanding it;
 * - a session or window the tree does not show (no agent in it): at the top, as a new session's is.
 */
export function draftSlot(rows: readonly FlatRow[], placement: LaunchPlacement): DraftSlot {
  if (placement.kind === "session") return { at: "top" }
  const inSession = rows.filter((row) => {
    const node = row.node.kind === "specialist" ? row.node.pane : row.node
    return node.location.localActions && sessionOf(row) === placement.session
  })
  const sessionRow = inSession.find((row) => row.node.kind === "session")
  if (!sessionRow) return { at: "top" }
  // A collapsed session shows only its own row, so `last` is that row; a collapsed window shows no panes, so
  // the slot falls back to the window row. Both keep the draft right under the collapsed group.
  const last = inSession.at(-1)!
  if (placement.kind === "window") return { at: "after", key: last.key, level: 2 }

  const windowRow = inSession.find((row) => row.node.kind === "window" && row.node.index === placement.window)
  if (windowRow) {
    const inWindow = inSession.filter((row) => row.level === 3 && windowOf(row) === placement.window)
    return { at: "after", key: (inWindow.at(-1) ?? windowRow).key, level: 3 }
  }
  const lone = inSession.find((row) => row.node.kind === "pane" && row.level === 2 && windowOf(row) === placement.window)
  if (lone) return { at: "after", key: lone.key, level: 2 }
  // A window without an agent: the end of its session's rows.
  return { at: "after", key: last.key, level: 2 }
}
