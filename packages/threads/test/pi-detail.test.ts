import { strict as assert } from "node:assert"
import { test } from "node:test"

import { cap, normalizeEvent, RAW_CAP } from "../server/session.ts"

const AGENT = { id: "%1", name: "worker" }

function assistant(content: unknown[], extra: Record<string, unknown> = {}) {
  return {
    type: "message",
    id: "entry-1",
    parentId: null,
    timestamp: "2026-12-15T00:00:00.000Z",
    message: { role: "assistant", content, timestamp: 1, ...extra },
  }
}

test("a Pi toolCall with argumentsError keeps an error marker and the message", () => {
  const event = normalizeEvent(
    assistant([
      {
        type: "toolCall",
        id: "call_1",
        name: "codemode",
        arguments: {},
        argumentsError: "Unterminated string in JSON at position 217 (line 1 column 218)",
      },
    ]),
    AGENT,
    1,
    true,
  )
  assert.equal(event.kind, "assistant")
  assert.equal(event.isError, true)
  assert.match(event.detailText ?? "", /argumentsError/)
  assert.match(event.detailText ?? "", /Unterminated string in JSON/)
  assert.match(event.parts?.[0]?.input ?? "", /^argumentsError: Unterminated string/)
})

test("a normal Pi toolCall keeps no error marker", () => {
  const event = normalizeEvent(
    assistant([{ type: "toolCall", id: "call_2", name: "bash", arguments: { command: "ls" } }]),
    AGENT,
    1,
    true,
  )
  assert.equal(event.isError, undefined)
  assert.equal(event.detailText, undefined)
  assert.doesNotMatch(event.parts?.[0]?.input ?? "", /argumentsError/)
})

test("a Pi custom entry keeps its data as readable meta text", () => {
  const event = normalizeEvent(
    {
      type: "custom",
      customType: "xtrm-turn-summary",
      data: { seconds: 16, tokens: 36321 },
      id: "c1",
      parentId: null,
      timestamp: "2026-12-15T00:00:00.000Z",
    },
    AGENT,
    1,
    true,
  )
  assert.equal(event.kind, "meta")
  assert.equal(event.summary, "custom · xtrm-turn-summary")
  assert.match(event.text ?? "", /turn summary · 16s · 36,321 tokens/)
})

test("a codemode-store custom entry summarises its set and delete keys", () => {
  const event = normalizeEvent(
    {
      type: "custom",
      customType: "codemode-store",
      data: { set: { review_body: "x".repeat(120) }, delete: ["old_key"] },
      id: "c2",
      parentId: null,
      timestamp: "2026-12-15T00:00:00.000Z",
    },
    AGENT,
    1,
    true,
  )
  assert.match(event.text ?? "", /set review_body \(120 chars\)/)
  assert.match(event.text ?? "", /delete old_key/)
})

test("a Pi toolResult keeps details, nested calls and duration in detailText", () => {
  const event = normalizeEvent(
    {
      type: "message",
      id: "r1",
      parentId: null,
      timestamp: "2026-12-15T00:00:00.000Z",
      message: {
        role: "toolResult",
        toolCallId: "call_1",
        toolName: "bash",
        content: [{ type: "text", text: "done" }],
        details: { exitCode: 0, cwd: "/home/dawid" },
        nestedCalls: {
          calls: [
            { id: "call_1/1", name: "bash", status: "ok", arguments: { command: "ls" }, durationMs: 51 },
          ],
        },
        durationMs: 1234,
        isError: false,
        timestamp: 1,
      },
    },
    AGENT,
    1,
    true,
  )
  assert.equal(event.kind, "tool-result")
  assert.match(event.detailText ?? "", /duration: 1\.2s/)
  assert.match(event.detailText ?? "", /nested calls:/)
  assert.match(event.detailText ?? "", /1\. bash · ls · ok · 51ms/)
  assert.match(event.detailText ?? "", /details:/)
  assert.match(event.detailText ?? "", /"exitCode": 0/)
})

test("a Pi assistant message keeps usage, model and response id in detailText", () => {
  const event = normalizeEvent(
    assistant([{ type: "text", text: "hello" }], {
      usage: { input: 10, output: 5, totalTokens: 15 },
      model: "glm-5.3",
      provider: "opencode-go",
      responseId: "resp_123",
      durationMs: 250,
    }),
    AGENT,
    1,
    true,
  )
  assert.match(event.detailText ?? "", /duration: 250ms/)
  assert.match(event.detailText ?? "", /usage:/)
  assert.match(event.detailText ?? "", /"totalTokens": 15/)
  assert.match(event.detailText ?? "", /model: opencode-go\/glm-5\.3/)
  assert.match(event.detailText ?? "", /response: resp_123/)
})

test("a Pi custom_message keeps details, and a display:false message says so", () => {
  const seen = normalizeEvent(
    {
      type: "custom_message",
      customType: "task_notification",
      content: "<task-notification>done</task-notification>",
      display: true,
      details: { task_id: "bg_1", status: "completed" },
      id: "m1",
      parentId: null,
      timestamp: "2026-12-15T00:00:00.000Z",
    },
    AGENT,
    1,
    true,
  )
  assert.equal(seen.kind, "notice")
  assert.match(seen.summary, /^notice · /)
  assert.match(seen.text ?? "", /details:/)
  assert.match(seen.text ?? "", /bg_1/)

  const hidden = normalizeEvent(
    {
      type: "custom_message",
      customType: "goal-contract",
      content: "Goal mode is inactive.",
      display: false,
      id: "m2",
      parentId: null,
      timestamp: "2026-12-15T00:00:00.000Z",
    },
    AGENT,
    2,
    true,
  )
  assert.match(hidden.summary, /^hidden notice · /)
})

test("a Pi custom_message notice body stays within TEXT_CAP including details", () => {
  const event = normalizeEvent(
    {
      type: "custom_message",
      customType: "task_notification",
      content: "a".repeat(19_000),
      display: true,
      details: { blob: "b".repeat(8_000) },
      id: "mcap",
      parentId: null,
      timestamp: "2026-12-15T00:00:00.000Z",
    },
    AGENT,
    1,
    true,
  )
  assert.equal(event.kind, "notice")
  const text = event.text ?? ""
  assert.ok(text.length > 20_000 && text.length < 20_100, `combined body within TEXT_CAP plus marker, got ${text.length}`)
  assert.match(text, /\n… \[truncated \d+ chars\]$/)
  assert.equal(text.match(/truncated/g)?.length, 1, "exactly one truncation marker")
})

test("a custom_message over TEXT_CAP with details caps once with the true omitted count", () => {
  const details = { blob: "b".repeat(8_000) }
  const event = normalizeEvent(
    {
      type: "custom_message",
      customType: "task_notification",
      content: "a".repeat(25_000),
      display: true,
      details,
      id: "mcap2",
      parentId: null,
      timestamp: "2026-12-15T00:00:00.000Z",
    },
    AGENT,
    1,
    true,
  )
  const text = event.text ?? ""
  const detailsText = cap(JSON.stringify(details, null, 2), RAW_CAP).text
  const joinedLength = 25_000 + 2 + `details:\n${detailsText}`.length
  assert.match(text, new RegExp(`\\n… \\[truncated ${joinedLength - 20_000} chars\\]$`), "single cap on the joined raw body")
  assert.equal(text.match(/truncated/g)?.length, 1)
  assert.ok(text.length < 20_100)
})

test("a Pi system message shows sections and toolsAdded", () => {
  const event = normalizeEvent(
    {
      type: "message",
      id: "s1",
      parentId: null,
      timestamp: "2026-12-15T00:00:00.000Z",
      message: {
        role: "system",
        content: "",
        sections: { preamble: "You are pi.", rules: "<rules>be brief</rules>" },
        toolsAdded: [{ name: "read", description: "Read the contents of a file." }],
        timestamp: 1,
      },
    },
    AGENT,
    1,
    true,
  )
  assert.equal(event.kind, "meta")
  assert.match(event.summary, /system · sections: preamble, rules/)
  assert.match(event.text ?? "", /preamble:\nYou are pi\./)
  assert.match(event.text ?? "", /rules:\n<rules>be brief<\/rules>/)
  assert.match(event.text ?? "", /tools added:/)
  assert.match(event.text ?? "", /- read: Read the contents of a file\./)
})
