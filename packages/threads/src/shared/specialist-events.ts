import type { AgentStatus } from "./types.ts"

/**
 * The specialist lifecycle as rows in the thread (design: docs/design/specialist-events.md,
 * approved 2026-11-30). One row per event the runtime itself recorded. The verbs are the
 * runtime's words; the row is a line, not a card, and it never nests inside a turn.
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

export type SpecialistTokenRole = "lead" | "name" | "work" | "verb" | "arrow" | "to"

export interface SpecialistEventToken {
  role: SpecialistTokenRole
  text: string
}

/**
 * The row's words and their order (§4.1). Agent-first: `corefix dispatched pr-reviewer XTRM-1190`.
 * Specialist-first: `pr-reviewer XTRM-1190 → corefix asked`. Without the dispatcher's name the
 * arrow is omitted and the row falls back to `pr-reviewer XTRM-1190 dispatched`.
 */
export function specialistEventTokens(row: SpecialistEventRow): SpecialistEventToken[] {
  const work: SpecialistEventToken[] = row.work ? [{ role: "work", text: row.work }] : []
  const verb = specialistEventWord(row)
  if (AGENT_FIRST.has(row.verb)) {
    if (row.dispatcher) {
      return [
        { role: "lead", text: row.dispatcher },
        { role: "verb", text: verb },
        { role: "name", text: row.specialist },
        ...work,
      ]
    }
    return [{ role: "lead", text: row.specialist }, ...work, { role: "verb", text: verb }]
  }
  const addressed: SpecialistEventToken[] = row.dispatcher
    ? [
        { role: "arrow", text: "→" },
        { role: "to", text: row.dispatcher },
      ]
    : []
  return [{ role: "lead", text: row.specialist }, ...work, ...addressed, { role: "verb", text: verb }]
}

/** The fold's own line: `pr-reviewer XTRM-1190 → corefix 2 events` (§5, as-built §9.4). */
export function groupTokens(row: SpecialistEventRow): SpecialistEventToken[] {
  return [
    { role: "lead", text: row.specialist },
    ...(row.work ? [{ role: "work" as const, text: row.work }] : []),
    ...(row.dispatcher
      ? [
          { role: "arrow" as const, text: "→" },
          { role: "to" as const, text: row.dispatcher },
        ]
      : []),
  ]
}

const DETAIL_LIMIT = 160

function firstLine(value: string, limit = DETAIL_LIMIT): string {
  const line = value.replace(/\s+/g, " ").trim()
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line
}

/** The inline detail: the failure's first line or the ask's first sentence, truncated. */
export function specialistEventDetail(row: SpecialistEventRow): string {
  if (row.verb === "failed") return firstLine(row.body ?? "")
  if (row.verb === "asked" || row.verb === "escalated") {
    const body = (row.body ?? "").replace(/\s+/g, " ").trim()
    if (!body) return ""
    const sentence = /^.*?[.!?](?=\s|$)/.exec(body)?.[0] ?? body
    return firstLine(sentence)
  }
  return ""
}

/** The body the row opens: the full ask, or the full error. Only asked, escalated and failed carry one. */
export function specialistEventBody(row: SpecialistEventRow): string | undefined {
  if (row.verb !== "asked" && row.verb !== "escalated" && row.verb !== "failed") return undefined
  const body = (row.body ?? "").trim()
  return body || undefined
}

/** The body carries more than the inline detail: the row offers its disclosure. */
export function specialistEventExpandable(row: SpecialistEventRow): boolean {
  const body = specialistEventBody(row)
  if (!body) return false
  return body.replace(/\s+/g, " ").trim() !== specialistEventDetail(row)
}

/** Two rows describe the same activation: a fold may join them when nothing sits between them. */
export function sameActivation(a: SpecialistEventRow, b: SpecialistEventRow): boolean {
  return a.activationId === b.activationId && a.paneId === b.paneId
}
