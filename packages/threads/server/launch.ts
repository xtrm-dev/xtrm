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
// Window and pane placements (XTRM-1165, after CORE-2826): the placement must name a session and window
// that a fresh read of the viewer's tmux server still lists (§6), and codex takes none of them (§3.3).
import { createHash } from "node:crypto"

import {
  ANTHROPIC_MODEL,
  CODEX_PLACEMENT_REASON,
  LAYOUTS,
  launchArgv,
  placementRefusal,
  RUNTIMES,
  type LaunchPlacement,
  type LaunchRequest,
  type Runtime,
} from "../src/shared/launch.ts"

export { ANTHROPIC_MODEL, CODEX_PLACEMENT_REASON, RUNTIMES, type LaunchRequest, type Runtime }

/** A window the viewer's tmux server lists now: the target check of a window or pane placement. */
export interface LiveWindow {
  session: string
  index: number
}

export type LaunchPlan =
  | {
      ok: true
      request: LaunchRequest
      argv: string[]
      env: Record<string, string>
      /**
       * Where xt runs: the main checkout of the cwd's repository (XTRM-1173). xt refuses to create a worktree
       * from inside a linked worktree ("Refusing to create nested worktree"), so a cwd inside one, such as the
       * preview's own worktree, is never xt's cwd. `request.cwd` keeps the path the draft asked for.
       */
      runCwd: string
    }
  | { ok: false; code: number; reason: string }

/** Branch-safe thread name: `xt <runtime> <name>` names the branch xt/<name> (§3.7). */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
/** A Substrate issue key, as the console's search reads one (search-rank.ts ISSUE_KEY). */
const ISSUE = /^[A-Za-z][A-Za-z0-9]*-\d+(?:\.\d+)*$/
const CONTROL = /[\u0000-\u001f\u007f]/
const OPTION_KEYS = ["name", "prompt", "role", "issue", "model", "base"] as const
const BODY_KEYS = new Set<string>(["runtime", "cwd", "placement", ...OPTION_KEYS])
const MAX_PROMPT = 20_000
/**
 * A tmux session or window name as a placement target: tmux itself refuses ":" and "." in a session name,
 * and a leading "=", "+", "%", "@" or "$" would make xt's tmux target an exact-match prefix, an offset or an
 * id instead of a name (#530 review). A leading "-" would read as a flag.
 */
const SESSION = /^[^\u0000-\u001f\u007f:.=+%@$-][^\u0000-\u001f\u007f:.]{0,127}$/
const WINDOW_NAME = /^[^\u0000-\u001f\u007f=+%@$-][^\u0000-\u001f\u007f]{0,127}$/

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
    /**
     * The windows of the viewer's tmux server, read fresh for this request; the route reads them only for a
     * window or pane placement. Null when the read failed.
     */
    windows?: readonly LiveWindow[] | null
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
  const runCwd = deps.repoRoot(cwd)
  if (!runCwd) return fail(400, `cwd ${cwd} is not inside a git repository`)

  const parsed = parsePlacement(b.placement)
  if (typeof parsed === "string") return fail(400, parsed)
  const refusal = placementRefusal(runtime as Runtime, parsed)
  if (refusal) return fail(409, refusal)
  const gone = targetGone(parsed, deps.windows)
  if (gone) return fail(409, gone)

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

  const request: LaunchRequest = { runtime: runtime as Runtime, cwd, placement: parsed, ...options }
  // The prompt is its own argv element after "--prompt"; a leading "-" is xt's to read (shared/launch.ts).
  return { ok: true, request, argv: launchArgv(request), env: launchEnv(deps.env, deps.socket), runCwd }
}

/** A placement body, or why it is invalid. Only the keys of its kind are accepted. */
export function parsePlacement(raw: unknown): LaunchPlacement | string {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return "placement must be an object"
  const p = raw as Record<string, unknown>
  const only = (keys: readonly string[]) => Object.keys(p).every((key) => keys.includes(key))
  const session = (): string | null => (typeof p.session === "string" && SESSION.test(p.session) ? p.session : null)
  if (p.kind === "session") return only(["kind"]) ? { kind: "session" } : "a session placement takes no other field"
  if (p.kind === "window") {
    if (!only(["kind", "session", "windowName"])) return "a window placement takes session and windowName only"
    const s = session()
    if (!s) return "placement.session must be a tmux session name"
    if (p.windowName === undefined || p.windowName === "") return { kind: "window", session: s }
    if (typeof p.windowName !== "string" || !WINDOW_NAME.test(p.windowName)) {
      return "placement.windowName must be one line and must not start with - = + % @ or $"
    }
    return { kind: "window", session: s, windowName: p.windowName }
  }
  if (p.kind === "pane") {
    if (!only(["kind", "session", "window", "layout"])) return "a pane placement takes session, window and layout only"
    const s = session()
    if (!s) return "placement.session must be a tmux session name"
    if (typeof p.window !== "number" || !Number.isInteger(p.window) || p.window < 0 || p.window > 99_999) return "placement.window must be a window index"
    if (p.layout === undefined) return { kind: "pane", session: s, window: p.window }
    if (typeof p.layout !== "string" || !(LAYOUTS as readonly string[]).includes(p.layout)) return `placement.layout must be one of ${LAYOUTS.join(", ")}`
    return { kind: "pane", session: s, window: p.window, layout: p.layout }
  }
  return "placement.kind must be session, window or pane"
}

/**
 * Why a placement's target is no longer on the viewer's tmux server, or null when it is (§6: the route
 * validates its target against a fresh read). A window or pane is never launched somewhere else instead.
 */
function targetGone(placement: LaunchPlacement, windows: readonly LiveWindow[] | null | undefined): string | null {
  if (placement.kind === "session") return null
  if (!windows) return "the tmux server could not be read, so the placement target cannot be checked"
  if (!windows.some((w) => w.session === placement.session)) return `session ${placement.session} is gone; choose another placement`
  if (placement.kind === "pane" && !windows.some((w) => w.session === placement.session && w.index === placement.window)) {
    return `window ${placement.session}:${placement.window} is gone; choose another placement`
  }
  return null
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
