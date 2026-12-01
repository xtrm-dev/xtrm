import { duration } from "./format.ts"
import type { ActivityItem, Turn } from "./thread.ts"

/** One rendered line in an expanded turn: a single step, or a run of tool calls folded into one line. */
export type FoldRow =
  | { kind: "row"; key: string; item: ActivityItem }
  | { kind: "group"; key: string; items: ActivityItem[]; failed: number; summary: string }

function isToolLike(item: ActivityItem): boolean {
  return item.kind === "tool" || item.kind === "bash"
}

/** `Read ×3 · Ran` — counts per verb in order of first use; a count of one is left out. */
export function groupSummary(items: ActivityItem[]): string {
  const counts = new Map<string, number>()
  for (const item of items) counts.set(item.label, (counts.get(item.label) ?? 0) + 1)
  return Array.from(counts, ([label, count]) => (count > 1 ? `${label} ×${count}` : label)).join(" · ")
}

/** Runs of two or more consecutive tool calls become one group; everything else stays a row. */
export function groupActivity(items: ActivityItem[]): FoldRow[] {
  const rows: FoldRow[] = []
  let run: ActivityItem[] = []

  function flush() {
    if (run.length >= 2) {
      rows.push({
        kind: "group",
        key: `group:${run[0].key}`,
        items: run,
        failed: run.filter((item) => item.isError).length,
        summary: groupSummary(run),
      })
    } else {
      for (const item of run) rows.push({ kind: "row", key: item.key, item })
    }
    run = []
  }

  for (const item of items) {
    if (isToolLike(item)) {
      run.push(item)
      continue
    }
    flush()
    rows.push({ kind: "row", key: item.key, item })
  }
  flush()
  return rows
}

/**
 * One block of a turn body, in order: narration the agent wrote stays in the flow, and the work
 * between two pieces of narration folds into its own run (operator, 2026-11-30: intermediate
 * messages must not be skipped).
 */
export type TurnBlock =
  | { kind: "prose"; key: string; text: string; at: number }
  | { kind: "run"; key: string; items: ActivityItem[]; start: number; end: number }

export function turnBlocks(turn: Turn): TurnBlock[] {
  const blocks: TurnBlock[] = []
  // The settled reply's own text parts are the reply, rendered by the turn, not narration.
  const finalId = turn.final?.id
  let run: ActivityItem[] = []

  function flushRun(last: number) {
    if (run.length === 0) return
    blocks.push({
      kind: "run",
      key: `run:${run[0].key}`,
      items: run,
      start: run[0].at,
      end: last,
    })
    run = []
  }

  turn.activity.forEach((item, index) => {
    if (item.kind !== "text" || item.event.id === finalId) {
      if (item.kind !== "text") run.push(item)
      return
    }
    flushRun(index > 0 ? turn.activity[index - 1].at : item.at)
    blocks.push({ kind: "prose", key: item.key, text: item.text ?? item.summary, at: item.at })
  })
  flushRun(turn.activity.length ? turn.activity[turn.activity.length - 1].at : turn.end)
  return blocks
}

export interface FoldLine {
  /** `Worked for 1m 12s`, or a step count when the turn has no usable duration. */
  label: string
  /** `4 tools` or an empty string. */
  detail: string
  steps: number
  tools: number
  failed: number
}

/** The one line a settled turn folds into, with the failure roll-up. */
export function foldLine(turn: Turn): FoldLine {
  const steps = turn.activity.length
  const tools = turn.activity.filter(isToolLike).length
  const failed = turn.activity.filter((item) => item.isError).length
  const span = Math.max(0, (turn.final?.at ?? turn.end) - turn.start)
  const label = span >= 1000 ? `Worked for ${duration(span)}` : `${steps} ${steps === 1 ? "step" : "steps"}`
  const detail = tools ? `${tools} ${tools === 1 ? "tool" : "tools"}` : ""
  return { label, detail, steps, tools, failed }
}
