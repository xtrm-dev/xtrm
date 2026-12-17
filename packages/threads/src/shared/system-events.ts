/** Immutable, timestamped external facts. Association is separate from the event's actual actor. */
export type SystemEventKind =
  | "pr.opened" | "pr.merged" | "pr.closed" | "pr.reopened" | "pr.ready" | "pr.draft"
  | "review.approved" | "review.changes_requested" | "review.pass" | "review.fail"
  | "journal.blocker" | "journal.handoff" | "journal.milestone" | "journal.result"
  | "runtime.compaction"
  | "journal.checkpoint" | "journal.note" | "journal.finding" | "journal.decision" | "journal.compaction" | "journal.cancel"

export interface SystemEvent {
  id: string
  source: "github" | "substrate" | "runtime"
  kind: SystemEventKind
  at: number
  actor: string | null
  /** A verified external entity, never a reference inferred from transcript prose. */
  ref: string
  title?: string
  detail?: string
  url?: string
  /** The actual reviewed commit, not the current PR head. */
  commit?: string
  previousHead?: boolean
  secondary?: boolean
}
