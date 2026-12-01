import { strict as assert } from "node:assert"
import { test } from "node:test"

import { turnBlocks } from "../src/lib/fold.ts"
import { channelTurns } from "../src/lib/thread.ts"
import type { ViewerEvent, ViewerPart } from "../src/shared/types.ts"

const AGENT = { agentId: "a1", agentName: "dulu" }

function event(
  seq: number,
  kind: ViewerEvent["kind"],
  extra: Partial<ViewerEvent> = {},
): ViewerEvent {
  return {
    id: `e${seq}`,
    ...AGENT,
    seq,
    at: 1_000 + seq * 1_000,
    kind,
    role: null,
    summary: "",
    onBranch: true,
    ...extra,
  }
}

const said = (seq: number, text: string, parts: ViewerPart[]): ViewerEvent =>
  event(seq, "assistant", { text, parts, effect: "step", summary: text })

const step = (seq: number, name: string): ViewerEvent =>
  event(seq, "assistant", {
    effect: "step",
    summary: `${name} · x`,
    parts: [{ type: "tool-call", toolCallId: `t${seq}`, toolName: name, summary: "x" }],
  })

const result = (seq: number, name: string, callId: string): ViewerEvent =>
  event(seq, "tool-result", {
    effect: "step",
    toolName: name,
    toolCallId: callId,
    summary: `${name} · ok`,
  })

const reply = (seq: number, text: string): ViewerEvent =>
  event(seq, "assistant", { text, parts: [{ type: "text", text }], effect: "reply", summary: text })

function oneTurn(events: ViewerEvent[]) {
  const turns = channelTurns(events)
  assert.equal(turns.length, 1)
  return turns[0]
}

test("narration between tool calls becomes an activity item", () => {
  const turn = oneTurn([
    event(1, "user", { role: "user", text: "go", effect: "open" }),
    said(2, "Let me check the config.", [{ type: "text", text: "Let me check the config." }, { type: "tool-call", toolCallId: "t2", toolName: "read", summary: "config" }]),
    result(3, "read", "t2"),
    reply(4, "Done."),
  ])

  const narration = turn.activity.filter((item) => item.kind === "text")
  assert.equal(narration.length, 1)
  assert.equal(narration[0].text, "Let me check the config.")
  assert.equal(narration[0].label, "Said")
  // The settled reply is `turn.final`, and its text is not repeated as narration.
  assert.equal(turn.final?.text, "Done.")
})

test("a turn splits into prose and runs, in the order the agent worked", () => {
  const turn = oneTurn([
    event(1, "user", { role: "user", text: "go", effect: "open" }),
    said(2, "Looking at the config.", [{ type: "text", text: "Looking at the config." }, { type: "tool-call", toolCallId: "t2", toolName: "read", summary: "a" }]),
    result(3, "read", "t2"),
    step(4, "grep"),
    result(5, "grep", "t4"),
    said(6, "Now the sidebar.", [{ type: "text", text: "Now the sidebar." }, { type: "tool-call", toolCallId: "t6", toolName: "edit", summary: "b" }]),
    result(7, "edit", "t6"),
    reply(8, "Done."),
  ])

  const blocks = turnBlocks(turn)
  // The narration opens the turn, so the first block is prose, not an empty run.
  assert.deepEqual(blocks.map((block) => block.kind), ["prose", "run", "prose", "run"])
  const prose = blocks.filter((block) => block.kind === "prose").map((block) => (block as { text: string }).text)
  assert.deepEqual(prose, ["Looking at the config.", "Now the sidebar."])
  // Each run counts only its own steps: the read and the grep sit between the two narrations.
  const runs = blocks.filter((block) => block.kind === "run") as Array<{ items: Array<{ kind: string }> }>
  assert.deepEqual(runs.map((run) => run.items.filter((item) => item.kind === "tool").length), [2, 1])
})

test("a turn that never narrates is one run and no prose", () => {
  const turn = oneTurn([
    event(1, "user", { role: "user", text: "go", effect: "open" }),
    step(2, "read"),
    result(3, "read", "t2"),
    reply(4, "Done."),
  ])
  const blocks = turnBlocks(turn)
  assert.deepEqual(blocks.map((block) => block.kind), ["run"])
})

test("an empty narration part adds nothing", () => {
  const turn = oneTurn([
    event(1, "user", { role: "user", text: "go", effect: "open" }),
    said(2, "   ", [{ type: "text", text: "   " }, { type: "tool-call", toolCallId: "t2", toolName: "read", summary: "a" }]),
    reply(3, "Done."),
  ])
  assert.equal(turn.activity.filter((item) => item.kind === "text").length, 0)
})
