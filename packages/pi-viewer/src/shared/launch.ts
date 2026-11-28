// The launch request and its xt argv, shared by the server route (server/launch.ts) and the draft's
// Command disclosure, so the preview is the exact argv the route runs (design note XTRM-1078 §5.3, §6).
// Pure: no node or browser APIs.

export type Runtime = "claude" | "pi" | "codex"
export const RUNTIMES: readonly Runtime[] = ["claude", "pi", "codex"]

export type LaunchPlacement =
  | { kind: "session" }
  | { kind: "window"; session: string; windowName?: string }
  | { kind: "pane"; session: string; window: number; layout?: string }

export interface LaunchRequest {
  runtime: Runtime
  cwd: string
  name?: string
  prompt?: string
  role?: string
  issue?: string
  model?: string
  base?: string
  placement: LaunchPlacement
}

/** The console's rule (agent-host-ssh.ts ANTHROPIC_MODEL): no Anthropic model is launched with pi. */
export const ANTHROPIC_MODEL = /(^|\/)(anthropic|claude)|claude-/i

/** Why the window and pane placements are disabled until the launcher can place them (§3.4). */
export const PLACEMENT_REASON = "needs CORE-2826: xt cannot place a window or pane under --json yet"

/**
 * `xt <runtime> [name] --no-attach --json <placement> [--role] [--issue] [--model] [--base] [--prompt]`.
 * Window and pane argv keep --json, as the note's Command disclosure shows them (§5.3); the route refuses
 * them until CORE-2826 merges.
 */
export function launchArgv(request: LaunchRequest): string[] {
  const argv = ["xt", request.runtime]
  if (request.name) argv.push(request.name)
  argv.push("--no-attach", "--json")
  const placement = request.placement
  if (placement.kind === "session") {
    // codex has no --new-session; with no tmux client it starts a new session anyway (§3.3).
    if (request.runtime !== "codex") argv.push("--new-session")
  } else if (placement.kind === "window") {
    argv.push("--window", "--session", placement.session)
    if (placement.windowName) argv.push("--window-name", placement.windowName)
  } else {
    argv.push("--pane", `${placement.session}:${placement.window}`, "--layout", placement.layout ?? "tiled")
  }
  if (request.role) argv.push("--role", request.role)
  if (request.issue) argv.push("--issue", request.issue)
  if (request.model) argv.push("--model", request.model)
  if (request.base) argv.push("--base", request.base)
  if (request.prompt) argv.push("--prompt", request.prompt)
  return argv
}

/** A shell-readable rendering for the Copy button: each argument quoted only when it needs to be. */
export function shellLine(argv: readonly string[]): string {
  return argv.map((arg) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`)).join(" ")
}
