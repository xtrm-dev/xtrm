import { connect } from "node:net"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import type { ViewerAgent, ViewerSession } from "../src/shared/types.ts"
import type { SpecialistActivation } from "../src/shared/specialists.ts"

/**
 * The operator control channel to a native activation host (XTRM-1062 §9.1, R9).
 *
 * A native activation runs INSIDE its dispatcher's process, so the dispatcher transcript is
 * the only way to learn that an activation exists (the edge) and the worst way to learn what
 * became of it: a stop issued from the extension UI or from the CLI writes nothing (§3.9).
 * The host serves one unix socket per process (`specialists` PR #592) and answers from its
 * live registry, so this module is the READ half of the fix: for every pane that hosts
 * activations, ask the host what it actually holds and let that answer win.
 *
 * Two rules keep the poll honest:
 *
 *   - **A socket is not a subprocess.** One `connect()` per pane per cache window, 300 ms
 *     deadline, an in-flight map so overlapping polls share one call. Measured on the live
 *     fleet at 0.3–0.9 ms per call (§6), far under the transcript scan it refines.
 *   - **Absence is evidence only when the host answers.** No socket, a timeout or a refusal
 *     leaves the transcript projection untouched. A row is dropped because the host said so,
 *     never because the channel failed to answer.
 */

/** One host advertisement, as the runtime writes `<pid>.json`. */
interface ControlHostRecord {
  v: number
  pid: number
  proc_start: number
  cwd: string
  started_at: number
  package_version: string
  socket: string
}

export interface ControlHost extends ControlHostRecord {
  live: boolean
}

/** One activation as the host projects it. Field names are the runtime's, deliberately. */
export interface ControlActivationRow {
  activation_id: string
  specialist: string
  state: string
  access: string
  issue_ref: string
  issue_id: string
  issue_revision: number
  attempt_id: string
  pi_session_id: string | null
  worktree: string
  model: string
  thinking_level: string | null
  turn_count: number
  token_usage: {
    input_tokens: number
    output_tokens: number
    cache_creation_tokens: number
    cache_read_tokens: number
  } | null
  started_at: number
  last_activity_at: number
  purpose: string | null
}

export interface ControlAskRow {
  message_id: string
  activation_id: string
  attempt_id: string
  kind: string
  asked_at: number
  body: string
}

export type ControlStatus = { activations: ControlActivationRow[]; asks: ControlAskRow[] }

export type ControlAction = "stop" | "resume" | "retry" | "reply"

export interface ControlActionRequest {
  action: ControlAction
  activationId: string
  reason?: string
  prompt?: string
  modelOverride?: string
  messageId?: string
  body?: string
}

export interface ControlResponse {
  ok: boolean
  op?: string
  data?: unknown
  error?: { code: string; message: string }
  /**
   * Set when the request reached the host but no answer came back before the deadline. The host
   * serializes mutations per activation, so a queued stop/resume may still apply: the caller must
   * report an unknown outcome, never a refusal (XTRM-1062, SPECIALISTS-4537).
   */
  outcome?: "unknown"
}

const STATUS_TTL_MS = 3_000
const POLL_TIMEOUT_MS = 300
export const ACTION_TIMEOUT_MS = 15_000

/** `$SPECIALISTS_CONTROL_DIR`, else `$XDG_STATE_HOME/specialists/control`, else the home default. */
export function controlDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.SPECIALISTS_CONTROL_DIR) return env.SPECIALISTS_CONTROL_DIR
  const stateHome = env.XDG_STATE_HOME ?? join(homedir(), ".local", "state")
  return join(stateHome, "specialists", "control")
}

/** Raw `/proc/<pid>/stat` field 22, or 0 when unreadable. Same check the runtime makes. */
export function procStartOf(pid: number): number {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
    const start = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19])
    return Number.isFinite(start) ? start : 0
  } catch {
    return 0
  }
}

/**
 * Every host the runtime has advertised. A record is trusted only when its process is alive
 * AND its start tick still matches — PID reuse must never hand the viewer a stranger's socket.
 */
export function listControlHosts(dir: string = controlDir()): ControlHost[] {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  const hosts: ControlHost[] = []
  for (const name of names) {
    if (!name.endsWith(".json")) continue
    let meta: ControlHostRecord
    try {
      meta = JSON.parse(readFileSync(join(dir, name), "utf8")) as ControlHostRecord
    } catch {
      continue
    }
    if (typeof meta.pid !== "number" || typeof meta.socket !== "string") continue
    const start = procStartOf(meta.pid)
    const live = start !== 0 && start === meta.proc_start && existsSync(meta.socket)
    hosts.push({ ...meta, live })
  }
  return hosts.sort((a, b) => Number(b.live) - Number(a.live) || b.started_at - a.started_at)
}

/** The host that owns `pid`, or undefined. */
export function controlHostForPid(pid: number, dir: string = controlDir()): ControlHost | undefined {
  return listControlHosts(dir).find((host) => host.pid === pid && host.live)
}

/** The only shape this side can act on: an object carrying a boolean `ok`. Anything else is unreadable. */
function isControlResponse(value: unknown): value is ControlResponse {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  return typeof (value as { ok?: unknown }).ok === "boolean"
}

/**
 * One request, one response, then close. A local host answers in well under a millisecond;
 * the deadline exists so a wedged host costs the poll a fixed 300 ms at most, once.
 */
export function callControl(
  socketPath: string,
  request: Record<string, unknown>,
  timeoutMs: number,
): Promise<ControlResponse> {
  const payload = JSON.stringify({ v: 1, ...request }) + "\n"
  return new Promise((resolve) => {
    const socket = connect(socketPath)
    let settled = false
    // A request that was never written cannot have applied; one that was written may still apply.
    let sent = false
    let buffer = ""
    const finish = (response: ControlResponse) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve(response)
    }
    // One invariant, one expression: a written request may have applied, an unwritten one cannot.
    const unknownWhenSent = () => (sent ? { outcome: "unknown" as const } : {})
    const timer = setTimeout(() => {
      finish({ ok: false, ...unknownWhenSent(), error: { code: "internal", message: `control call timed out after ${timeoutMs} ms` } })
    }, timeoutMs)
    timer.unref?.()
    socket.on("connect", () => {
      sent = true
      socket.write(payload)
    })
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8")
    })
    socket.on("end", () => {
      const text = buffer.trim()
      if (!text) {
        finish({ ok: false, ...unknownWhenSent(), error: { code: "internal", message: "control host closed without a response" } })
        return
      }
      // A reply the host tried to send and this side could not read says nothing about whether the
      // mutation applied: the request was written, so it stays an unknown outcome, not a refusal.
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        parsed = null
      }
      if (isControlResponse(parsed)) finish(parsed)
      else finish({ ok: false, ...unknownWhenSent(), error: { code: "internal", message: "control host returned an unreadable response" } })
    })
    socket.on("error", (error: Error) => {
      finish({ ok: false, ...unknownWhenSent(), error: { code: "internal", message: error.message } })
    })
  })
}

const statusCache = new Map<number, { at: number; value: ControlStatus | null }>()
const inFlight = new Map<number, Promise<ControlStatus | null>>()

/** Test seam: forget every cached answer. */
export function resetControlCache(): void {
  statusCache.clear()
  inFlight.clear()
}

/**
 * The host's status for one pane's process, cached briefly and de-duplicated.
 *
 * `null` means "the channel did not answer" and every caller must treat it as "no opinion",
 * never as "no activations". That distinction is what keeps a broken socket from deleting a
 * live nest off the screen.
 */
export async function statusForPid(pid: number | null, timeoutMs: number = POLL_TIMEOUT_MS): Promise<ControlStatus | null> {
  if (pid === null) return null
  const cached = statusCache.get(pid)
  if (cached && Date.now() - cached.at < STATUS_TTL_MS) return cached.value
  const pending = inFlight.get(pid)
  if (pending) return pending
  const call = (async () => {
    const host = controlHostForPid(pid)
    if (!host) return null
    const response = await callControl(host.socket, { op: "status" }, timeoutMs)
    if (!response.ok) return null
    const data = response.data as Partial<ControlStatus> | undefined
    if (!data || !Array.isArray(data.activations)) return null
    return { activations: data.activations, asks: Array.isArray(data.asks) ? data.asks : [] }
  })().finally(() => {
    inFlight.delete(pid)
  })
  inFlight.set(pid, call)
  const value = await call
  statusCache.set(pid, { at: Date.now(), value })
  return value
}

/** Run one action against the host that owns `pid`. Never cached: an action is a request. */
export async function actionForPid(
  pid: number,
  request: ControlActionRequest,
  timeoutMs: number = ACTION_TIMEOUT_MS,
): Promise<ControlResponse> {
  const host = controlHostForPid(pid)
  if (!host) {
    return { ok: false, error: { code: "not_found", message: `no live activation host for pid ${pid}` } }
  }
  const payload: Record<string, unknown> = { op: request.action, activation_id: request.activationId }
  if (request.reason) payload.reason = request.reason
  if (request.prompt) payload.prompt = request.prompt
  if (request.modelOverride) payload.model_override = request.modelOverride
  if (request.messageId) payload.message_id = request.messageId
  if (request.body) payload.body = request.body
  const response = await callControl(host.socket, payload, timeoutMs)
  // A mutation changes the answer: the next poll must not serve the pre-action cache.
  statusCache.delete(pid)
  return response
}

/**
 * Let the host's answer win over the transcript projection, in place.
 *
 * Applied to every pane that carries activations:
 *
 *   - the host lists the activation → its state, activity time, turns and spend replace the
 *     transcript's reading, and an open ask is attached from the host (authoritative: the
 *     transcript cannot see an ask that was answered, and cannot see one the host raised
 *     after the last write);
 *   - the host does not list it → the host has disposed of it, which is the `%31` case; the
 *     row is dropped rather than left to age as a ghost;
 *   - no host answered → nothing changes.
 *
 * The caller re-applies the visibility filter afterwards: `settled` rows are dropped there,
 * so a settled activation that the host still lists disappears on the same poll that would
 * have shown it aging.
 */
export async function applyHostStatus(sessions: readonly ViewerSession[]): Promise<void> {
  await Promise.all(
    sessions.flatMap((session) =>
      session.agents.map(async (agent) => {
        const rows = agent.specialists ?? []
        if (rows.length === 0) return
        const status = await statusForPid(hostPidOf(agent))
        if (status === null) return
        agent.specialists = overlayRows(rows, status)
      }),
    ),
  )
}

/**
 * Re-apply the visibility rule to an overlaid projection (R9: live and blocked only).
 *
 * The overlay can turn a transcript-live row into a settled one — the host knows about a
 * settlement the dispatcher transcript never recorded — so the filter runs again here rather
 * than trusting the pre-overlay pass.
 */
export function finalizeHostStatus(rows: readonly SpecialistActivation[]): SpecialistActivation[] {
  return rows.filter((row) => row.phase !== "settled" && row.phase !== "stopped")
}

/** The process that hosts a pane's activations: the runtime's own pi, else the pane's shell. */
export function hostPidOf(agent: ViewerAgent): number | null {
  const pid = agent.piPid ?? agent.panePid
  return typeof pid === "number" && pid > 0 ? pid : null
}

/** Pure projection step, exported for tests. */
export function overlayRows(
  rows: readonly SpecialistActivation[],
  status: ControlStatus,
): SpecialistActivation[] {
  const byId = new Map(status.activations.map((row) => [row.activation_id, row]))
  const askById = new Map(status.asks.map((ask) => [ask.activation_id, ask]))
  const out: SpecialistActivation[] = []
  for (const row of rows) {
    const host = byId.get(row.id)
    if (!host) continue
    const ask = askById.get(row.id)
    out.push({
      ...row,
      phase: host.state as SpecialistActivation["phase"],
      lastActivityAt: host.last_activity_at,
      turns: host.turn_count,
      tokens: host.token_usage
        ? {
            input: host.token_usage.input_tokens,
            output: host.token_usage.output_tokens,
            cacheRead: host.token_usage.cache_read_tokens,
            cacheWrite: host.token_usage.cache_creation_tokens,
          }
        : row.tokens,
      // The host counts the whole activation, so its numbers are totals, not lower bounds: the
      // `partial` marker describes the tail window this row read and must not outlive it. Without a
      // `token_usage` the token figure still comes from the window, so the marker stays
      // (XTRM-1225 review 6140806903, item 3).
      ...(host.token_usage ? { partial: false } : {}),
      model: host.model ?? row.model,
      thinkingLevel: host.thinking_level ?? row.thinkingLevel,
      worktree: host.worktree ?? row.worktree,
      sessionId: host.pi_session_id ?? row.sessionId,
      ...(ask
        ? {
            askedAt: ask.asked_at,
            askKind: ask.kind === "escalation" ? ("escalation" as const) : ("question" as const),
            askBody: ask.body,
            askMessageId: ask.message_id,
          }
        : {}),
    })
  }
  return out
}
