// POST /api/launch as pure functions (XTRM-1163; design note XTRM-1078 §3.2, §3.4, §5.3, §6).
//
// The route runs `xt <runtime> [name] --no-attach --json …` through execFile, argv only, never a shell.
// The validation rules are the console launch endpoint's (packages/xtrm-app/server/agent-host-ssh.ts
// `launchRequestError`): an absolute cwd, known options only, single-line values, no value starting with
// "-" except the prompt, no Anthropic model on pi. The child env is built from an allowlist plus
// XTRM_SESSION_SOCKET, and never carries TMUX: a fake TMUX corrupts @agent_parent_session, and an
// inherited env would stamp the launch with the viewer shell's issue and role (§3.4 conclusions 1 and 4).
// Identity is passed only as flags.
//
// P2 launches New session only. Window and pane placements wait for CORE-2826: under --json, xt ignores
// --pane and refuses --window (§3.4), so the route refuses them instead of reporting a wrong placement.
import { createHash } from "node:crypto"

export type Runtime = "claude" | "pi" | "codex"
export const RUNTIMES: readonly Runtime[] = ["claude", "pi", "codex"]

/** The console's rule (agent-host-ssh.ts ANTHROPIC_MODEL): no Anthropic model is launched with pi. */
export const ANTHROPIC_MODEL = /(^|\/)(anthropic|claude)|claude-/i

/** The reason the window and pane placements are refused until the launcher can place them. */
export const PLACEMENT_REASON = "needs CORE-2826: xt cannot place a window or pane under --json yet"

export interface LaunchRequest {
  runtime: Runtime
  cwd: string
  name?: string
  prompt?: string
  role?: string
  issue?: string
  model?: string
  base?: string
  placement: { kind: "session" }
}

export type LaunchPlan =
  | { ok: true; request: LaunchRequest; argv: string[]; env: Record<string, string> }
  | { ok: false; code: number; reason: string }

/** Branch-safe thread name: `xt <runtime> <name>` names the branch xt/<name> (§3.7). */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
/** A Substrate issue key, as the console's search reads one (search-rank.ts ISSUE_KEY). */
const ISSUE = /^[A-Za-z][A-Za-z0-9]*-\d+(?:\.\d+)*$/
const CONTROL = /[\u0000-\u001f\u007f]/
const OPTION_KEYS = ["name", "prompt", "role", "issue", "model", "base"] as const
const BODY_KEYS = new Set<string>(["runtime", "cwd", "placement", ...OPTION_KEYS])
const MAX_PROMPT = 20_000

/** Env names the child may inherit from the viewer (§3.4 conclusion 4). Nothing else crosses over. */
export const ENV_ALLOWLIST = ["HOME", "PATH", "USER", "LANG", "TMUX_TMPDIR"] as const

export function launchEnv(parent: Readonly<Record<string, string | undefined>>, socket: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const key of ENV_ALLOWLIST) {
    const value = parent[key]
    if (value) env[key] = value
  }
  env.XTRM_SESSION_SOCKET = socket
  return env
}

const fail = (code: number, reason: string): LaunchPlan => ({ ok: false, code, reason })

/**
 * Validates a launch body and builds its argv and env. `isDir` checks the cwd on this host; the route
 * passes a real stat, the tests a stub.
 */
export function launchPlan(
  body: unknown,
  deps: { isDir: (path: string) => boolean; socket: string; env: Readonly<Record<string, string | undefined>> },
): LaunchPlan {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return fail(400, "invalid body")
  const b = body as Record<string, unknown>
  for (const key of Object.keys(b)) if (!BODY_KEYS.has(key)) return fail(400, `unknown launch field ${key}`)

  const runtime = b.runtime
  if (typeof runtime !== "string" || !RUNTIMES.includes(runtime as Runtime)) return fail(400, "runtime must be claude, pi or codex")

  const cwd = b.cwd
  if (typeof cwd !== "string" || !cwd.startsWith("/") || cwd.length > 4096 || CONTROL.test(cwd)) return fail(400, "cwd must be an absolute path")
  if (!deps.isDir(cwd)) return fail(400, `cwd ${cwd} is not a directory`)

  const placement = b.placement
  if (typeof placement !== "object" || placement === null || Array.isArray(placement)) return fail(400, "placement must be an object")
  const kind = (placement as Record<string, unknown>).kind
  if (kind === "window" || kind === "pane") return fail(409, PLACEMENT_REASON)
  if (kind !== "session" || Object.keys(placement).length !== 1) return fail(400, "placement must be {kind: \"session\"}")

  const options: Partial<Record<(typeof OPTION_KEYS)[number], string>> = {}
  for (const key of OPTION_KEYS) {
    const raw = b[key]
    if (raw === undefined || raw === null || raw === "") continue
    if (typeof raw !== "string") return fail(400, `${key} must be a string`)
    const value = key === "prompt" ? raw.trim() : raw
    if (!value) continue
    const limit = key === "prompt" ? MAX_PROMPT : 1024
    if (value.length > limit) return fail(400, `${key} is too long`)
    if (key === "prompt" ? /[\u0000-\u0008\u000b-\u001f\u007f]/.test(value) : CONTROL.test(value)) return fail(400, `${key} must not contain control characters`)
    if (key !== "prompt" && value.startsWith("-")) return fail(400, `${key} must not start with "-"`)
    options[key] = value
  }
  if (options.name && !NAME.test(options.name)) return fail(400, "name must be letters, digits, dot, dash or underscore (max 64)")
  if (options.issue && !ISSUE.test(options.issue)) return fail(400, "issue must be an issue key such as XTRM-1078")
  if (runtime === "pi" && options.model && ANTHROPIC_MODEL.test(options.model)) return fail(400, "Anthropic models are not launched with pi")
  // With a role and an issue, xt renders the issue as the prompt and refuses --prompt (§3.7).
  if (options.role && options.issue && options.prompt) return fail(400, "with a role and an issue, the issue is the prompt")

  const argv = ["xt", runtime]
  if (options.name) argv.push(options.name)
  argv.push("--no-attach", "--json")
  // pi and claude take --new-session; codex has no such flag and starts a new session when no tmux
  // client is present, which is always the case here (§3.3).
  if (runtime !== "codex") argv.push("--new-session")
  if (options.role) argv.push("--role", options.role)
  if (options.issue) argv.push("--issue", options.issue)
  if (options.model) argv.push("--model", options.model)
  if (options.base) argv.push("--base", options.base)
  // The prompt goes last and after "--prompt" as its own argv element; a leading "-" is xt's to read.
  if (options.prompt) argv.push("--prompt", options.prompt)

  const request: LaunchRequest = { runtime: runtime as Runtime, cwd, placement: { kind: "session" }, ...options }
  return { ok: true, request, argv, env: launchEnv(deps.env, deps.socket) }
}

export interface LaunchOutcome {
  status: "ok" | "failed"
  reason_code: string | null
  summary: string
  session: string | null
  paneId: string | null
  worktree: string | null
  branch: string | null
  /** The exit status when xt printed no outcome object (CORE-2828), else null. */
  exit: number | null
}

/**
 * Reads xt's stdout. A `xtrm.command-outcome.v1` object is the result. Without one (CORE-2828: branch
 * and path collisions print plain text), the launch failed: the exit status and xt's own last "✗" line,
 * else its last non-empty line, stand in (§3.4 conclusion 6).
 */
export function readOutcome(stdout: string, stderr: string, exit: number | null): LaunchOutcome {
  const lines = stdout.split("\n").map((line) => line.trim()).filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!
    if (!line.startsWith("{")) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    const o = parsed as Record<string, any>
    if (o?.schema_version !== "xtrm.command-outcome.v1") continue
    const ok = o.status === "ok" && (exit === 0 || exit === null)
    return {
      status: ok ? "ok" : "failed",
      reason_code: typeof o.reason_code === "string" ? o.reason_code : null,
      summary: typeof o.summary === "string" ? o.summary : ok ? "started" : "launch failed",
      session: typeof o.identity?.session_name === "string" ? o.identity.session_name : null,
      paneId: typeof o.identity?.pane_id === "string" ? o.identity.pane_id : null,
      worktree: typeof o.worktree?.path === "string" ? o.worktree.path : null,
      branch: typeof o.worktree?.branch === "string" ? o.worktree.branch : null,
      exit: null,
    }
  }
  const text = `${stdout}\n${stderr}`.split("\n").map((line) => stripAnsi(line).trim()).filter(Boolean)
  const cross = [...text].reverse().find((line) => line.startsWith("✗"))
  return {
    status: "failed",
    reason_code: null,
    summary: cross ?? text.at(-1) ?? "xt printed nothing",
    session: null,
    paneId: null,
    worktree: null,
    branch: null,
    exit: exit ?? -1,
  }
}

function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "")
}

/** The audit form of an argv: the prompt is stored as its length and hash, never as text (§7). */
export function auditArgv(argv: readonly string[]): string[] {
  const out = [...argv]
  const at = out.indexOf("--prompt")
  if (at >= 0 && at + 1 < out.length) {
    const text = out[at + 1]!
    out[at + 1] = `<prompt len=${text.length} sha256=${createHash("sha256").update(text).digest("hex").slice(0, 16)}>`
  }
  return out
}
