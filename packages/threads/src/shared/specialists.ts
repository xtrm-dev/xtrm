import type { AgentStatus, IssueNow } from "./types.ts"

/**
 * Specialists in the sidebar (XTRM-1062, docs/design/specialists.md).
 *
 * Every word in this module is the native runtime's word, copied from
 * `~/dev/specialists/src/tools/specialist/specialist-display.ts` and cited by line in the design
 * note §4.1. The sidebar paints the dot it paints for any agent row (§4.3, R2 "equal treatment");
 * the runtime's marker, verb and metrics live in the tooltip, the accessible label and the
 * activation header, never as a second status language on the row.
 */

/** The runtime's own state union: src/activation/types.ts:157-167. */
export type ActivationPhase =
  | "starting"
  | "running"
  | "waiting"
  | "needs_reply"
  | "escalated"
  | "settled"
  | "stopping"
  | "stopped"
  | "failed"
  | "uncertain"

export type AskKind = "question" | "escalation"

/** Input+output+cache tokens, in the buckets the runtime sums (specialist-display.ts:162-182). */
export interface ActivationTokens {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

/** One activation as the sidebar and the activation header need it: the join's output. */
export interface SpecialistActivation {
  /** `act:<hex>` — the runtime's identity, never shortened on the wire. */
  id: string
  specialist: string
  /** issue_ref ?? bead_id, the runtime's work ref (specialist-display.ts:98-100). */
  work: string | null
  phase: ActivationPhase
  /** When the dispatcher's `specialist_dispatch` call was written. */
  dispatchedAt: number
  /** Newest entry in the activation's own transcript, or the dispatch when it has none yet. */
  lastActivityAt: number
  /** Set while the activation waits for an answer (needs_reply or escalated). */
  askedAt: number | null
  askKind: AskKind | null
  /** The ask's text, when the host supplied it (the transcript only has it once answered). */
  askBody?: string | null
  /** The ask's `message_id`, needed to answer it; only the host knows it while the ask is open. */
  askMessageId?: string | null
  sessionFile: string | null
  sessionId: string | null
  worktree: string | null
  /** Verified origin of the activation worktree, never inherited from its dispatcher. */
  githubRepo?: string | null
  model: string | null
  thinkingLevel: string | null
  turns: number
  tokens: ActivationTokens | null
  /**
   * The counts above cover a window of the transcript, not the whole file, so they are lower bounds.
   * The row prints them with a `+` rather than as totals; the operator-opened detail reads whole
   * (XTRM-1225 review 6140428814, major).
   */
  partial?: boolean
  /** The Substrate issue this activation holds as a claim, or last journaled (XTRM-1301). */
  issueNow?: IssueNow | null
  /** The settlement's status, when the activation settled: completed | failed | uncertain. */
  resultStatus: "completed" | "failed" | "uncertain" | null
  /** A one-line outcome or error the settlement carried, for the header. */
  note: string | null
}

/** A live phase: the activation is doing work right now (the activation view's own predicate). */
export function activationLive(phase: ActivationPhase): boolean {
  return phase === "starting" || phase === "running" || phase === "stopping"
}

/** A blocked phase: the activation waits for an answer (the activation view's own predicate). */
export function activationBlocked(phase: ActivationPhase): boolean {
  return phase === "needs_reply" || phase === "escalated"
}

/** The activation's repository: the worktree's last path segment, or null when the host named none. */
export function activationRepo(worktree: string | null): string | null {
  const path = worktree?.replace(/\/+$/, "").trim()
  if (!path) return null
  const at = path.lastIndexOf("/")
  return path.slice(at + 1) || null
}

/**
 * `act:9a61d0c4` — the identity a row prints. The full id stays in the tooltip and the accessible
 * label, exactly as `shortActivationId` in `specialist-events.ts` does for a lifecycle row.
 */
export function shortActivationId(id: string): string {
  const hex = id.startsWith("act:") ? id.slice(4) : id
  return `act:${hex.slice(0, 8)}`
}

/** The runtime's idle threshold, in seconds (specialist-display.ts:51-55). */
export const ACTIVATION_IDLE_AFTER_S = 30

/** The viewer's quiet threshold for an agent row; a settled activation ages by the same rule. */
export const ACTIVATION_QUIET_MS = 15 * 60 * 1000

/** Row-budget duration: `42s`, `2m14s`, `1h05m` (specialist-display.ts:142-147). */
export function formatElapsed(elapsedS: number): string {
  const total = Math.max(0, Math.floor(elapsedS))
  if (total < 60) return `${total}s`
  if (total < 3600) return `${Math.floor(total / 60)}m${String(total % 60).padStart(2, "0")}s`
  return `${Math.floor(total / 3600)}h${String(Math.floor((total % 3600) / 60)).padStart(2, "0")}m`
}

/** Canonical spend: input + output + cache creation + cache read (specialist-display.ts:156-170). */
export function formatSpend(tokens: ActivationTokens | null): string {
  if (!tokens) return ""
  const total = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite
  if (total <= 0) return ""
  if (total < 1000) return `${total}`
  if (total < 10000) return `${(total / 1000).toFixed(1)}k`
  return `${Math.round(total / 1000)}k`
}

/** `1 turn` / `3 turns` (specialist-display.ts:173-176). */
export function formatTurns(turns: number | null): string {
  if (turns === null) return ""
  return `${turns} turn${turns === 1 ? "" : "s"}`
}

/** Lower-case state words; a state the vocabulary does not name keeps its own word (:185-196). */
const VERBS: Record<string, string> = {
  starting: "starting",
  running: "running",
  waiting: "waiting",
  needs_reply: "needs reply",
  escalated: "escalated",
  settled: "settled",
  failed: "failed",
  stopped: "stopped",
  idle: "idle",
  blocked: "blocked",
}

/** The activations a nest draws: live and blocked only (operator ruling, 2026-11-29). A settled one
 * has finished its work and a stopped one was disposed, so neither keeps a row. The filter sits on
 * the client too, so a stale payload cannot resurrect a finished row. */
export function nestedActivations<T extends { phase: ActivationPhase }>(rows: readonly T[]): T[] {
  return rows.filter((row) => row.phase !== "settled" && row.phase !== "stopped")
}

function isActive(phase: ActivationPhase): boolean {
  return phase === "running" || phase === "starting" || phase === "stopping"
}

function idleS(activation: SpecialistActivation, now: number): number | null {
  if (!activation.lastActivityAt) return null
  return Math.max(0, Math.floor((now - activation.lastActivityAt) / 1000))
}

/** `blocked` outranks the activation's state; an active activation silent past 30 s is `idle`
 * (specialist-display.ts:229-239). */
export function activationVerb(activation: SpecialistActivation, now: number = Date.now()): string {
  if (activation.askedAt) return "blocked"
  const idle = idleS(activation, now)
  if (isActive(activation.phase) && idle !== null && idle > ACTIVATION_IDLE_AFTER_S) return "idle"
  const phase = activation.phase.toLowerCase()
  return VERBS[phase] ?? (phase || "waiting")
}

/** The runtime's plain marker (specialist-display.ts:207-220); the header paints it, not the row. */
export function activationMarker(activation: SpecialistActivation): string {
  if (activation.askedAt) return "!"
  if (activation.phase === "settled") return "✓"
  if (activation.phase === "failed") return "✕"
  if (activation.phase === "running" || activation.phase === "starting") return "◐"
  return "●"
}

/** `asked 19s` / `idle 42s` / `2m14s 3 turns 12.3k` (specialist-display.ts:248-266). */
export function activationMetrics(activation: SpecialistActivation, now: number = Date.now()): string {
  if (activation.askedAt) {
    return `asked ${formatElapsed(Math.max(0, Math.floor((now - activation.askedAt) / 1000)))}`
  }
  const idle = idleS(activation, now)
  if (isActive(activation.phase) && idle !== null && idle > ACTIVATION_IDLE_AFTER_S) return `idle ${formatElapsed(idle)}`
  const elapsed = Math.max(0, Math.floor(((activation.resultStatus ? activation.lastActivityAt : now) - activation.dispatchedAt) / 1000))
  // A windowed row does not know the totals, so it says what it does know: `10+ turns 20k+` for a
  // transcript whose first half is outside the window (XTRM-1225 review 6140428814, major).
  const plus = activation.partial === true ? "+" : ""
  const turns = formatTurns(activation.turns)
  const spend = formatSpend(activation.tokens)
  return [
    formatElapsed(elapsed),
    turns ? turns + plus : "",
    spend ? spend + plus : "",
  ].filter(Boolean).join(" ")
}

/** `specialist:act:…` as the runtime's expanded card prints it. */
export function activationId(activation: SpecialistActivation): string {
  return `${activation.specialist}:${activation.id}`
}

function ageNote(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `no output for ${s}s`
  return `no output for ${Math.floor(s / 60)}m`
}

/**
 * The row's dot state, from §4.3 of the note: the native state mapped onto the viewer's own
 * AgentStatus, so a specialist row is painted by the same `SidebarDot` as an agent row.
 */
export function activationStatus(activation: SpecialistActivation, now: number = Date.now()): { status: AgentStatus; note: string } {
  if (activation.phase === "failed") return { status: "error", note: activation.note ?? "last turn failed" }
  if (activation.askedAt) return { status: "attention", note: activation.askKind === "escalation" ? "escalation" : "question" }
  if (activation.phase === "settled") {
    const quietFor = now - activation.lastActivityAt
    if (quietFor > ACTIVATION_QUIET_MS) return { status: "quiet", note: ageNote(quietFor) }
    return { status: "waiting", note: activation.resultStatus ? `settled · ${activation.resultStatus}` : "settled" }
  }
  if (activation.phase === "uncertain") return { status: "unknown", note: "settlement uncertain" }
  if (activation.phase === "stopped") return { status: "idle", note: "stopped" }
  const idle = idleS(activation, now)
  if (idle !== null && idle > ACTIVATION_IDLE_AFTER_S) return { status: "quiet", note: ageNote(now - activation.lastActivityAt) }
  return { status: "working", note: "" }
}

/**
 * The row's accessible label and tooltip: `executor, CORE-2834, specialists running 3m02s 6 turns
 * 88k, act:…` (§5.5). The dot's word is appended by the caller through `sidebarDotLabel`, exactly
 * as a pane row composes its label.
 */
export function activationLabel(activation: SpecialistActivation, now: number = Date.now()): string {
  const verb = activationVerb(activation, now)
  const metrics = activationMetrics(activation, now)
  return [
    activation.specialist,
    activation.work ?? "",
    `specialists ${verb}${metrics ? ` ${metrics}` : ""}`,
    activation.id,
  ]
    .filter(Boolean)
    .join(", ")
}

/**
 * The plugin's own row order (plugins/specialists/hooks/register.tsx `orderedOf`): blocked first,
 * then live work, then the rest, each group in dispatch order.
 */
export function orderActivations<T extends { askedAt: number | null; phase: ActivationPhase; dispatchedAt: number }>(rows: T[]): T[] {
  const rank = (row: T): number => (row.askedAt ? 0 : row.phase === "running" || row.phase === "starting" || row.phase === "stopping" ? 1 : 2)
  return [...rows].sort((a, b) => rank(a) - rank(b) || a.dispatchedAt - b.dispatchedAt)
}

