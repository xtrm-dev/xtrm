import { strict as assert } from "node:assert"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

import { activationOf, refreshSpecialists, resetSpecialists, rowOfSessionFile, scanTranscript, shapeOfSessionFile } from "../server/specialists.ts"
import type { ViewerAgent } from "../src/shared/types.ts"
import {
  ACTIVATION_QUIET_MS,
  activationMarker,
  activationRepo,
  nestedActivations,
  activationMetrics,
  activationStatus,
  activationVerb,
  formatElapsed,
  formatSpend,
  orderActivations,
  type SpecialistActivation,
} from "../src/shared/specialists.ts"

/** One activation with everything the display functions read, at a fixed point in time. */
function activation(extra: Partial<SpecialistActivation> = {}): SpecialistActivation {
  return {
    id: "act:9a61d0c4-3410-4f0a-9f6f-7d2c0a3b5e21",
    specialist: "executor",
    work: "CORE-2834",
    phase: "running",
    dispatchedAt: 1_000_000,
    lastActivityAt: 1_000_000,
    askedAt: null,
    askKind: null,
    sessionFile: null,
    sessionId: null,
    worktree: null,
    model: "claude-sonnet-4-5",
    thinkingLevel: "high",
    turns: 3,
    tokens: { input: 8_000, output: 4_000, cacheRead: 200, cacheWrite: 100 },
    resultStatus: null,
    note: null,
    ...extra,
  }
}

test("elapsed, spend and turns read as the runtime writes them", () => {
  assert.equal(formatElapsed(42), "42s")
  assert.equal(formatElapsed(134), "2m14s")
  assert.equal(formatElapsed(3_900), "1h05m")
  assert.equal(formatSpend({ input: 400, output: 100, cacheRead: 0, cacheWrite: 0 }), "500")
  assert.equal(formatSpend({ input: 8_000, output: 4_000, cacheRead: 200, cacheWrite: 100 }), "12k")
  assert.equal(formatSpend({ input: 120_000, output: 40_000, cacheRead: 0, cacheWrite: 0 }), "160k")
  assert.equal(formatSpend(null), "")
})

test("every native phase maps to the runtime's own word and marker", () => {
  const now = 1_010_000
  assert.equal(activationVerb(activation({ phase: "running" }), now), "running")
  assert.equal(activationVerb(activation({ phase: "starting" }), now), "starting")
  assert.equal(activationVerb(activation({ phase: "settled" }), now), "settled")
  assert.equal(activationVerb(activation({ phase: "failed" }), now), "failed")
  assert.equal(activationVerb(activation({ phase: "stopping" }), now), "stopping")
  assert.equal(activationVerb(activation({ phase: "stopped" }), now), "stopped")
  assert.equal(activationVerb(activation({ phase: "needs_reply" }), now), "needs reply")
  assert.equal(activationVerb(activation({ phase: "escalated" }), now), "escalated")
  assert.equal(activationVerb(activation({ phase: "needs_reply", askedAt: 1_009_000 }), now), "blocked")
  // The runtime's idle rule: a live activation that wrote nothing for 30 s reads idle.
  assert.equal(activationVerb(activation({ phase: "running", lastActivityAt: now - 31_000 }), now), "idle")

  assert.equal(activationMarker(activation({ phase: "settled" })), "✓")
  assert.equal(activationMarker(activation({ phase: "failed" })), "✕")
  assert.equal(activationMarker(activation({ phase: "needs_reply", askedAt: 1 })), "!")
  assert.equal(activationMarker(activation({ phase: "running" })), "◐")
})

test("metrics keep the runtime's order: elapsed, turns, spend", () => {
  const now = 1_134_000
  assert.equal(activationMetrics(activation({ lastActivityAt: now }), now), "2m14s 3 turns 12k")
  assert.equal(activationMetrics(activation({ phase: "needs_reply", askedAt: now - 5_000 }), now), "asked 5s")
  assert.equal(activationMetrics(activation({ lastActivityAt: now - 45_000 }), now), "idle 45s")
})

test("the sidebar derives its dot from the native phase, and waits on the viewer's quiet rule", () => {
  const now = 2_000_000
  assert.deepEqual(activationStatus(activation({ phase: "running", lastActivityAt: now }), now), { status: "working", note: "" })
  assert.deepEqual(activationStatus(activation({ phase: "running", lastActivityAt: now - 31_000 }), now), {
    status: "quiet",
    note: "no output for 31s",
  })
  assert.equal(activationStatus(activation({ phase: "needs_reply", askedAt: now - 1_000 }), now).status, "attention")
  assert.equal(activationStatus(activation({ phase: "escalated", askedAt: now - 1_000 }), now).status, "attention")
  assert.equal(activationStatus(activation({ phase: "failed" }), now).status, "error")
  assert.equal(activationStatus(activation({ phase: "settled", lastActivityAt: now }), now).status, "waiting")
  assert.equal(activationStatus(activation({ phase: "settled", lastActivityAt: now - ACTIVATION_QUIET_MS - 1 }), now).status, "quiet")
  assert.equal(activationStatus(activation({ phase: "uncertain" }), now).status, "unknown")
  assert.equal(activationStatus(activation({ phase: "stopped" }), now).status, "idle")
})

test("rows order as the plugin orders them: blocked, then live, then the rest", () => {
  const blocked = activation({ id: "act:b", phase: "needs_reply", askedAt: 5 })
  const live = activation({ id: "act:l", phase: "running" })
  const settled = activation({ id: "act:s", phase: "settled" })
  assert.deepEqual(
    orderActivations([settled, live, blocked]).map((row) => row.id),
    ["act:b", "act:l", "act:s"],
  )
})

test("the join reads a Pi dispatcher: dispatch, stop, resume and the settled wake", () => {
  const entries: Record<string, unknown>[] = [
    {
      type: "message",
      timestamp: "2026-11-29T11:00:20.000Z",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "call_1", name: "specialist_dispatch", arguments: { specialist: "executor", issue_ref: "CORE-2834" } }],
      },
    },
    {
      type: "message",
      timestamp: "2026-11-29T11:00:21.000Z",
      message: {
        role: "toolResult",
        toolCallId: "call_1",
        content: [
          {
            type: "text",
            text: JSON.stringify({ status: "dispatched", activation_id: "act:9a61d0c4-341", specialist: "executor", issue_ref: "CORE-2834", state: "starting", bead_id: "CORE-2834" }),
          },
        ],
      },
    },
    {
      type: "message",
      timestamp: "2026-11-29T11:30:00.000Z",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "call_2", name: "specialist_stop_activation", arguments: { activation_id: "act:9a61d0c4-341", reason: "review posted" } }],
      },
    },
    {
      type: "message",
      timestamp: "2026-11-29T11:30:01.000Z",
      message: { role: "toolResult", toolCallId: "call_2", content: [{ type: "text", text: JSON.stringify({ status: "stopped", activation_id: "act:9a61d0c4-341" }) }] },
    },
    {
      type: "message",
      timestamp: "2026-11-29T11:40:00.000Z",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "call_3", name: "specialist_resume", arguments: { activation_id: "act:9a61d0c4-341" } }],
      },
    },
    {
      type: "message",
      timestamp: "2026-11-29T11:40:01.000Z",
      message: { role: "toolResult", toolCallId: "call_3", content: [{ type: "text", text: JSON.stringify({ status: "resumed", activation_id: "act:9a61d0c4-341" }) }] },
    },
    {
      type: "custom_message",
      timestamp: "2026-11-29T11:41:00.000Z",
      customType: "specialist_settled",
      details: { activationId: "act:9a61d0c4-341", specialist: "executor", outcome: "completed", beadId: "CORE-2834" },
    },
    {
      type: "custom_message",
      timestamp: "2026-11-29T11:42:00.000Z",
      customType: "specialist_ask",
      details: { activationId: "act:9a61d0c4-341", specialist: "executor", kind: "question", body: "Which branch?" },
    },
  ]
  const edges = scanTranscript(entries, "pi")
  assert.equal(edges.length, 1)
  const [edge] = edges
  assert.equal(edge.id, "act:9a61d0c4-341")
  assert.equal(edge.specialist, "executor")
  assert.equal(edge.work, "CORE-2834")
  assert.equal(edge.stopped, false, "a resume clears the stop")
  assert.ok(edge.resumedAt)
  assert.deepEqual(edge.settled?.outcome, "completed")
  assert.deepEqual(edge.ask?.kind, "question")
})

test("the join reads a Claude dispatcher under the plugin's tool names", () => {
  const entries: Record<string, unknown>[] = [
    {
      type: "assistant",
      timestamp: "2026-11-29T12:00:00.000Z",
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
      timestamp: "2026-11-29T12:00:20.000Z",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_01",
            content: [{ type: "text", text: JSON.stringify({ status: "dispatched", activation_id: "act:389f7f32-443", specialist: "pr-reviewer", issue_ref: "XTRM-1190" }) }],
          },
        ],
      },
    },
    {
      type: "user",
      timestamp: "2026-11-29T12:05:00.000Z",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_01", content: [{ type: "text", text: JSON.stringify({ status: "dispatched", activation_id: "act:389f7f32-443", specialist: "pr-reviewer", issue_ref: "XTRM-1190" }) }] },
        ],
      },
    },
  ]
  const edges = scanTranscript(entries, "claude")
  assert.equal(edges.length, 1, "a repeated result for the same call never duplicates the edge")
  assert.equal(edges[0].specialist, "pr-reviewer")
  assert.equal(edges[0].work, "XTRM-1190")
})

test("a Claude stop_activation removes the row, under the tool's real name", () => {
  // Recorded shape (2026-11-29, act:af2b075c-604 in the threadlead2 transcript): the plugin prefix
  // plus the native name `specialist_stop_activation`, answered with status "stopped".
  const entries: Record<string, unknown>[] = [
    {
      type: "assistant",
      timestamp: "2026-11-29T12:45:45.000Z",
      message: {
        role: "assistant",
        content: [
          { type: "tool_use", id: "toolu_d", name: "mcp__plugin_specialists_specialists__specialist_dispatch", input: { specialist: "pr-reviewer", issue_ref: "XTRM-1189" } },
        ],
      },
    },
    {
      type: "user",
      timestamp: "2026-11-29T12:45:50.000Z",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_d", content: [{ type: "text", text: JSON.stringify({ status: "dispatched", activation_id: "act:af2b075c-604", specialist: "pr-reviewer", issue_ref: "XTRM-1189" }) }] },
        ],
      },
    },
    {
      type: "assistant",
      timestamp: "2026-11-29T14:02:11.000Z",
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "toolu_s",
            name: "mcp__plugin_specialists_specialists__specialist_stop_activation",
            input: { activation_id: "act:af2b075c-604", reason: "PARTIAL (LOW only) posted" },
          },
        ],
      },
    },
    {
      type: "user",
      timestamp: "2026-11-29T14:02:12.000Z",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_s",
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  status: "stopped",
                  activation_id: "act:af2b075c-604",
                  cancelled_asks: ["msg:c7302194-32e"],
                  cancelled_asks_note: "Cancelled by the stop so the activation could be disposed.",
                }),
              },
            ],
          },
        ],
      },
    },
  ]
  const edges = scanTranscript(entries, "claude")
  assert.equal(edges.length, 1)
  assert.equal(edges[0].stopped, true, "the row must leave the tree once stopped")

  // And the same stop on the Pi transport, which registers the identical tool name.
  const pi: Record<string, unknown>[] = [
    {
      type: "message",
      timestamp: "2026-11-29T12:45:45.000Z",
      message: { role: "assistant", content: [{ type: "toolCall", id: "call_d", name: "specialist_dispatch", arguments: { specialist: "executor", issue_ref: "CORE-1" } }] },
    },
    {
      type: "message",
      timestamp: "2026-11-29T12:45:46.000Z",
      message: { role: "toolResult", toolCallId: "call_d", content: [{ type: "text", text: JSON.stringify({ status: "dispatched", activation_id: "act:aa1", specialist: "executor", issue_ref: "CORE-1" }) }] },
    },
    {
      type: "message",
      timestamp: "2026-11-29T13:00:00.000Z",
      message: { role: "assistant", content: [{ type: "toolCall", id: "call_s", name: "specialist_stop_activation", arguments: { activation_id: "act:aa1" } }] },
    },
    {
      type: "message",
      timestamp: "2026-11-29T13:00:01.000Z",
      message: { role: "toolResult", toolCallId: "call_s", content: [{ type: "text", text: JSON.stringify({ status: "stopped", activation_id: "act:aa1" }) }] },
    },
  ]
  assert.equal(scanTranscript(pi, "pi")[0].stopped, true)
})

test("an activation dispatched before the pane's host process started is not shown", () => {
  // A native activation lives in the dispatcher's own process: a dispatch older than that process
  // belongs to a host that is gone, so its row must not survive a restart (defect: %5 XTRM-1137,
  // %7 XTRM-1156 read "running" for days).
  const dir = mkdtempSync(join(tmpdir(), "sp-ghost-"))
  const file = join(dir, "2026-11-25T10-00-00-000Z_01a20000-0000-7000-8000-000000000001.jsonl")
  const dispatched = Date.parse("2026-11-25T10:00:05.000Z")
  writeFileSync(
    file,
    [
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-11-25T10:00:05.000Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_01",
              name: "mcp__plugin_specialists_specialists__specialist_dispatch",
              input: { specialist: "pr-reviewer", issue_ref: "XTRM-1137" },
            },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        timestamp: "2026-11-25T10:00:06.000Z",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_01",
              content: [
                {
                  type: "text",
                  text: JSON.stringify({ status: "dispatched", activation_id: "act:1a293be6-a82", specialist: "pr-reviewer", issue_ref: "XTRM-1137" }),
                },
              ],
            },
          ],
        },
      }),
    ].join("\n") + "\n",
  )
  const agent = {
    id: "%5",
    paneId: "%5",
    panePid: 4242,
    provider: "claude",
    piPid: 4242,
    tmuxSession: "xx",
    windowIndex: 0,
    windowId: "@0",
    windowName: "w0",
    paneIndex: 0,
    name: "25nn",
    title: "",
    cwd: dir,
    sessionFile: file,
    sessionId: "01a20000-0000-7000-8000-000000000001",
    sessionName: "25nn",
    model: "claude-opus-4-5",
    thinkingLevel: null,
    role: "worker",
    modifiedAt: dispatched,
    lastWriteAt: dispatched,
    eventCount: 2,
    status: "idle",
    statusNote: null,
    statusDetail: null,
  } as unknown as ViewerAgent

  // The host process started a day after the dispatch: the activation died with the old host.
  resetSpecialists()
  const ghost = refreshSpecialists([agent], { hostStart: () => dispatched + 86_400_000 })
  assert.equal(ghost.byPane.get("%5") ?? null, null, "a dispatch older than the host process leaves no row")

  // The same edge survives while the host that dispatched it is still the one running.
  resetSpecialists()
  const live = refreshSpecialists([agent], { hostStart: () => dispatched - 60_000 })
  assert.equal(live.byPane.get("%5")?.length, 1, "a dispatch inside the host's lifetime keeps its row")
  rmSync(dir, { recursive: true, force: true })
})

test("an open escalation reads blocked, not running (the host's escalate_to_coordinator)", () => {
  // Recorded shape: the child transcript of XTRM-1156 under %7 ends with an open
  // `escalate_to_coordinator` call (2026-11-28T01:16:28Z) that nobody answered. The host registers
  // the tool as `escalate_to_coordinator` (ask-tool.ts:54), not `escalate_coordinator`.
  const dir = mkdtempSync(join(tmpdir(), "sp-ask-"))
  const file = join(dir, "2026-11-28T01-06-53-068Z_01a21fb0-d80c-7384-8840-cc6f7b79b825.jsonl")
  writeFileSync(
    file,
    [
      JSON.stringify({
        type: "session",
        version: 3,
        id: "01a21fb0-d80c-7384-8840-cc6f7b79b825",
        timestamp: "2026-11-28T01:06:53.068Z",
        cwd: "/home/dawid/dev/xtrm/.xtrm/worktrees/xtrm-sp-pr-reviewer-xtrm-1156",
      }),
      JSON.stringify({
        type: "message",
        timestamp: "2026-11-28T01:16:24.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "Review posted." }], stopReason: "toolUse" },
      }),
      JSON.stringify({
        type: "message",
        timestamp: "2026-11-28T01:16:28.000Z",
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", id: "call_5d1b0ea322b5444fad801632", name: "escalate_to_coordinator", arguments: { blocker: "FINAL VERDICT: PARTIAL" } },
          ],
        },
      }),
    ].join("\n") + "\n",
  )
  const shape = shapeOfSessionFile(file)
  assert.equal(shape.phase, "escalated", "an unanswered escalation is blocked, not live")
  assert.equal(shape.askKind, "escalation")
  rmSync(dir, { recursive: true, force: true })
})

test("a rejected dispatch is not an activation", () => {
  const entries: Record<string, unknown>[] = [
    {
      type: "message",
      timestamp: "2026-11-29T11:00:20.000Z",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "call_1", name: "specialist_dispatch", arguments: { specialist: "executor", issue_ref: "CORE-1" } }],
      },
    },
    {
      type: "message",
      timestamp: "2026-11-29T11:00:21.000Z",
      message: { role: "toolResult", toolCallId: "call_1", content: [{ type: "text", text: JSON.stringify({ status: "rejected", reason: "SPECIALIST_DISPATCH_REJECTED_INCOMPLETE_CONTRACT" }) }] },
    },
  ]
  assert.deepEqual(scanTranscript(entries, "pi"), [])
})


test("a nest draws live and blocked activations only", () => {
  const rows = [
    { id: "a", phase: "running" as const },
    { id: "b", phase: "needs_reply" as const },
    { id: "c", phase: "settled" as const },
    { id: "d", phase: "stopped" as const },
    { id: "e", phase: "failed" as const },
  ]
  assert.deepEqual(nestedActivations(rows).map((row) => row.id), ["a", "b", "e"])
})

test("a settled activation keeps no row but still answers the view, so it can be resumed", () => {
  // §3.8 hides a finished activation from the tree; §9.1 must still address it, because resume is
  // exactly the action a settled activation takes. `activationOf` reads the unfiltered projection.
  const dir = mkdtempSync(join(tmpdir(), "sp-settled-"))
  const file = join(dir, "2026-11-29T13-00-00-000Z_01a23000-0000-7000-8000-000000000002.jsonl")
  const dispatched = Date.parse("2026-11-29T13:00:05.000Z")
  writeFileSync(
    file,
    [
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-11-29T13:00:05.000Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "call_1",
              name: "specialist_dispatch",
              arguments: { specialist: "reviewer", issue_ref: "CORE-2798" },
            },
          ],
        },
      }),
      JSON.stringify({
        type: "message",
        timestamp: "2026-11-29T13:00:06.000Z",
        message: {
          role: "toolResult",
          toolCallId: "call_1",
          content: [{ type: "text", text: JSON.stringify({ status: "dispatched", activation_id: "act:cc9ad0a6-925", specialist: "reviewer", issue_ref: "CORE-2798" }) }],
        },
      }),
      JSON.stringify({
        type: "custom_message",
        timestamp: "2026-11-29T13:06:00.000Z",
        customType: "specialist_settled",
        details: { activationId: "act:cc9ad0a6-925", specialist: "reviewer", outcome: "completed" },
      }),
    ].join("\n") + "\n",
  )
  const agent = {
    id: "%31",
    paneId: "%31",
    panePid: 5252,
    provider: "pi",
    piPid: 5252,
    tmuxSession: "xx",
    windowIndex: 0,
    windowId: "@0",
    windowName: "w0",
    paneIndex: 0,
    name: "corefix",
    title: "",
    cwd: dir,
    sessionFile: file,
    sessionId: "01a23000-0000-7000-8000-000000000002",
    sessionName: "corefix",
    model: "zai/glm-4.6",
    thinkingLevel: null,
    role: "worker",
    modifiedAt: dispatched,
    lastWriteAt: dispatched,
    eventCount: 3,
    status: "idle",
    statusNote: null,
    statusDetail: null,
  } as unknown as ViewerAgent
  resetSpecialists()
  const joined = refreshSpecialists([agent], { hostStart: () => dispatched - 60_000 })
  assert.equal(joined.byPane.has("%31"), false, "a settled activation keeps no visible row")
  const known = activationOf(agent, "act:cc9ad0a6-925")
  assert.ok(known, "the view still finds it")
  assert.equal(known.activation.phase, "settled")
  assert.equal(known.activation.resultStatus, "completed")
  assert.equal(activationOf(agent, "act:nope"), null)
  rmSync(dir, { recursive: true, force: true })
})

test("the activation row marks windowed counts and reads the worktree from the header", () => {
  // The reviewer's two majors: a windowed `toActivation` reported 10 turns and 20 000 tokens for a
  // transcript that has 20 and 20 000, plainly and without a marker, and the worktree was null
  // because `cwd` lives only in the first `session` record that no tail window holds.
  const dir = mkdtempSync(join(tmpdir(), "sp-row-"))
  const file = join(dir, "2026-12-01T10-00-00-000Z_01a24000-0000-7000-8000-000000000000.jsonl")
  const cwd = "/home/example/dev/xtrm/.xtrm/worktrees/xtrm-xt-pi-worker"
  const header = JSON.stringify({ type: "session", version: 3, id: "01a24000", timestamp: "2026-12-01T10:00:00.000Z", cwd }) + "\n"
  const turns = Array.from({ length: 20 }, (_, index) => JSON.stringify({
    type: "message", id: `t${index}`, parentId: index ? `t${index - 1}` : null, timestamp: `2026-12-01T10:${String(10 + index).padStart(2, "0")}:00.000Z`,
    message: {
      role: "assistant", model: "zai/glm-4.6", stopReason: "stop",
      usage: { input: 400, output: 100, cacheRead: 400, cacheWrite: 100 },
      content: [{ type: "text", text: `turn ${index} ${"p".repeat(600)}` }],
    },
  }) + "\n").join("")
  writeFileSync(file, header + turns)
  const old = process.env.THREADS_TAIL_BYTES
  process.env.THREADS_TAIL_BYTES = "4096"
  try {
    // The seam reads the same tail window the poll does: 20 turns are written, the window holds
    // four, and the header record with `cwd` is outside it.
    const windowed = shapeOfSessionFile(file)
    assert.equal(windowed.turns, 4, "the window sees only its own turns")
    assert.equal(windowed.worktree, null, "and cannot see cwd — the defect the header read closes")
    const row = rowOfSessionFile(file)
    assert.equal(row.turns, windowed.turns, "the row and the seam read the same window")
    assert.equal(row.worktree, cwd, "the row reads the header it cannot see in a window")
    assert.equal(row.partial, true, "the row says its counts are a window, not the file")
    assert.ok(row.turns > 0 && row.turns < 20, `the row claims the turns it can see, not 20: ${row.turns}`)
    assert.ok(row.tokens !== null)
    const total = row.tokens.input + row.tokens.output + row.tokens.cacheRead + row.tokens.cacheWrite
    assert.ok(total > 0 && total < 20_000, `the row's spend is a lower bound too: ${total}`)
    // What the operator reads: a marked lower bound, never the half number printed plainly.
    const shown = activationMetrics({ ...activation({ phase: "settled" }), turns: row.turns, tokens: row.tokens, partial: row.partial }, 1_000_000 + 42_000)
    assert.match(shown, /\d+ turns\+/, "a windowed row marks its turn count")
    assert.match(shown, /\+$/, "and marks its spend")
  } finally {
    if (old === undefined) delete process.env.THREADS_TAIL_BYTES
    else process.env.THREADS_TAIL_BYTES = old
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a record dropped at the end of the file marks the row partial too", () => {
  // The retarget loop throws away the read that met the oversized record, and an EOF-dropped record
  // leaves `range.start` at 0, so `partial` derived from the window edge said "exact" while a turn
  // was missing: three assistant turns written, two counted, no marker (XTRM-1225 review
  // 6140806903, major 1). The marker now comes from the read's own skip, kept on the chunk.
  const dir = mkdtempSync(join(tmpdir(), "sp-eof-"))
  const file = join(dir, "2026-12-01T11-00-00-000Z_01a24000-1111-7000-8000-000000000000.jsonl")
  const turn = (index: number, pad: number) => JSON.stringify({
    type: "message", id: `e${index}`, parentId: index ? `e${index - 1}` : null, timestamp: `2026-12-01T11:0${index}:00.000Z`,
    message: {
      role: "assistant", model: "zai/glm-4.6", stopReason: "stop",
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
      content: [{ type: "text", text: `turn ${index} ${"p".repeat(pad)}` }],
    },
  }) + "\n"
  // Two turns a window can hold, then a 9 kB record at EOF that no 4096-byte window can.
  writeFileSync(file, turn(0, 200) + turn(1, 200) + turn(2, 9 * 1024))
  const old = process.env.THREADS_TAIL_BYTES
  process.env.THREADS_TAIL_BYTES = "4096"
  try {
    const row = rowOfSessionFile(file)
    assert.ok(row.turns !== null && row.turns > 0, `the row counts the turns it can read: ${row.turns}`)
    assert.equal(row.partial, true, "a record dropped at EOF is a partial view, not an exact one")
    const shown = activationMetrics({ ...activation({ phase: "settled" }), turns: row.turns, tokens: row.tokens, partial: row.partial }, 1_000_000 + 42_000)
    assert.match(shown, /\d+ turns\+/, "and the operator sees the marker")
  } finally {
    if (old === undefined) delete process.env.THREADS_TAIL_BYTES
    else process.env.THREADS_TAIL_BYTES = old
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the row's repository is the worktree's last segment", () => {
  assert.equal(activationRepo("/home/u/dev/xtrm/.xtrm/worktrees/xtrm-xt-pi-5072/"), "xtrm-xt-pi-5072")
  assert.equal(activationRepo("/tmp/x"), "x")
  assert.equal(activationRepo(null), null)
  assert.equal(activationRepo("   "), null)
})
