// Relative with the extension: the node tests load this module without the @ alias.
import { compareChannelItems, type ChannelItem } from "./thread.ts"
import type { TimelineItem } from "./presence.ts"
import { sameActivation, specialistIsMessage, type SpecialistEventRow } from "../shared/specialist-events.ts"

/**
 * The specialist lifecycle in the thread (docs/design/specialist-events.md §5).
 *
 * Rows are standalone: each one sits at its own timestamp among the turns, and the dispatch's
 * tool call stays inside its turn unchanged. Two positional rules decide the rest:
 *
 * - a row that woke the dispatcher (an ask, a settlement) renders immediately above the turn it
 *   woke, which is the turn that started when the wake was recorded — never below its own text;
 * - consecutive rows of one activation fold into one line, opened in place.
 */

/**
 * How far a waking row may sit from the turn it woke. The wake is written when the dispatcher's
 * turn begins, so the turn starts at or just after the row; a small backward slack covers the
 * order in which the runtime records the two.
 */
const WAKE_WINDOW_MS = 2000
const WAKE_BACK_MS = 500

function rowItem(row: SpecialistEventRow): ChannelItem {
  return {
    kind: "specialist",
    id: `spec:${row.id}`,
    at: row.at,
    agentId: row.paneId,
    agentName: row.dispatcher || row.specialist,
    seq: 0,
    row,
  }
}

function wakingRows(item: TimelineItem): SpecialistEventRow[] {
  if (item.kind === "specialist") return item.row.waking ? [item.row] : []
  if (item.kind === "specialist-group") return item.rows.filter((row) => row.waking)
  return []
}

/** Lift a waking row directly above the turn it woke; a row with no matching turn keeps its time.
 *  A pending turn is no target: pending turns sort after every settled item and leave the
 *  timeline for the presence line (splitPresence), so lifting above one strands the row at
 *  the timeline end, hours out of chronological order. The row keeps its own time while the
 *  turn is pending and lifts above it on the poll where the turn settles. */
export function wakePlacement(items: ChannelItem[]): ChannelItem[]
export function wakePlacement(items: TimelineItem[]): TimelineItem[]
export function wakePlacement(items: TimelineItem[]): TimelineItem[] {
  const out = [...items]
  for (const item of items) {
    const rows = wakingRows(item)
    if (rows.length === 0) continue
    const wake = rows[0]
    let target: TimelineItem | null = null
    let best = Number.POSITIVE_INFINITY
    for (const candidate of out) {
      if (candidate.kind !== "turn" || candidate.agentId !== item.agentId) continue
      if (candidate.turn.pending) continue
      const start = candidate.turn.start
      // The row belongs above a turn that started after it, never above one that was already over.
      if (start < wake.at - WAKE_BACK_MS) continue
      const forward = start - wake.at
      if (forward > WAKE_WINDOW_MS) continue
      if (Math.abs(forward) < best) {
        best = Math.abs(forward)
        target = candidate
      }
    }
    if (!target) continue
    const from = out.indexOf(item)
    if (from < 0) continue
    out.splice(from, 1)
    const at = out.indexOf(target)
    out.splice(at < 0 ? out.length : at, 0, item)
  }
  return out
}

/** Fold a run of consecutive rows of one activation into one line. A single row stays a row. */
function fold(items: ChannelItem[]): ChannelItem[] {
  const out: ChannelItem[] = []
  let run: SpecialistEventRow[] = []
  const flush = () => {
    if (run.length === 1) {
      out.push(rowItem(run[0]))
    } else if (run.length > 1) {
      const last = run[run.length - 1]
      out.push({
        kind: "specialist-group",
        id: `spec-group:${run[0].id}`,
        at: last.at,
        agentId: run[0].paneId,
        agentName: run[0].dispatcher || run[0].specialist,
        seq: 0,
        rows: run,
      })
    }
    run = []
  }
  for (const item of items) {
    if (item.kind === "specialist" && !specialistIsMessage(item.row) && (run.length === 0 || sameActivation(run[run.length - 1], item.row))) {
      run.push(item.row)
      continue
    }
    flush()
    if (item.kind === "specialist" && !specialistIsMessage(item.row)) {
      run.push(item.row)
      continue
    }
    out.push(item)
  }
  flush()
  return out
}

/**
 * Insert lifecycle rows into an ordered Channel timeline. `items` is already ordered by
 * `compareChannelItems`; rows join by their timestamp and then by activation id, so the result
 * is deterministic across polls for the same input.
 */
export function specialistTimeline(items: readonly ChannelItem[], rows: readonly SpecialistEventRow[]): ChannelItem[] {
  if (rows.length === 0) return [...items]
  const merged = [...items, ...rows.map(rowItem)].sort(compareChannelItems)
  return fold(wakePlacement(merged))
}

/**
 * Whether a poll's rows differ from the ones on screen. A poll that carries no new event may still
 * carry different rows: `live` is stamped on read, and a row leaves when its host is gone, so the
 * client must not keep the previous rows whenever the events are unchanged (§6, "a row's live
 * state moves with no file change").
 */
export function specialistRowsChanged(
  previous: readonly SpecialistEventRow[] | undefined,
  incoming: readonly SpecialistEventRow[] | undefined,
): boolean {
  const before = previous ?? []
  const after = incoming ?? []
  if (before.length !== after.length) return true
  return after.some((row, index) => {
    const was = before[index]
    return (
      !was ||
      was.id !== row.id ||
      was.at !== row.at ||
      was.verb !== row.verb ||
      was.live !== row.live ||
      was.dispatcher !== row.dispatcher ||
      was.body !== row.body
    )
  })
}

