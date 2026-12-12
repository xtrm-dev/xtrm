import type { AgentStatus } from "./types.ts"

/**
 * The specialist lifecycle as rows in the thread (design: docs/design/specialist-events.md,
 * approved 2026-11-30, revised to the agent-message row 2026-12-03). One row per event the runtime
 * itself recorded. The verbs are the runtime's words; the row is an agent message (§4) and never
 * nests inside a turn.
 */
export type SpecialistVerb =
  | "dispatched"
  | "asked"
  | "escalated"
  | "finished"
  | "failed"
  | "stopped"
  | "resumed"
  | "retried"

/** The eight rows, in the design note's order. */
export const SPECIALIST_VERBS: readonly SpecialistVerb[] = [
  "dispatched",
  "asked",
  "escalated",
  "finished",
  "failed",
  "stopped",
  "resumed",
  "retried",
]

/**
 * The agent leads for these verbs: it acted. The specialist leads for the rest: the specialist
 * acted, and the row is addressed to the dispatcher (`→ corefix`).
 */
export const AGENT_FIRST: ReadonlySet<SpecialistVerb> = new Set<SpecialistVerb>([
  "dispatched",
  "stopped",
  "resumed",
  "retried",
])

export interface SpecialistEventRow {
  /** Stable: the activation and the event, so a poll never duplicates a row. */
  id: string
  activationId: string
  verb: SpecialistVerb
  /** The specialist the row is about. */
  specialist: string
  /** The work ref the dispatch carried (issue ref, or a bead id), or "". */
  work: string
  /** The pane whose transcript carried the event: the dispatcher. */
  paneId: string
  /** The dispatcher's own name, read from that pane (`ViewerAgent.name`). */
  dispatcher: string
  at: number
  /** The ask text (asked, escalated) or the error (failed). */
  body?: string
  /** The event woke the dispatcher: render it immediately above the turn it woke. */
  waking: boolean
  /** The newest row of an activation that is still running: this is the live line. */
  live?: boolean
}

/**
 * The dot each event carries (§4.2). `working` here is at rest: the pulse belongs to the live
 * line only (a past event must not animate as if it were happening now).
 */
export function specialistEventStatus(verb: SpecialistVerb): AgentStatus {
  switch (verb) {
    case "dispatched":
    case "resumed":
    case "retried":
      return "working"
    case "asked":
    case "escalated":
      return "attention"
    case "finished":
      return "waiting"
    case "failed":
      return "error"
    case "stopped":
      return "unknown"
  }
}

/** The status word for the dot and its tooltip: the runtime's verb, or `running` for the live line. */
export function specialistEventWord(row: SpecialistEventRow): string {
  return row.live && row.verb === "dispatched" ? "running" : row.verb
}

/** The header's two parties (§4.1). The agent leads the verbs it performed; otherwise the specialist leads. */
export interface SpecialistParties {
  /** Who speaks first on the header: the dispatcher for the verbs it performed, else the specialist. */
  lead: string
  /** The party addressed on the right of the arrow, or "" when the transcript recorded no dispatcher. */
  to: string
  /** The specialist leads the header: the role chip sits on the leading name and nowhere else. */
  specialistLeads: boolean
}

/**
 * The row's two parties (§4.1): `corefix → pr-reviewer` for `dispatched / stopped / resumed /
 * retried`, `pr-reviewer → corefix` for `asked / escalated / finished / failed`. Without the
 * dispatcher's name the arrow is omitted, so the header never addresses nobody.
 */
export function specialistParties(row: SpecialistEventRow): SpecialistParties {
  const agentLeads = AGENT_FIRST.has(row.verb) && Boolean(row.dispatcher)
  return agentLeads
    ? { lead: row.dispatcher, to: row.specialist, specialistLeads: false }
    : { lead: row.specialist, to: row.dispatcher, specialistLeads: true }
}

/**
 * The chevron's rule (§4.1, §7.0 #5): it opens the activation and appears only on a row that still
 * opens something. A terminal row (`finished`, `failed`, `stopped`) carries no chevron; its words
 * still open the same read-only view (§5).
 */
export function specialistEventOpens(row: SpecialistEventRow): boolean {
  return row.verb === "dispatched" || row.verb === "asked" || row.verb === "escalated" || row.live === true
}

/** `act:` plus the first eight characters of the runtime id: the header's identity (§4.1, `act:9a61d0c4`). */
export function shortActivationId(id: string): string {
  const hex = id.startsWith("act:") ? id.slice(4) : id
  return `act:${hex.slice(0, 8)}`
}

/** The body the row draws in its bubble: the full ask, escalation or error. The other five verbs carry none. */
export function specialistEventBody(row: SpecialistEventRow): string | undefined {
  if (row.verb !== "asked" && row.verb !== "escalated" && row.verb !== "failed") return undefined
  const body = (row.body ?? "").trim()
  return body || undefined
}

/** Two rows describe the same activation: a fold may join them when nothing sits between them. */
export function sameActivation(a: SpecialistEventRow, b: SpecialistEventRow): boolean {
  return a.activationId === b.activationId && a.paneId === b.paneId
}
