import assert from "node:assert/strict"
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

import { specialistRowsChanged, specialistTimeline } from "../src/lib/specialist-events.ts"
import { cachedThread } from "../server/thread-cache.ts"
import type { ViewerAgent } from "../src/shared/types.ts"
import type { ChannelItem, Turn } from "../src/lib/thread.ts"
import {
  AGENT_FIRST,
  shortActivationId,
  specialistEventBody,
  specialistEventOpens,
  specialistEventStatus,
  specialistEventWord,
  specialistParties,
  SPECIALIST_VERBS,
  type SpecialistEventRow,
  type SpecialistVerb,
} from "../src/shared/specialist-events.ts"
import { activationOf, refreshSpecialists, resetSpecialists, scanTranscriptRows, specialistEventRows } from "../server/specialists.ts"
import { agentKey } from "../src/shared/agent-key.ts"

const T0 = Date.parse("2026-11-30T14:12:00.000Z")
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString()
const ms = (seconds: number) => T0 + seconds * 1000

/** A Pi dispatcher transcript: a dispatch, its result, an ask wake, a settlement wake. */
function piEntries(): Record<string, unknown>[] {
  return [
    {
      type: "assistant",
      timestamp: at(0),
      message: {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "toolu_01",
            name: "specialist_dispatch",
            arguments: { specialist: "pr-reviewer", issue_ref: "XTRM-1190" },
          },
        ],
      },
    },
    {
      type: "toolResult",
      timestamp: at(1),
      message: {
        role: "toolResult",
        toolCallId: "toolu_01",
        content: [
          {
            type: "text",
            text: JSON.stringify({
              status: "dispatched",
              activation_id: "act:aaa",
              specialist: "pr-reviewer",
              issue_ref: "XTRM-1190",
            }),
          },
        ],
      },
    },
    {
      type: "custom_message",
      timestamp: at(60),
      customType: "specialist_ask",
      details: {
        activationId: "act:aaa",
        specialist: "pr-reviewer",
        kind: "question",
        body: "The sandbox image is missing. May I use the host image instead? It is 2 GB larger.",
      },
    },
    {
      type: "custom_message",
      timestamp: at(180),
      customType: "specialist_settled",
      details: { activationId: "act:aaa", specialist: "pr-reviewer", issueRef: "XTRM-1190", outcome: "completed" },
    },
  ]
}

function row(over: Partial<SpecialistEventRow> & { verb: SpecialistVerb }): SpecialistEventRow {
  return {
    id: `act:aaa:${over.verb}:0`,
    activationId: "act:aaa",
    specialist: "pr-reviewer",
    work: "XTRM-1190",
    paneId: "%1",
    dispatcher: "corefix",
    at: ms(0),
    waking: false,
    ...over,
  }
}

function turn(over: { id: string; start: number; agentId?: string; anchor?: number; pending?: boolean }): ChannelItem {
  const value = {
    kind: "turn",
    // A production turn item is anchored at its settling event (`turnAnchor`), which can be well
    // after its start: a wake test only proves the lift when the item sorts before the row.
    id: over.id,
    at: over.anchor ?? over.start,
    agentId: over.agentId ?? "%1",
    agentName: "corefix",
    seq: 1,
    turn: { agentId: over.agentId ?? "%1", start: over.start, end: over.start + 5000, pending: over.pending ?? false } as unknown as Turn,
  }
  return value as unknown as ChannelItem
}

test("rows carry lifecycle and confirmed communication verbs and their dots", () => {
  assert.deepEqual(
    SPECIALIST_VERBS,
    ["dispatched", "asked", "escalated", "finished", "failed", "stopped", "resumed", "retried", "replied", "steered"],
  )
  assert.deepEqual([...AGENT_FIRST].sort(), ["dispatched", "replied", "resumed", "retried", "steered", "stopped"])
  assert.equal(specialistEventStatus("dispatched"), "working")
  assert.equal(specialistEventStatus("retried"), "working")
  assert.equal(specialistEventStatus("asked"), "attention")
  assert.equal(specialistEventStatus("escalated"), "attention")
  assert.equal(specialistEventStatus("finished"), "waiting")
  assert.equal(specialistEventStatus("failed"), "error")
  assert.equal(specialistEventStatus("stopped"), "unknown")
})

test("specialist lifecycle/asks keep specialist-first identity; replies and steering reverse the parties", () => {
  // The operator's reading order (2026-12-12): role, name, activation id, then the dispatcher.
  assert.deepEqual(specialistParties(row({ verb: "dispatched" })), { lead: "pr-reviewer", to: "corefix" })
  assert.deepEqual(specialistParties(row({ verb: "asked" })), { lead: "pr-reviewer", to: "corefix" })
  assert.deepEqual(specialistParties(row({ verb: "replied" })), { lead: "corefix", to: "pr-reviewer" })
  assert.deepEqual(specialistParties(row({ verb: "steered" })), { lead: "corefix", to: "pr-reviewer" })
  // No dispatcher name in the payload: the row still reads, with no arrow to nobody.
  assert.deepEqual(specialistParties(row({ verb: "finished", dispatcher: "" })), { lead: "pr-reviewer", to: "" })
  assert.deepEqual(specialistParties(row({ verb: "stopped", dispatcher: "" })), { lead: "pr-reviewer", to: "" })
})

test("the chevron opens only where the event is still open", () => {
  for (const verb of ["dispatched", "asked", "escalated"] as const) {
    assert.equal(specialistEventOpens(row({ verb })), true, verb)
  }
  for (const verb of ["finished", "failed", "stopped"] as const) {
    assert.equal(specialistEventOpens(row({ verb })), false, verb)
    assert.equal(specialistEventOpens(row({ verb, live: true })), true, `${verb} as the live row`)
  }
  // A resume or a retry reopens a finished activation; the newest row of that run is the live row,
  // so `dispatched / resumed / retried` carry the chevron through `live`, not through the verb (§4.1).
  assert.equal(specialistEventOpens(row({ verb: "resumed" })), false)
  assert.equal(specialistEventOpens(row({ verb: "resumed", live: true })), true)
})

test("the header prints the short activation id", () => {
  assert.equal(shortActivationId("act:9a61d0c4-1f2e-4a5b-9c7d-0e1f2a3b4c5d"), "act:9a61d0c4")
  assert.equal(shortActivationId("act:aaa"), "act:aaa")
  assert.equal(shortActivationId("legacy-id"), "act:legacy-i")
})

test("the live row says running; every other row says its verb", () => {
  assert.equal(specialistEventWord(row({ verb: "dispatched", live: true })), "running")
  assert.equal(specialistEventWord(row({ verb: "dispatched" })), "dispatched")
  assert.equal(specialistEventWord(row({ verb: "asked", live: true })), "asked")
})

test("prose messages and failure reasons carry a body", () => {
  const asked = row({
    verb: "asked",
    body: "The sandbox image is missing. May I use the host image instead? It is 2 GB larger.",
  })
  assert.equal(specialistEventBody(asked), asked.body)

  assert.equal(specialistEventBody(row({ verb: "escalated", body: "  the lease is held  " })), "the lease is held")
  assert.equal(specialistEventBody(row({ verb: "asked", body: "   " })), undefined)

  const failed = row({ verb: "failed", body: "Timeout after 900 s\nat run (worker.ts:41)" })
  assert.equal(specialistEventBody(failed), "Timeout after 900 s\nat run (worker.ts:41)")

  // Dispatch, resume, retry, stop and finish record no prose: no bubble, no invented copy.
  for (const verb of ["dispatched", "resumed", "retried", "finished", "stopped"] as const) {
    assert.equal(specialistEventBody(row({ verb, body: "ignored" })), undefined, verb)
  }
})

test("a Pi transcript yields one row per event, in time order", () => {
  resetSpecialists()
  const rows = scanTranscriptRows(piEntries(), "pi")
  assert.deepEqual(
    rows.map((entry) => entry.verb),
    ["dispatched", "asked", "finished"],
  )
  assert.deepEqual(
    rows.map((entry) => entry.at),
    [ms(0), ms(60), ms(180)],
  )
  assert.equal(rows[0].activationId, "act:aaa")
  assert.equal(rows[0].specialist, "pr-reviewer")
  assert.equal(rows[0].work, "XTRM-1190")
  assert.equal(rows[0].waking, false)
  // The ask and the settlement woke the dispatcher: both sit above the turn they woke.
  assert.equal(rows[1].waking, true)
  assert.equal(rows[1].body?.startsWith("The sandbox image is missing."), true)
  assert.equal(rows[2].waking, true)
  // Stable ids: re-reading the same events never duplicates a row.
  const again = scanTranscriptRows(piEntries(), "pi")
  assert.deepEqual(
    again.map((entry) => entry.id),
    rows.map((entry) => entry.id),
  )
  assert.equal(new Set([...rows, ...again].map((entry) => entry.id)).size, rows.length)
})

/**
 * A dispatch made inside a `codemode` cell (XTRM-1279): the tool call is nested on the cell's
 * result, and the nested result is not recorded, so the cell's own text is the only place the
 * activation id appears — which the join must NOT read.
 */
function codemodeEntries(options: { wake?: boolean; text?: string } = {}): Record<string, unknown>[] {
  const entries: Record<string, unknown>[] = [
    {
      type: "assistant",
      timestamp: at(0),
      message: {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "toolu_cell",
            name: "codemode",
            arguments: { code: "await tools.specialist_dispatch({ specialist: 'executor' })" },
          },
        ],
      },
    },
    {
      type: "toolResult",
      timestamp: at(6),
      message: {
        role: "toolResult",
        toolCallId: "toolu_cell",
        content: [{ type: "text", text: options.text ?? "" }],
        nestedCalls: {
          complete: true,
          calls: [
            {
              id: "toolu_cell/1",
              name: "specialist_dispatch",
              status: "ok",
              arguments: { specialist: "executor", issue_ref: "XTRM-1276" },
              durationMs: 5885,
            },
          ],
        },
      },
    },
  ]
  if (options.wake) {
    entries.push({
      type: "custom_message",
      timestamp: at(1800),
      customType: "specialist_settled",
      details: {
        activationId: "act:nested",
        specialist: "executor",
        issueRef: "XTRM-1276",
        outcome: "completed",
      },
    })
  }
  return entries
}

test("a nested dispatch becomes dispatched + settled rows when the wake names the activation", () => {
  resetSpecialists()
  const rows = scanTranscriptRows(codemodeEntries({ wake: true }), "pi")
  assert.deepEqual(
    rows.map((entry) => entry.verb),
    ["dispatched", "finished"],
  )
  assert.equal(rows[0].activationId, "act:nested")
  assert.equal(rows[0].specialist, "executor")
  assert.equal(rows[0].work, "XTRM-1276")
  // The dispatch moment comes from the nested call's own duration, not from the cell's completion.
  assert.equal(rows[0].at, ms(6) - 5885)
  assert.equal(rows[1].at, ms(1800))
  assert.equal(rows[1].waking, true)
})

test("a nested dispatch alone establishes nothing, and cell output is never parsed", () => {
  resetSpecialists()
  // The cell printed the dispatch result, activation id included: reading it would be a heuristic
  // on model-authored text, so a transcript with no wake states no lifecycle at all.
  const rows = scanTranscriptRows(
    codemodeEntries({ text: JSON.stringify({ status: "dispatched", activation_id: "act:from-text" }) }),
    "pi",
  )
  assert.deepEqual(rows, [])
})

test("a wake with no dispatch record still names the specialist and its work", () => {
  resetSpecialists()
  const rows = scanTranscriptRows(
    [
      {
        type: "custom_message",
        timestamp: at(30),
        customType: "specialist_settled",
        details: { activationId: "act:orphan", specialist: "advisor", issueRef: "XTRM-1278", outcome: "completed" },
      },
    ],
    "pi",
  )
  assert.deepEqual(
    rows.map((entry) => entry.verb),
    ["dispatched", "finished"],
  )
  assert.equal(rows[0].specialist, "advisor")
  assert.equal(rows[0].work, "XTRM-1278")
  // No dispatch record: the wake's own time stands in, so the row is one moment late, not missing.
  assert.equal(rows[0].at, ms(30))
})

/** Two nested dispatches in one cell, so the match orderings can be exercised. */
function twoNestedDispatches(first: { specialist: string; work: string | null }, second: { specialist: string; work: string | null }): Record<string, unknown>[] {
  return [
    {
      type: "assistant",
      timestamp: at(0),
      message: { role: "assistant", content: [{ type: "toolCall", id: "toolu_cell", name: "codemode", arguments: { code: "…" } }] },
    },
    {
      type: "toolResult",
      timestamp: at(4),
      message: {
        role: "toolResult",
        toolCallId: "toolu_cell",
        content: [{ type: "text", text: "" }],
        nestedCalls: {
          complete: true,
          calls: [
            {
              id: "toolu_cell/1",
              name: "specialist_dispatch",
              status: "ok",
              arguments: { specialist: first.specialist, ...(first.work ? { issue_ref: first.work } : {}) },
              durationMs: 1000,
            },
            {
              id: "toolu_cell/2",
              name: "specialist_dispatch",
              status: "ok",
              arguments: { specialist: second.specialist, ...(second.work ? { issue_ref: second.work } : {}) },
              durationMs: 1000,
            },
          ],
        },
      },
    },
  ]
}

function wake(seconds: number, activationId: string, specialist: string, issueRef: string | null): Record<string, unknown> {
  return {
    type: "custom_message",
    timestamp: at(seconds),
    customType: "specialist_settled",
    details: { activationId, specialist, ...(issueRef ? { issueRef } : {}), outcome: "completed" },
  }
}

test("two pendings of one specialist are told apart by their work ref", () => {
  resetSpecialists()
  const entries = [
    ...twoNestedDispatches({ specialist: "executor", work: "XTRM-1" }, { specialist: "executor", work: "XTRM-2" }),
    wake(600, "act:one", "executor", "XTRM-2"),
    wake(900, "act:two", "executor", "XTRM-1"),
  ]
  const rows = scanTranscriptRows(entries, "pi")
  const dispatched = rows.filter((row) => row.verb === "dispatched")
  assert.equal(dispatched.length, 2)
  assert.equal(dispatched.find((row) => row.activationId === "act:one")?.work, "XTRM-2")
  assert.equal(dispatched.find((row) => row.activationId === "act:two")?.work, "XTRM-1")
})

test("two pendings of one specialist with no work ref stay unmatched rather than guessed", () => {
  resetSpecialists()
  const entries = [
    ...twoNestedDispatches({ specialist: "advisor", work: null }, { specialist: "advisor", work: null }),
    wake(600, "act:amb", "advisor", null),
  ]
  const rows = scanTranscriptRows(entries, "pi")
  assert.equal(rows.filter((row) => row.verb === "dispatched").length, 1)
  // Ambiguous: the wake's own time stands in, so the row is late, never wrong.
  assert.equal(rows.find((row) => row.verb === "dispatched")?.at, ms(600))
})

test("a pending left behind hours earlier cannot time a later dispatch", () => {
  resetSpecialists()
  const stale = twoNestedDispatches({ specialist: "executor", work: "XTRM-9" }, { specialist: "executor", work: null })
  const entries = [...stale, wake(7 * 60 * 60, "act:late", "executor", "XTRM-9")]
  const rows = scanTranscriptRows(entries, "pi")
  const dispatched = rows.find((row) => row.verb === "dispatched")
  assert.equal(dispatched?.at, ms(7 * 60 * 60))
})

test("a failed settlement is a failure row carrying the error", () => {
  resetSpecialists()
  const entries: Record<string, unknown>[] = piEntries().slice(0, 2)
  entries.push({
    type: "custom_message",
    timestamp: at(90),
    customType: "specialist_settled",
    details: { activationId: "act:aaa", specialist: "pr-reviewer", outcome: "failed", error: "Timeout after 900 s" },
  })
  const rows = scanTranscriptRows(entries, "pi")
  const last = rows[rows.length - 1]
  assert.equal(last.verb, "failed")
  assert.equal(last.body, "Timeout after 900 s")
  assert.equal(last.waking, true)
  assert.equal(specialistEventStatus(last.verb), "error")
})

test("escalation, stop, resume and retry are rows too; result reads are not", () => {
  resetSpecialists()
  const entries: Record<string, unknown>[] = [...piEntries().slice(0, 2)]
  entries.push(
    {
      type: "custom_message",
      timestamp: at(30),
      customType: "specialist_ask",
      details: { activationId: "act:aaa", specialist: "pr-reviewer", kind: "escalation", body: "Blocked: no lease." },
    },
    {
      type: "assistant",
      timestamp: at(40),
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", id: "toolu_02", name: "specialist_stop_activation", arguments: { activation_id: "act:aaa" } },
        ],
      },
    },
    {
      type: "toolResult",
      timestamp: at(41),
      message: {
        role: "toolResult",
        toolCallId: "toolu_02",
        content: [{ type: "text", text: JSON.stringify({ status: "stopped", activation_id: "act:aaa" }) }],
      },
    },
    {
      type: "assistant",
      timestamp: at(50),
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", id: "toolu_03", name: "specialist_resume", arguments: { activation_id: "act:aaa" } },
        ],
      },
    },
    {
      type: "toolResult",
      timestamp: at(51),
      message: {
        role: "toolResult",
        toolCallId: "toolu_03",
        content: [{ type: "text", text: JSON.stringify({ status: "resumed", activation_id: "act:aaa" }) }],
      },
    },
    {
      type: "assistant",
      timestamp: at(52),
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", id: "toolu_04", name: "specialist_retry", arguments: { activation_id: "act:aaa" } },
        ],
      },
    },
    {
      type: "toolResult",
      timestamp: at(53),
      message: {
        role: "toolResult",
        toolCallId: "toolu_04",
        content: [{ type: "text", text: JSON.stringify({ status: "retried", activation_id: "act:aaa" }) }],
      },
    },
    {
      type: "assistant",
      timestamp: at(54),
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", id: "toolu_05", name: "specialist_result", arguments: { activation_id: "act:aaa" } },
        ],
      },
    },
  )
  const rows = scanTranscriptRows(entries, "pi")
  assert.deepEqual(
    rows.map((entry) => entry.verb),
    ["dispatched", "escalated", "stopped", "resumed", "retried"],
  )
  assert.equal(rows[1].waking, true)
  assert.equal(rows[1].body, "Blocked: no lease.")
  // A stop that the runtime refused is not a stop.
  const refused = scanTranscriptRows(
    [
      ...entries.slice(0, 4),
      {
        type: "toolResult",
        timestamp: at(41.5),
        message: {
          role: "toolResult",
          toolCallId: "toolu_02",
          content: [{ type: "text", text: JSON.stringify({ status: "failed", error: "already settled" }) }],
        },
      },
    ] as unknown as Record<string, unknown>[],
    "pi",
  )
  assert.equal(refused.some((entry) => entry.verb === "stopped"), false)
})

test("a Claude dispatcher transcript yields the same rows through the MCP tool names", () => {
  resetSpecialists()
  const rows = scanTranscriptRows(
    [
      {
        type: "assistant",
        timestamp: at(0),
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_01",
              name: "mcp__plugin_specialists_specialists__specialist_dispatch",
              input: { specialist: "pr-reviewer", issue_ref: "XTRM-1190" },
            },
          ],
        },
      },
      {
        type: "user",
        timestamp: at(1),
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_01",
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    status: "dispatched",
                    activation_id: "act:bbb",
                    specialist: "pr-reviewer",
                    issue_ref: "XTRM-1190",
                  }),
                },
              ],
            },
          ],
        },
      },
    ],
    "claude",
  )
  assert.equal(rows.length, 1)
  assert.equal(rows[0].verb, "dispatched")
  assert.equal(rows[0].activationId, "act:bbb")
  assert.equal(rows[0].work, "XTRM-1190")
})

test("rows join the timeline at their own time, and a waking row sits above its turn", () => {
  const turns = [turn({ id: "t1", start: ms(0) }), turn({ id: "t2", start: ms(61) })]
  const rows = [
    row({ verb: "dispatched", id: "act:aaa:dispatched:1", at: ms(0) }),
    row({ verb: "asked", id: "act:aaa:asked:2", at: ms(60), waking: true, body: "May I use the host image?" }),
  ]
  const items = specialistTimeline(turns, rows)
  assert.deepEqual(
    items.map((item) => (item.kind === "specialist" ? `${item.kind}:${item.row.verb}` : item.id)),
    ["specialist:dispatched", "t1", "specialist:asked", "t2"],
  )
  // Within the wake window (2 s) the row moves above the turn it woke. The turn is anchored at its
  // settling event, 200 ms BEFORE the wake, so plain timestamp order would put the row after it:
  // only the lift produces the asserted order. (XTRM-1208 review, finding 2: without this fixture
  // the test passed with `wakePlacement` deleted.)
  const close = specialistTimeline(
    [turn({ id: "t1", start: ms(0) }), turn({ id: "t2", start: ms(59.7), anchor: ms(59.8) })],
    [row({ verb: "asked", id: "act:aaa:asked:2", at: ms(60), waking: true })],
  )
  assert.deepEqual(
    close.map((item) => (item.kind === "specialist" ? `spec:${item.row.verb}` : item.id)),
    ["t1", "spec:asked", "t2"],
  )
  // Outside the window the row keeps its own time: the turn started 3 s before the wake, too early
  // to be the turn the wake opened.
  const late = specialistTimeline(
    [turn({ id: "t1", start: ms(57), anchor: ms(57.5) })],
    [row({ verb: "asked", id: "act:aaa:asked:4", at: ms(60), waking: true })],
  )
  assert.deepEqual(
    late.map((item) => (item.kind === "specialist" ? `spec:${item.row.verb}` : item.id)),
    ["t1", "spec:asked"],
  )
  // A turn of another pane does not adopt the row.
  const other = specialistTimeline(
    [turn({ id: "t9", start: ms(61), agentId: "%9" })],
    [row({ verb: "asked", id: "act:aaa:asked:3", at: ms(60), waking: true })],
  )
  assert.deepEqual(
    other.map((item) => (item.kind === "specialist" ? `spec:${item.row.verb}` : item.id)),
    ["spec:asked", "t9"],
  )
})

test("a waking row does not lift above a pending turn: the lift would strand it at the timeline end", () => {
  // A pending turn sorts after every settled item (pendingRank) and splitPresence then extracts
  // it to the presence line. Lifting the waking row above it would leave the row after every
  // later settled item, hours out of order (observed live: rows at 2:51 PM below 5:27 PM turns).
  const items = specialistTimeline(
    [
      turn({ id: "t1", start: ms(0) }),
      turn({ id: "tPending", start: ms(59.7), anchor: ms(59.8), pending: true }),
      turn({ id: "tLater", start: ms(3600), anchor: ms(3600) }),
    ],
    [row({ verb: "asked", id: "act:aaa:asked:9", at: ms(60), waking: true })],
  )
  assert.deepEqual(
    items.map((item) => (item.kind === "specialist" ? `spec:${item.row.verb}` : item.id)),
    ["t1", "spec:asked", "tLater", "tPending"],
    "the row keeps its own time while its turn is pending",
  )
})

test("consecutive rows of one activation fold; separated rows do not", () => {
  const rows = [
    row({ verb: "asked", id: "act:aaa:asked:1", at: ms(10), waking: true }),
    row({ verb: "finished", id: "act:aaa:finished:2", at: ms(20), waking: true }),
    row({ verb: "resumed", id: "act:aaa:resumed:3", at: ms(30), waking: false }),
  ]
  const folded = specialistTimeline([turn({ id: "t1", start: ms(0) })], rows)
  assert.deepEqual(
    folded.map((item) => (item.kind === "specialist-group" ? `group:${item.rows.length}` : item.id)),
    ["t1", "group:3"],
  )
  // A turn between two rows of one activation keeps them apart.
  const between = [
    row({ verb: "asked", id: "act:aaa:asked:1", at: ms(10), waking: true }),
    row({ verb: "finished", id: "act:aaa:finished:2", at: ms(15), waking: false }),
    row({ verb: "resumed", id: "act:aaa:resumed:3", at: ms(30), waking: false }),
  ]
  const separated = specialistTimeline([turn({ id: "t1", start: ms(0) }), turn({ id: "t2", start: ms(20) })], between)
  assert.deepEqual(
    separated.map((item) =>
      item.kind === "specialist-group" ? `group:${item.rows.length}` : item.kind === "specialist" ? `spec:${item.row.verb}` : item.id,
    ),
    ["t1", "group:2", "t2", "spec:resumed"],
  )
})

/** A pane's transcript on disk, so the pane state (not just the scan) can be read. */
function paneFixture(lines: Record<string, unknown>[]): { dir: string; file: string; agent: ViewerAgent } {
  const dir = mkdtempSync(join(tmpdir(), "sp-events-"))
  const file = join(dir, "2026-11-30T14-12-00-000Z_01a20000-0000-7000-8000-000000000001.jsonl")
  writeFileSync(file, lines.map((entry) => `${JSON.stringify(entry)}\n`).join(""))
  const agent = {
    id: "%7",
    paneId: "%7",
    panePid: 4242,
    piPid: 4242,
    tmuxSession: "xx",
    windowIndex: 0,
    windowId: "@0",
    windowName: "w0",
    paneIndex: 0,
    name: "corefix",
    title: "",
    cwd: dir,
    sessionFile: file,
    sessionId: "01a20000-0000-7000-8000-000000000001",
    sessionName: "corefix",
    provider: "pi",
    model: "claude-opus-4-5",
    thinkingLevel: null,
    role: "worker",
    modifiedAt: T0,
    lastWriteAt: T0,
    eventCount: lines.length,
    status: "idle",
    statusNote: null,
    statusDetail: null,
  } as unknown as ViewerAgent
  return { dir, file, agent }
}

test("a pane stamps its own name on its rows, and a running activation's newest row is live", () => {
  const { dir, file, agent } = paneFixture(piEntries().slice(0, 2))
  resetSpecialists()
  try {
    // The dispatch is the newest row of an activation nothing has closed: it is the live line, and
    // the addressee of every specialist-first row is the pane's own name.
    refreshSpecialists([agent], { hostStart: () => T0 - 60_000 })
    const live = specialistEventRows(agent)
    assert.deepEqual(live.map((entry) => entry.verb), ["dispatched"])
    assert.equal(live[0].dispatcher, "corefix")
    assert.equal(live[0].paneId, "%7")
    assert.equal(live[0].live, true)

    // The settlement arrives: the dispatch stops being live, and the newest row is not live either.
    appendFileSync(file, `${JSON.stringify(piEntries()[3])}\n`)
    refreshSpecialists([agent], { hostStart: () => T0 - 60_000 })
    const settled = specialistEventRows(agent)
    assert.deepEqual(settled.map((entry) => entry.verb), ["dispatched", "finished"])
    assert.deepEqual(settled.map((entry) => entry.live), [false, false])
  } finally {
    rmSync(dir, { recursive: true, force: true })
    resetSpecialists()
  }
})

test("a row whose host is gone leaves with its activation", () => {
  const { dir, agent } = paneFixture(piEntries().slice(0, 2))
  resetSpecialists()
  try {
    refreshSpecialists([agent], { hostStart: () => T0 + 86_400_000 })
    assert.deepEqual(specialistEventRows(agent), [], "a dispatch older than the host process leaves no row")
  } finally {
    rmSync(dir, { recursive: true, force: true })
    resetSpecialists()
  }
})

test("the same pane id on another host, socket, or generation cannot inherit an activation", () => {
  const { dir, agent } = paneFixture(piEntries().slice(0, 2))
  resetSpecialists()
  try {
    const original = { ...agent, key: agentKey("laptop", "/tmux/default", agent.paneId), tmuxEpoch: "41" }
    const other = [
      { ...original, key: agentKey("desktop", "/tmux/default", agent.paneId) },
      { ...original, key: agentKey("laptop", "/tmux/secondary", agent.paneId) },
      { ...original, tmuxEpoch: "42" },
    ].map((candidate) => ({ ...candidate, sessionFile: null }))
    refreshSpecialists([original, ...other], { hostStart: () => T0 - 60_000 })
    const [row] = specialistEventRows(original)
    assert.equal(row.verb, "dispatched")
    assert.ok(activationOf(original, row.activationId))
    for (const candidate of other) {
      assert.equal(activationOf(candidate, row.activationId), null)
      assert.deepEqual(specialistEventRows(candidate), [])
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
    resetSpecialists()
  }
})

test("the thread payload carries the rows of the dispatchers in scope, and no others", () => {
  const { dir, agent } = paneFixture(piEntries())
  resetSpecialists()
  try {
    refreshSpecialists([agent], { hostStart: () => T0 - 60_000 })
    const session = { name: "xx", serverId: "srv", agents: [agent], version: "v1", capturedAt: T0 }
    const whole = cachedThread(session, { scope: "branch" })
    assert.deepEqual(
      (whole.specialists ?? []).map((entry) => `${entry.dispatcher} ${entry.verb} ${entry.work}`),
      ["corefix dispatched XTRM-1190", "corefix asked XTRM-1190", "corefix finished XTRM-1190"],
    )
    // A scope that shows another agent's pane carries no rows: the thread shows its own dispatchers.
    const other = cachedThread(session, { scope: "branch", agentIds: ["%9"] })
    assert.deepEqual(other.specialists, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
    resetSpecialists()
  }
})

test("a poll that carries no event still offers the rows when they moved", () => {
  const before = [row({ verb: "dispatched", live: true })]
  assert.equal(specialistRowsChanged(before, before), false)
  assert.equal(specialistRowsChanged(before, []), true, "a row whose host is gone is a change")
  assert.equal(specialistRowsChanged(before, [{ ...before[0], live: false }]), true, "a settled live line is a change")
  assert.equal(specialistRowsChanged(undefined, []), false)
})

test("the fold line uses the row grammar: specialist-first, no verb", () => {
  assert.deepEqual(specialistParties(row({ verb: "asked" })), { lead: "pr-reviewer", to: "corefix" })
  // Same fallback rule as a row: without a dispatcher there is no arrow and no invented name.
  assert.deepEqual(specialistParties(row({ verb: "asked", dispatcher: "" })), { lead: "pr-reviewer", to: "" })
})



test("confirmed reply and steer results project dispatcher prose; refusals and duplicate deliveries do not", () => {
  const entries = piEntries().slice(0, 3)
  const call = (id: string, name: string, args: Record<string, unknown>, second: number) => ({ type: "assistant", timestamp: at(second), message: { role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] } })
  const result = (id: string, payload: Record<string, unknown>, second: number) => ({ type: "toolResult", timestamp: at(second), message: { role: "toolResult", toolCallId: id, content: [{ type: "text", text: JSON.stringify(payload) }] } })
  const answer = { status: "answered", activation_id: "act:aaa", message_id: "msg:1" }
  entries.push(call("reply", "specialist_reply", { body: "Use the host image", message_id: "ask:1" }, 65), result("reply", answer, 66), result("reply", answer, 67),
    call("steer", "specialist_steer", { activation_id: "act:aaa", message: "Check the pinned SHA" }, 70), result("steer", { status: "steered", activation_id: "act:aaa" }, 71),
    call("refused", "specialist_reply", { body: "Never delivered", message_id: "ask:2" }, 75), result("refused", { status: "error", activation_id: "act:aaa" }, 76))
  const rows = scanTranscriptRows(entries, "pi")
  const messages = rows.filter(row => row.verb === "replied" || row.verb === "steered")
  assert.deepEqual(messages.map(row => [row.verb, row.body, row.at]), [["replied", "Use the host image", ms(66)], ["steered", "Check the pinned SHA", ms(71)]])
})
