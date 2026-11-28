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

import { ANTHROPIC_MODEL, launchArgv, PLACEMENT_REASON, RUNTIMES, type LaunchRequest, type Runtime } from "../src/shared/launch.ts"

export { ANTHROPIC_MODEL, PLACEMENT_REASON, RUNTIMES, type LaunchRequest, type Runtime }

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
  // npm and npx put every node_modules/.bin up the tree first on PATH. xt would then resolve the repo's own
  // dev copies (verified 2026-11-28: the checkout's @jaggerxtrm/specialists 4.0.2 made xt refuse with
  // "Incompatible runtime combination"), so the child gets the PATH the operator's shell had.
  if (env.PATH) env.PATH = env.PATH.split(":").filter((dir) => dir && !/(^|\/)node_modules\/\.bin\/?$/.test(dir)).join(":")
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
  deps: {
    isDir: (path: string) => boolean
    /** The main checkout of the cwd's repository, or null when the cwd is not inside a git repository. */
    repoRoot: (path: string) => string | null
    socket: string
    env: Readonly<Record<string, string | undefined>>
  },
): LaunchPlan {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return fail(400, "invalid body")
  const b = body as Record<string, unknown>
  for (const key of Object.keys(b)) if (!BODY_KEYS.has(key)) return fail(400, `unknown launch field ${key}`)

  const runtime = b.runtime
  if (typeof runtime !== "string" || !RUNTIMES.includes(runtime as Runtime)) return fail(400, "runtime must be claude, pi or codex")

  const cwd = b.cwd
  if (typeof cwd !== "string" || !cwd.startsWith("/") || cwd.length > 4096 || CONTROL.test(cwd)) return fail(400, "cwd must be an absolute path")
  if (!deps.isDir(cwd)) return fail(400, `cwd ${cwd} is not a directory`)
  // The note's rule (§5.3 Repo picker): a directory in a git repo. xt would refuse later; the route refuses first.
  if (!deps.repoRoot(cwd)) return fail(400, `cwd ${cwd} is not inside a git repository`)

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

  const request: LaunchRequest = { runtime: runtime as Runtime, cwd, placement: { kind: "session" }, ...options }
  // The prompt is its own argv element after "--prompt"; a leading "-" is xt's to read (shared/launch.ts).
  return { ok: true, request, argv: launchArgv(request), env: launchEnv(deps.env, deps.socket) }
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
      summary: cap(typeof o.summary === "string" ? o.summary : ok ? "started" : "launch failed"),
      session: typeof o.identity?.session_name === "string" ? o.identity.session_name : null,
      paneId: typeof o.identity?.pane_id === "string" ? o.identity.pane_id : null,
      worktree: typeof o.worktree?.path === "string" ? o.worktree.path : null,
      branch: typeof o.worktree?.branch === "string" ? o.worktree.branch : null,
      exit: null,
    }
  }
  const text = `${stdout}\n${stderr}`.split("\n").map((line) => stripAnsi(line).trim()).filter(Boolean)
  const at = text.findLastIndex((line) => line.startsWith("✗"))
  // A "✗ …:" line introduces its detail on the next lines; keep up to three of them.
  const summary = at < 0 ? text.at(-1) : text[at]!.endsWith(":") ? [text[at], ...text.slice(at + 1, at + 4)].join(" ") : text[at]
  return {
    status: "failed",
    reason_code: null,
    summary: cap(summary ?? "xt printed nothing"),
    session: null,
    paneId: null,
    worktree: null,
    branch: null,
    exit: exit ?? -1,
  }
}

/** The summary bound, as the outcome schema's: the audit line and the response never carry xt's whole output. */
export const SUMMARY_MAX = 240

function cap(text: string): string {
  return text.length > SUMMARY_MAX ? `${text.slice(0, SUMMARY_MAX - 1)}…` : text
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
