// The move request, shared by the route (server/move.ts) and the row menus (src/lib/menus.ts), so the menu
// builds exactly the body the route validates (XTRM-1166; design note XTRM-1078 §5.5, §6). Pure types.

/** Where a pane or a window goes. */
export type MoveTo =
  /** Pane: join the window with this tmux id (join-pane), then tile it. */
  | { kind: "window"; windowId: string }
  /** Pane: a window of its own in this session (break-pane), optionally named. */
  | { kind: "new-window"; session: string; name?: string }
  /** Window: to this session (move-window). */
  | { kind: "session"; session: string }
  /** Pane or window: a new tmux session, optionally named. */
  | { kind: "new-session"; name?: string }

export type MoveRequest = { paneId: string; to: MoveTo } | { windowId: string; to: MoveTo }

/** The answer of POST /api/move: where the pane or window is now, and the body that moves it back. */
export interface MoveAnswer {
  status: "ok"
  paneId: string | null
  windowId: string
  session: string
  window: number
  windowName: string
  undo: MoveRequest
  /** tmux messages from steps that exited non-zero although the move landed (a tmux.conf hook). */
  warnings?: string[]
}
