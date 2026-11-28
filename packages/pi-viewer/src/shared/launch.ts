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

/**
 * Why codex cannot take a window or pane placement (§3.3): `xt codex` has --window but no --session, --pane
 * or --layout, so with no tmux client it can only start a new session. CORE-2829 gives it the pi flags.
 */
export const CODEX_PLACEMENT_REASON = "Codex starts only as a new session until CORE-2829"

/** Why a runtime cannot launch at a placement, or null when it can (§3.3, contract XTRM-1165). */
export function placementRefusal(runtime: Runtime, placement: LaunchPlacement): string | null {
  return runtime === "codex" && placement.kind !== "session" ? CODEX_PLACEMENT_REASON : null
}

/**
 * The placement refusals xt reports in its outcome object since CORE-2826 (core cli/src/utils/tmux-placement.ts),
 * in plain words for the launch card. The viewer always names the session, so these mean the target was not
 * resolvable when xt read it.
 */
export const REFUSAL_TEXT: Readonly<Record<string, string>> = {
  pane_target_requires_session: "xt could not find the session of the window this pane was meant for. Choose the window again in Placement.",
  window_requires_session: "xt could not find the session the new window was meant for. Choose the session again in Placement.",
  workers_requires_session: "xt could not find a session for the workers window. Choose a session in Placement.",
}

/** The plain-words text of an xt refusal code, or null for a code that is not a placement refusal. */
export function refusalText(code: string | null | undefined): string | null {
  return code ? (REFUSAL_TEXT[code] ?? null) : null
}

/** The tmux layouts --layout accepts (tmux select-layout's named layouts). */
export const LAYOUTS = ["tiled", "even-horizontal", "even-vertical", "main-horizontal", "main-vertical"] as const

/**
 * `xt <runtime> [name] --no-attach --json <placement> [--role] [--issue] [--model] [--base] [--prompt]`.
 * A window or pane always names its session (`--session <s>`, `--pane <s>:<w>`): the viewer has no tmux
 * client, so xt cannot infer one (CORE-2826).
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
