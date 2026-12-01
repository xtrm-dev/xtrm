// The tmux server the viewer talks to (XTRM-1160, design note XTRM-1078 §3.4).
//
// Resolved once at start: PI_VIEWER_TMUX_SOCKET when set, else the default socket of this user
// ($TMUX_TMPDIR or /tmp, then tmux-<uid>/default). The variable keeps its pre-rename name (XTRM-1219),
// so an operator's existing xTRM launch environment keeps working. An inherited $TMUX is never read: a viewer
// started from inside an agent's pane must not follow that pane's server, and every call names the
// server explicitly with -S.
import { join } from "node:path"

export function resolveTmuxSocket(
  env: Readonly<Record<string, string | undefined>> = process.env,
  uid: number = process.getuid?.() ?? 0,
): string {
  const explicit = env.PI_VIEWER_TMUX_SOCKET?.trim()
  if (explicit) return explicit
  const base = env.TMUX_TMPDIR?.trim() || "/tmp"
  return join(base, `tmux-${uid}`, "default")
}

export const TMUX_SOCKET = resolveTmuxSocket()

/** The argv for one tmux call on the viewer's server: `-S <socket>` first, then the command. */
export function tmuxArgs(args: readonly string[], socket: string = TMUX_SOCKET): string[] {
  return ["-S", socket, ...args]
}
