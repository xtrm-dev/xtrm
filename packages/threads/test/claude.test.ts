import { strict as assert } from "node:assert"
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { after, test } from "node:test"
import { fileURLToPath } from "node:url"

import {
  claudeAgentName,
  claudeSlug,
  claudeStatusOf,
  normalizeClaudeEvent,
  parseClaudeFile,
  resolveClaudeTranscript,
  resolveClaudeTranscripts,
} from "../server/claude.ts"
import { lastWriteAt } from "../server/session.ts"
import { applyIntercomResults } from "../server/intercom.ts"
import { channelTimeline, channelTurns, dedupeIntercoms } from "../src/lib/thread.ts"
import type { ViewerEvent } from "../src/shared/types.ts"

const HERE = dirname(fileURLToPath(import.meta.url))
const FIXTURE = join(HERE, "fixtures", "claude", "session.jsonl")
const SCRATCH = mkdtempSync(join(tmpdir(), "threads-claude-"))
after(() => rmSync(SCRATCH, { recursive: true, force: true }))

const AGENT = { id: "%1", name: "lead" }

/** Copy the fixture so each test owns its own cache key. */
function fixtureCopy(label: string): string {
  const file = join(SCRATCH, `${label}.jsonl`)
  copyFileSync(FIXTURE, file)
  return file
}

function eventsOf(file: string, scope: "branch" | "all" = "branch"): ViewerEvent[] {
  const parsed = parseClaudeFile(file)
  const out: ViewerEvent[] = []
  parsed.events.forEach((entry, index) => {
    const id = typeof entry.id === "string" ? entry.id : null
    const onBranch = id === null || parsed.branchIds.has(id)
    if (scope === "branch" && !onBranch) return
    out.push(normalizeClaudeEvent(entry, AGENT, index, onBranch))
  })
  return out
}

test("slug replaces every non-alphanumeric character, dots and underscores included", () => {
  assert.equal(
    claudeSlug("/home/dawid/dev/xtrm/.xtrm/worktrees/xtrm-xt-claude-thread-lead"),
    "-home-dawid-dev-xtrm--xtrm-worktrees-xtrm-xt-claude-thread-lead",
  )
  assert.equal(claudeSlug("/work/my_proj.v2"), "-work-my-proj-v2")
  assert.equal(claudeSlug("/a b/c:d"), "-a-b-c-d")
})

test("operator prompt, final reply and peer messages are the visible thread", () => {
  const events = eventsOf(fixtureCopy("thread"))
  const kinds = events.map((event) => event.kind)
  assert.ok(kinds.includes("user"))
  const user = events.find((event) => event.kind === "user")
  assert.equal(user?.text, "start the work")
  const final = events.find((event) => event.kind === "assistant" && event.text === "All done.")
  assert.ok(final, "final assistant text present")
  assert.equal(final?.stopReason, "stop")
})

test("thinking joins the first tool call of its message; each parallel call is its own event", () => {
  const events = eventsOf(fixtureCopy("merge"))
  const first = events.find((event) => event.parts?.some((part) => part.toolCallId === "toolu_1"))
  assert.deepEqual(
    first?.parts?.map((part) => part.type),
    ["thinking", "tool-call"],
  )
  assert.equal(first?.stopReason, "toolUse")
  const second = events.find((event) => event.parts?.some((part) => part.toolCallId === "toolu_2"))
  assert.notEqual(second?.id, first?.id)
  assert.deepEqual(second?.parts?.map((part) => part.type), ["tool-call"])
})

test("tool results pair with their calls by tool_use_id and carry the tool name and error flag", () => {
  const events = eventsOf(fixtureCopy("pair"))
  const results = events.filter((event) => event.kind === "tool-result")
  const bash = results.find((event) => event.toolCallId === "toolu_1")
  const read = results.find((event) => event.toolCallId === "toolu_2")
  assert.equal(bash?.toolName, "Bash")
  assert.equal(bash?.isError, false)
  assert.match(bash?.output ?? "", /file-a/)
  assert.equal(read?.toolName, "Read")
  assert.equal(read?.isError, true)
  assert.match(read?.output ?? "", /ENOENT/)
})

test("the Channel groups the work into one turn that settles on the final text, tools and thinking collapsed", () => {
  const turns = channelTurns(eventsOf(fixtureCopy("turns"))).filter((turn) => !turn.sentOnly && turn.inbound.length === 0)
  const turn = turns.find((candidate) => candidate.final?.text === "All done.")
  assert.ok(turn, "a turn settles on the final reply")
  assert.equal(turn?.pending, false)
  assert.equal(turn?.users[0]?.text, "start the work")
  const tools = turn?.activity.filter((item) => item.kind === "tool") ?? []
  assert.equal(tools.length, 2)
  assert.ok(tools.every((item) => item.call && item.result), "each call is paired with its result")
  assert.equal(tools.find((item) => item.toolCallId === "toolu_2")?.isError, true)
  assert.equal(turn?.activity.filter((item) => item.kind === "thinking").length, 1)
})

test("sidechain records are off the branch: out of the Channel, present in All events", () => {
  const file = fixtureCopy("sidechain")
  const branch = eventsOf(file, "branch")
  const all = eventsOf(file, "all")
  assert.ok(!branch.some((event) => event.summary.includes("subagent chatter")))
  const side = all.find((event) => event.summary.includes("subagent chatter"))
  assert.ok(side, "present in All events")
  assert.equal(side?.onBranch, false)
  assert.ok(all.length > branch.length)
})

test("hook-injected user records are meta, never a prompt", () => {
  const events = eventsOf(fixtureCopy("meta"))
  const injected = events.find((event) => event.summary.includes("hook injected context"))
  assert.equal(injected?.kind, "meta")
  assert.ok(!events.some((event) => event.kind === "user" && /system-reminder/.test(event.text ?? "")))
})

test("the cross-session envelope maps through the intercom parser, in both directions", () => {
  const events = eventsOf(fixtureCopy("intercom"))
  const received = events.find((event) => event.kind === "intercom" && event.intercom?.direction === "received")
  assert.equal(received?.intercom?.from, "sibling")
  assert.equal(received?.intercom?.body, "please review the diff")
  assert.equal(received?.intercom?.messageId, "m-1")
  assert.equal(received?.intercom?.expectsReply, true)
  const sent = events.find((event) => event.kind === "intercom" && event.intercom?.direction === "sent")
  assert.equal(sent?.intercom?.body, "looks fine")
  // The SendMessage delivery result is a meta row, not a tool step.
  const delivery = events.find((event) => event.toolCallId === "toolu_3")
  assert.equal(delivery?.kind, "meta")
})

test("slash commands render as the command line, not tag soup", () => {
  const events = eventsOf(fixtureCopy("slash"))
  const command = events.filter((event) => event.kind === "user").at(-1)
  assert.equal(command?.text, "/review PR 12")
})

test("bookkeeping rows are one line; wire telemetry is dropped; undated rows borrow a time", () => {
  const all = eventsOf(fixtureCopy("bookkeeping"), "all")
  assert.ok(all.some((event) => event.summary === "attachment · hook_success"))
  assert.ok(all.some((event) => event.summary.startsWith("system · turn_duration")))
  assert.ok(all.some((event) => event.summary === "file-history-snapshot"))
  assert.ok(!all.some((event) => event.summary.includes("api-request")))
  assert.ok(!all.some((event) => event.summary === "mode"))
  assert.ok(all.every((event, index) => index === 0 || event.at > 0 || all[index - 1].at === 0))
  const snapshot = all.find((event) => event.summary === "file-history-snapshot")
  assert.equal(snapshot?.kind, "meta")
})

test("session name comes from custom-title, then agent-name; the fallback is cwd basename plus a short id", () => {
  const parsed = parseClaudeFile(fixtureCopy("name"))
  assert.equal(parsed.sessionName, "lead-claude")
  assert.equal(parsed.model, "claude-opus-5-5")

  const agentOnly = join(SCRATCH, "agent-name.jsonl")
  writeFileSync(agentOnly, `${JSON.stringify({ type: "agent-name", agentName: "worker-7", sessionId: "x" })}\n`)
  assert.equal(parseClaudeFile(agentOnly).sessionName, "worker-7")

  const untitled = join(SCRATCH, "untitled.jsonl")
  writeFileSync(untitled, `${JSON.stringify({ type: "user", uuid: "u", message: { role: "user", content: "hi" } })}\n`)
  assert.equal(parseClaudeFile(untitled).sessionName, null)

  assert.equal(claudeAgentName(null, "/work/my_proj.v2", "abcdef12-3456", "w"), "my_proj.v2 · abcdef12")
  assert.equal(claudeAgentName("lead-claude", "/work/x", "abcdef12-3456", "w"), "lead-claude")
  assert.equal(claudeAgentName(null, "/", null, "window"), "window")
})

test("parsing is incremental: appended records add events, earlier sequence numbers hold", () => {
  const file = fixtureCopy("incremental")
  const before = eventsOf(file, "all")
  const firstIds = before.map((event) => event.id)
  appendFileSync(
    file,
    `${JSON.stringify({
      type: "assistant",
      uuid: "a9",
      timestamp: "2026-11-25T10:01:00.000Z",
      message: { id: "msg_Z", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "one more" }] },
    })}\n`,
  )
  const after = eventsOf(file, "all")
  assert.equal(after.length, before.length + 1)
  assert.deepEqual(after.slice(0, before.length).map((event) => event.id), firstIds)
  assert.equal(after.at(-1)?.text, "one more")
})

test("a half-written tool turn stays pending instead of looking settled", () => {
  const file = join(SCRATCH, "pending.jsonl")
  const record = (extra: Record<string, unknown>) => `${JSON.stringify(extra)}\n`
  writeFileSync(
    file,
    record({ type: "user", uuid: "u1", timestamp: "2026-11-25T10:00:00.000Z", message: { role: "user", content: "go" } }) +
      record({
        type: "assistant",
        uuid: "a1",
        timestamp: "2026-11-25T10:00:01.000Z",
        message: { id: "m1", role: "assistant", stop_reason: "tool_use", content: [{ type: "thinking", thinking: "hmm" }] },
      }),
  )
  const early = eventsOf(file)
  assert.equal(early.length, 1, "the tail with no tool_use block yet is held back")
  assert.equal(channelTurns(early).at(-1)?.pending, true)
  assert.equal(claudeStatusOf(parseClaudeFile(file), Date.parse("2026-11-25T10:00:02.000Z")).status, "working")
  appendFileSync(
    file,
    record({
      type: "assistant",
      uuid: "a2",
      timestamp: "2026-11-25T10:00:02.000Z",
      message: { id: "m1", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "pwd" } }] },
    }),
  )
  const late = eventsOf(file)
  assert.equal(late.length, 2)
  assert.deepEqual(late[1].parts?.map((part) => part.type), ["thinking", "tool-call"])
})

test("status: an interrupted turn is idle, a finished reply waits for input", () => {
  // The fixture ends on an operator prompt: the agent is mid-turn.
  const status = parseClaudeFile(fixtureCopy("status"))
  // Status counts silence from the newest turn record, so the clock is that record's time.
  assert.equal(claudeStatusOf(status, lastWriteAt(status) + 1_000).status, "working")
  const interrupted = join(SCRATCH, "interrupted.jsonl")
  const now = new Date().toISOString()
  writeFileSync(
    interrupted,
    `${JSON.stringify({ type: "user", uuid: "u1", timestamp: now, message: { role: "user", content: "go" } })}\n` +
      `${JSON.stringify({ type: "user", uuid: "u2", timestamp: now, message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } })}\n`,
  )
  assert.deepEqual(claudeStatusOf(parseClaudeFile(interrupted)), { status: "idle", note: "turn interrupted" })

  const waiting = join(SCRATCH, "waiting.jsonl")
  writeFileSync(
    waiting,
    `${JSON.stringify({ type: "assistant", uuid: "a1", timestamp: now, message: { id: "m", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "done" }] } })}\n`,
  )
  assert.equal(claudeStatusOf(parseClaudeFile(waiting)).status, "waiting")
})

test("bulk strings keep the session.ts caps", () => {
  const file = join(SCRATCH, "caps.jsonl")
  writeFileSync(
    file,
    `${JSON.stringify({ type: "user", uuid: "u1", message: { role: "user", content: "x".repeat(50_000) } })}\n` +
      `${JSON.stringify({ type: "assistant", uuid: "a1", message: { id: "m", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "t", name: "Bash", input: { command: "y".repeat(10_000) } }] } })}\n` +
      `${JSON.stringify({ type: "user", uuid: "r1", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "z".repeat(50_000) }] } })}\n`,
  )
  const events = eventsOf(file)
  assert.ok((events[0].text ?? "").length < 20_100 && events[0].truncated)
  assert.ok((events[1].parts?.[0].input ?? "").length < 2_100)
  assert.ok((events[2].output ?? "").length < 6_100 && events[2].truncated)
  assert.ok((events[0].raw ?? "").length < 6_100)
})

test("a compact boundary is a compaction event with its metadata, not a meta row", () => {
  const file = join(SCRATCH, "compact-boundary.jsonl")
  writeFileSync(
    file,
    `${JSON.stringify({
      type: "system",
      subtype: "compact_boundary",
      uuid: "cb1",
      timestamp: "2026-12-12T13:00:00.000Z",
      content: "Conversation compacted",
      level: "info",
      logicalParentUuid: "lp",
      compactMetadata: { trigger: "auto", preTokens: 252021, postTokens: 24663, cumulativeDroppedTokens: 227358 },
    })}\n`,
  )
  const event = eventsOf(file).find((candidate) => candidate.kind === "compaction")
  assert.ok(event, "compaction event present")
  assert.equal(event?.effect, "compact")
  assert.match(event?.summary ?? "", /context compacted/)
  assert.match(event?.text ?? "", /252021/)
  assert.match(event?.text ?? "", /trigger: auto/)
})

test("assistant string content becomes a text part; an empty string is ignored", () => {
  const file = join(SCRATCH, "assistant-string.jsonl")
  const record = (id: string, content: string) =>
    `${JSON.stringify({ type: "assistant", uuid: `u-${id}`, timestamp: "2026-12-12T13:00:00.000Z", message: { id, role: "assistant", stop_reason: "end_turn", content } })}\n`
  writeFileSync(file, record("m1", "plain words") + record("m2", "   "))
  const events = eventsOf(file)
  assert.equal(events.length, 1)
  assert.equal(events[0].kind, "assistant")
  assert.equal(events[0].text, "plain words")
})

test("a wake notification is a visible notice that opens a turn; an interrupt stays an abort", () => {
  const file = join(SCRATCH, "wake.jsonl")
  const line = (uuid: string, content: string, at: string) =>
    `${JSON.stringify({ type: "user", uuid, timestamp: at, message: { role: "user", content } })}\n`
  writeFileSync(
    file,
    line("w1", "<task-notification>build finished</task-notification>", "2026-12-12T13:00:00.000Z") +
      // No origin and no isMeta: the bare monitor-event wrapper alone must classify as a wake (XTRM-1359 F1).
      line("w2", "<monitor-event>server restarted</monitor-event>", "2026-12-12T13:00:00.500Z") +
      line("i1", "[Request interrupted by user]", "2026-12-12T13:00:01.000Z"),
  )
  const events = eventsOf(file)
  const wake = events.find((event) => event.kind === "notice")
  assert.ok(wake, "the wake is a notice")
  assert.equal(wake?.effect, "open")
  assert.match(wake?.text ?? "", /build finished/)
  const monitor = events.find((event) => (event.text ?? "").includes("server restarted"))
  assert.ok(monitor, "the monitor-event wake is present")
  assert.equal(monitor?.kind, "notice", "a bare monitor-event renders as a notice, not a user row")
  assert.equal(monitor?.effect, "open")
  const interrupt = events.find((event) => event.effect === "abort")
  assert.ok(interrupt, "the interrupt keeps abort")
  const notice = channelTurns(events)
    .flatMap((turn) => turn.activity)
    .find((item) => item.kind === "notice")
  assert.ok(notice, "the Channel gets a notice activity item")
})

test("a Claude assistant reply carries no Pi model-only detailText", () => {
  const file = join(SCRATCH, "assistant-model.jsonl")
  writeFileSync(
    file,
    `${JSON.stringify({
      type: "assistant",
      uuid: "u-model",
      timestamp: "2026-12-12T13:00:00.000Z",
      message: { id: "m1", role: "assistant", model: "claude-opus-5-5", stop_reason: "end_turn", content: [{ type: "text", text: "done" }] },
    })}\n`,
  )
  const event = eventsOf(file)[0]
  assert.equal(event?.kind, "assistant")
  assert.equal(event?.detailText, undefined, "the Pi assistantDetail model line must not leak onto Claude replies")
  assert.equal(parseClaudeFile(file).model, "claude-opus-5-5", "the parsed model still comes from ingestAssistant")
})

test("a tool_result made of tool_reference blocks renders readable text", () => {
  const file = join(SCRATCH, "tool-reference.jsonl")
  writeFileSync(
    file,
    `${JSON.stringify({
      type: "user",
      uuid: "r1",
      timestamp: "2026-12-12T13:00:00.000Z",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "tool_reference", tool_name: "WebSearch" }] }],
      },
    })}\n`,
  )
  const result = eventsOf(file).find((event) => event.kind === "tool-result")
  assert.match(result?.output ?? "", /WebSearch/)
})

test("toolUseResult is attached as capped detailText on the result event", () => {
  const file = join(SCRATCH, "tool-use-result.jsonl")
  const record = (payload: unknown) =>
    `${JSON.stringify({
      type: "user",
      uuid: "r1",
      timestamp: "2026-12-12T13:00:00.000Z",
      toolUseResult: payload,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
    })}\n`
  writeFileSync(file, record({ file: { filePath: "/x/y.ts", content: "hello" } }))
  const event = eventsOf(file).find((candidate) => candidate.kind === "tool-result")
  assert.match(event?.detailText ?? "", /\/x\/y\.ts/)
  assert.match(event?.detailText ?? "", /hello/)

  const big = join(SCRATCH, "tool-use-result-big.jsonl")
  writeFileSync(big, record({ blob: "z".repeat(20_000) }))
  const capped = eventsOf(big).find((candidate) => candidate.kind === "tool-result")
  assert.ok((capped?.detailText ?? "").length < 6_100 && capped?.detailText?.includes("truncated"))
})

test("meaningful attachment types carry their body; other types stay one line", () => {
  const file = join(SCRATCH, "attachment-bodies.jsonl")
  let n = 0
  const record = (attachment: Record<string, unknown>) =>
    `${JSON.stringify({ type: "attachment", uuid: `a-${(n += 1)}`, timestamp: "2026-12-12T13:00:00.000Z", attachment })}\n`
  writeFileSync(
    file,
    record({ type: "hook_additional_context", content: ["first context line"] }) +
      record({ type: "compact_file_reference", displayPath: "docs/plan.md", filename: "/abs/docs/plan.md" }) +
      record({ type: "edited_text_file", filename: "/abs/edited.ts", snippet: "const x = 1" }) +
      record({ type: "file", filename: "/abs/scratch.py", content: { type: "text", file: { filePath: "/abs/scratch.py", content: "print(1)" } } }) +
      record({ type: "invoked_skills", skills: [{ name: "brainstorming", path: "/skills/brainstorming/SKILL.md", content: "skill body line" }] }) +
      record({ type: "task_status", taskId: "bg_1", taskType: "local_bash", status: "completed", description: "run the tests", deltaSummary: "2 files changed", outputFilePath: "/tmp/out.txt", shell: { command: "npm test" } }) +
      record({ type: "goal_status", met: true, condition: "all tests pass" }) +
      record({ type: "hook_success", hookName: "SessionStart" }),
  )
  const events = eventsOf(file)
  const withText = (needle: string) => events.find((event) => (event.text ?? "").includes(needle))
  assert.ok(withText("first context line"))
  assert.ok(withText("docs/plan.md"))
  assert.match(withText("const x = 1")?.text ?? "", /edited\.ts/)
  assert.match(withText("print(1)")?.text ?? "", /scratch\.py/)
  assert.match(withText("brainstorming")?.text ?? "", /brainstorming \(\/skills\/brainstorming\/SKILL\.md\)/)
  assert.match(withText("skill body line")?.text ?? "", /skill body line/)
  assert.match(withText("bg_1")?.text ?? "", /task: bg_1 · local_bash · completed/)
  assert.match(withText("bg_1")?.text ?? "", /description: run the tests/)
  assert.match(withText("bg_1")?.text ?? "", /delta: 2 files changed/)
  assert.match(withText("bg_1")?.text ?? "", /output: \/tmp\/out\.txt/)
  assert.match(withText("bg_1")?.text ?? "", /command: npm test/)
  assert.match(withText("all tests pass")?.text ?? "", /goal: met/)
  assert.match(withText("all tests pass")?.text ?? "", /condition: all tests pass/)
  const quiet = events.find((event) => event.summary === "attachment · hook_success")
  assert.equal(quiet?.text, undefined)
  // cap() returns the 6,000-char slice plus its marker, so a capped text may exceed
  // 6,000 by the marker alone and must carry exactly that marker (XTRM-1359 F2).
  for (const event of events) {
    const text = event.text ?? ""
    assert.ok(text.length <= 6_100, `attachment text within cap plus marker, got ${text.length}`)
    assert.ok(!/truncated \d+ chars\].*truncated/.test(text), "no double truncation marker")
  }
})

test("an over-cap attachment body keeps the cap marker inside the bound", () => {
  const file = join(SCRATCH, "attachment-big.jsonl")
  writeFileSync(
    file,
    `${JSON.stringify({ type: "attachment", uuid: "a-big", timestamp: "2026-12-12T13:00:00.000Z", attachment: { type: "hook_additional_context", content: ["z".repeat(20_000)] } })}\n`,
  )
  const event = eventsOf(file)[0]
  assert.ok((event?.text ?? "").length > 6_000 && (event?.text ?? "").length < 6_100, "cap slice plus marker")
  assert.match(event?.text ?? "", /\n… \[truncated 14000 chars\]$/)
  assert.equal(event?.truncated, true)
})

test("system subtypes show their structured fields in the meta text", () => {
  const file = join(SCRATCH, "system-fields.jsonl")
  let n = 0
  const record = (fields: Record<string, unknown>) =>
    `${JSON.stringify({ type: "system", uuid: `s-${(n += 1)}`, timestamp: "2026-12-12T13:00:00.000Z", ...fields })}\n`
  writeFileSync(
    file,
    record({ subtype: "turn_duration", durationMs: 1500, messageCount: 7 }) +
      record({ subtype: "stop_hook_summary", hookCount: 2, hookErrors: ["boom"], hookAdditionalContext: ["ctx line"], preventedContinuation: true }) +
      record({ subtype: "scheduled_task_fire", taskId: "t1", cron: "*/5 * * * *", prompt: "check the board" }) +
      record({ subtype: "away_summary", content: "you asked for a sync", slug: "sync-plan" }) +
      record({ subtype: "informational", content: "heads up", tag: "t1", level: "warn" }) +
      record({ subtype: "local_command", content: "/model opus", commandRun: "run-1", isDisplayOnly: true }),
  )
  const events = eventsOf(file)
  const textOf = (needle: string) => events.find((event) => (event.text ?? "").includes(needle))?.text ?? ""
  assert.match(textOf("1500 ms"), /messages: 7/)
  assert.match(textOf("boom"), /prevented continuation: yes/)
  assert.match(textOf("check the board"), /cron: \*\/5/)
  assert.match(textOf("you asked for a sync"), /slug: sync-plan/)
  assert.match(textOf("heads up"), /info: heads up/)
  assert.match(textOf("heads up"), /tag: t1/)
  assert.match(textOf("heads up"), /level: warn/)
  assert.match(textOf("/model opus"), /command: \/model opus/)
  assert.match(textOf("/model opus"), /run: run-1/)
  assert.match(textOf("/model opus"), /display only: yes/)
})

test("pr-link and ai-title become meaningful meta rows; an unknown type keeps the bare default", () => {
  const file = join(SCRATCH, "meta-rows.jsonl")
  writeFileSync(
    file,
    `${JSON.stringify({ type: "pr-link", prNumber: 1044, prUrl: "https://github.com/xtrm-dev/core/pull/1044", prRepository: "xtrm-dev/core", timestamp: "2026-12-12T13:00:00.000Z" })}\n` +
      `${JSON.stringify({ type: "ai-title", aiTitle: "Outeredge MCP test", timestamp: "2026-12-12T13:00:01.000Z" })}\n` +
      `${JSON.stringify({ type: "mystery-record", timestamp: "2026-12-12T13:00:02.000Z" })}\n`,
  )
  const events = eventsOf(file)
  const pr = events.find((event) => event.summary.includes("pull/1044"))
  assert.match(pr?.summary ?? "", /#1044/)
  assert.match(pr?.summary ?? "", /xtrm-dev\/core/)
  assert.equal(pr?.effect, "none")
  const title = events.find((event) => event.summary.includes("Outeredge MCP test"))
  assert.ok(title)
  assert.equal(title?.effect, "none")
  assert.ok(events.find((event) => event.summary === "mystery-record"))
})

// ---------------------------------------------------------------------------
// Pane to transcript matching
// ---------------------------------------------------------------------------

function makeConfig(label: string): string {
  const dir = join(SCRATCH, label)
  mkdirSync(join(dir, "sessions"), { recursive: true })
  mkdirSync(join(dir, "projects"), { recursive: true })
  return dir
}

function transcript(config: string, cwd: string, sessionId: string, mtimeSec: number): string {
  const dir = join(config, "projects", claudeSlug(cwd))
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${sessionId}.jsonl`)
  writeFileSync(file, `${JSON.stringify({ type: "user", uuid: sessionId, message: { role: "user", content: "x" } })}\n`)
  utimesSync(file, mtimeSec, mtimeSec)
  return file
}

function registry(config: string, pid: number, sessionId: string, cwd: string, procStart: string): void {
  writeFileSync(join(config, "sessions", `${pid}.json`), JSON.stringify({ pid, sessionId, cwd, procStart, name: "n" }))
}

const CWD = "/work/my_proj.v2/.wt"
const ID_A = "aaaaaaaa-0000-4000-8000-000000000001"
const ID_B = "bbbbbbbb-0000-4000-8000-000000000002"

test("matching rule 1: the registry entry of the pid names the transcript, even when a newer one shares the cwd", () => {
  const config = makeConfig("registry")
  const mine = transcript(config, CWD, ID_A, 1_000)
  transcript(config, CWD, ID_B, 2_000)
  registry(config, 4242, ID_A, CWD, "777")
  const found = resolveClaudeTranscript({
    pid: 4242,
    cwds: [CWD],
    configDir: config,
    start: { ticks: "777", ms: 500_000 },
    claimed: new Set(),
  })
  assert.equal(found.rule, "registry")
  assert.equal(found.file, mine)
  assert.equal(found.sessionId, ID_A)
})

test("a registry entry whose procStart differs (recycled pid) is not trusted", () => {
  const config = makeConfig("recycled")
  transcript(config, CWD, ID_A, 5_000)
  registry(config, 4243, ID_A, CWD, "111")
  const found = resolveClaudeTranscript({
    pid: 4243,
    cwds: [CWD],
    configDir: config,
    start: { ticks: "999", ms: 1_000_000 },
    claimed: new Set(),
  })
  assert.notEqual(found.rule, "registry")
})

test("matching rule 2: without a registry entry, the newest transcript written since the process started wins", () => {
  const config = makeConfig("fallback")
  transcript(config, CWD, ID_A, 1_000)
  const fresh = transcript(config, CWD, ID_B, 9_000)
  const found = resolveClaudeTranscript({
    pid: 4244,
    cwds: [CWD],
    configDir: config,
    start: { ticks: null, ms: 5_000_000 },
    claimed: new Set(),
  })
  assert.equal(found.rule, "newest-since-start")
  assert.equal(found.file, fresh)
})

test("two panes sharing a cwd get different transcripts: claimed and foreign-registered files are excluded", () => {
  const config = makeConfig("shared-cwd")
  // Pane 1 has a registry entry; pane 2 does not, so it must not adopt pane 1's newer file.
  const first = transcript(config, CWD, ID_A, 9_000)
  const second = transcript(config, CWD, ID_B, 8_000)
  registry(config, process.pid, ID_A, CWD, "1")
  const claimed = new Set<string>()
  const noRegistry = resolveClaudeTranscript({
    pid: 4245,
    cwds: [CWD],
    configDir: config,
    start: { ticks: null, ms: 1_000 },
    claimed,
  })
  assert.equal(noRegistry.file, second, "the foreign registered session is skipped")

  const config2 = makeConfig("shared-cwd-2")
  transcript(config2, CWD, ID_A, 9_000)
  const older = transcript(config2, CWD, ID_B, 8_000)
  const claimed2 = new Set<string>([join(config2, "projects", claudeSlug(CWD), `${ID_A}.jsonl`)])
  const next = resolveClaudeTranscript({ pid: 4246, cwds: [CWD], configDir: config2, start: { ticks: null, ms: 1_000 }, claimed: claimed2 })
  assert.equal(next.file, older, "a transcript claimed by another pane is skipped")
  assert.notEqual(first, second)
})

test("a transcript older than the process is never adopted", () => {
  const config = makeConfig("stale")
  transcript(config, CWD, ID_A, 1_000)
  const found = resolveClaudeTranscript({
    pid: 4247,
    cwds: [CWD],
    configDir: config,
    start: { ticks: null, ms: 9_000_000 },
    claimed: new Set(),
  })
  assert.equal(found.file, null)
  assert.equal(found.rule, null)
})

test("slugs over 200 characters resolve through the truncated-prefix directory", () => {
  const config = makeConfig("long")
  const longCwd = `/${"segment_".repeat(40)}end`
  const slug = claudeSlug(longCwd)
  assert.ok(slug.length > 200)
  const dir = join(config, "projects", `${slug.slice(0, 200)}-hash123`)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${ID_A}.jsonl`)
  writeFileSync(file, "{}\n")
  registry(config, 4248, ID_A, longCwd, "5")
  const found = resolveClaudeTranscript({ pid: 4248, cwds: [longCwd], configDir: config, start: { ticks: "5", ms: 1 }, claimed: new Set() })
  assert.equal(found.file, file)
})

test("a valid registry entry whose transcript does not exist yet yields no file, never a neighbouring transcript", () => {
  const config = makeConfig("registry-no-file")
  transcript(config, CWD, ID_B, 9_000)
  registry(config, 4249, ID_A, CWD, "42")
  const found = resolveClaudeTranscript({
    pid: 4249,
    cwds: [CWD],
    configDir: config,
    start: { ticks: "42", ms: 1_000 },
    claimed: new Set(),
  })
  assert.equal(found.file, null)
  assert.equal(found.rule, null)
  assert.equal(found.sessionId, ID_A)
})

test("two same-cwd panes without a registry keep their pairing across polls whose mtimes flip", () => {
  const config = makeConfig("stable")
  const fileA = transcript(config, CWD, ID_A, 9_000)
  const fileB = transcript(config, CWD, ID_B, 8_000)
  const panes = (order: "forward" | "reverse") => {
    const list = [
      { pid: 91_001, paneId: "%7", cwds: [CWD], configDir: config, start: { ticks: "100", ms: 1_000 } },
      { pid: 91_002, paneId: "%3", cwds: [CWD], configDir: config, start: { ticks: "200", ms: 1_000 } },
    ]
    return order === "forward" ? list : list.reverse()
  }

  const first = resolveClaudeTranscripts(panes("forward"))
  assert.equal(first.get(91_001)?.file, fileA, "the older process meets the newest transcript first")
  assert.equal(first.get(91_002)?.file, fileB)

  // Poll 2: the other session writes last, and tmux lists the panes the other way round.
  utimesSync(fileA, 7_000, 7_000)
  utimesSync(fileB, 9_500, 9_500)
  const second = resolveClaudeTranscripts(panes("reverse"))
  assert.equal(second.get(91_001)?.file, fileA)
  assert.equal(second.get(91_002)?.file, fileB)
  assert.notEqual(second.get(91_001)?.file, second.get(91_002)?.file)
})

test("a pairing is dropped when its transcript disappears or the pid restarts", () => {
  const config = makeConfig("unstable")
  const fileA = transcript(config, CWD, ID_A, 9_000)
  const fileB = transcript(config, CWD, ID_B, 8_000)
  const query = (ticks: string) => [
    { pid: 91_011, paneId: "%1", cwds: [CWD], configDir: config, start: { ticks, ms: 1_000 } },
    { pid: 91_012, paneId: "%2", cwds: [CWD], configDir: config, start: { ticks: "999", ms: 1_000 } },
  ]
  assert.equal(resolveClaudeTranscripts(query("5")).get(91_011)?.file, fileA)
  rmSync(fileA)
  const after = resolveClaudeTranscripts(query("5"))
  assert.equal(after.get(91_011)?.file, fileB, "the removed transcript is replaced")
  // Same pid number, new process (different start ticks): the remembered file is not reused.
  const fileC = transcript(config, CWD, "cccccccc-0000-4000-8000-000000000003", 9_900)
  const restarted = resolveClaudeTranscripts(query("6"))
  assert.equal(restarted.get(91_011)?.file, fileC)
})

test("a lone claude pane follows its newest transcript (no stale pairing)", () => {
  const config = makeConfig("lone")
  transcript(config, CWD, ID_A, 5_000)
  const lone = () => [{ pid: 91_021, paneId: "%9", cwds: [CWD], configDir: config, start: { ticks: "1", ms: 1_000 } }]
  assert.match(resolveClaudeTranscripts(lone()).get(91_021)?.file ?? "", new RegExp(ID_A))
  const fresh = transcript(config, CWD, ID_B, 9_000)
  assert.equal(resolveClaudeTranscripts(lone()).get(91_021)?.file, fresh)
})

test("status ignores sidechain records: a trailing subagent tool turn does not make the agent 'working'", () => {
  const file = join(SCRATCH, "sidechain-status.jsonl")
  const now = new Date().toISOString()
  writeFileSync(
    file,
    `${JSON.stringify({ type: "assistant", uuid: "a1", timestamp: now, message: { id: "m1", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "done" }] } })}\n` +
      `${JSON.stringify({ type: "assistant", uuid: "s1", isSidechain: true, timestamp: now, message: { id: "m2", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "t", name: "Bash", input: { command: "ls" } }] } })}\n`,
  )
  assert.equal(claudeStatusOf(parseClaudeFile(file)).status, "waiting")
})

test("an interrupt stays idle behind trailing system, attachment and queue records", () => {
  const file = join(SCRATCH, "interrupt-trailing.jsonl")
  const now = new Date().toISOString()
  const line = (record: Record<string, unknown>) => `${JSON.stringify({ timestamp: now, ...record })}\n`
  writeFileSync(
    file,
    line({ type: "user", uuid: "u1", message: { role: "user", content: "go" } }) +
      line({ type: "assistant", uuid: "a1", message: { id: "m1", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "t", name: "Bash", input: { command: "sleep 99" } }] } }) +
      line({ type: "user", uuid: "u2", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user for tool use]" }] } }) +
      line({ type: "system", uuid: "sy", subtype: "turn_duration", durationMs: 5 }) +
      line({ type: "attachment", uuid: "at", attachment: { type: "hook_success" } }) +
      line({ type: "queue-operation", operation: "enqueue" }),
  )
  assert.deepEqual(claudeStatusOf(parseClaudeFile(file)), { status: "idle", note: "turn interrupted" })

  // A prompt sent after the interrupt ends the idle state.
  appendFileSync(file, line({ type: "user", uuid: "u3", message: { role: "user", content: "again" } }))
  assert.equal(claudeStatusOf(parseClaudeFile(file)).status, "working")
})

test("Claude SendMessage results mark a failed card and confirm a delivered one", () => {
  const file = join(SCRATCH, "send-results.jsonl")
  const base = {
    isSidechain: false,
    sessionId: "11111111-2222-4333-8444-555555555555",
    cwd: "/work/my_proj.v2",
  }
  const records = [
    {
      ...base,
      type: "assistant",
      uuid: "c1",
      parentUuid: null,
      timestamp: "2026-11-25T10:01:00.000Z",
      message: {
        id: "msg_1",
        role: "assistant",
        model: "claude-opus-5-5",
        stop_reason: "tool_use",
        content: [
          { type: "tool_use", id: "toolu_fail", name: "SendMessage", input: { to: "gone", message: "first body" } },
        ],
      },
    },
    {
      ...base,
      type: "user",
      uuid: "c2",
      parentUuid: "c1",
      timestamp: "2026-11-25T10:01:01.000Z",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_fail",
            is_error: true,
            content: 'Message to "gone" was not delivered: Session not found',
          },
        ],
      },
    },
    {
      ...base,
      type: "assistant",
      uuid: "c3",
      parentUuid: "c2",
      timestamp: "2026-11-25T10:01:02.000Z",
      message: {
        id: "msg_2",
        role: "assistant",
        model: "claude-opus-5-5",
        stop_reason: "tool_use",
        content: [
          { type: "tool_use", id: "toolu_ok", name: "SendMessage", input: { to: "sibling", message: "second body" } },
        ],
      },
    },
    {
      ...base,
      type: "user",
      uuid: "c4",
      parentUuid: "c3",
      timestamp: "2026-11-25T10:01:03.000Z",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_ok", content: "Delivered to Pi session sibling" },
        ],
      },
    },
  ]
  writeFileSync(file, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`)

  const parsed = parseClaudeFile(file)
  const events = parsed.events.map((entry, index) =>
    normalizeClaudeEvent(entry, AGENT, index, parsed.branchIds.has(String(entry.id))),
  )
  const cards = applyIntercomResults(events).filter(
    (event) => event.kind === "intercom" && event.intercom?.direction === "sent",
  )
  assert.equal(cards.length, 2)

  const failed = cards.find((event) => event.intercom?.toolCallId === "toolu_fail")
  assert.equal(failed?.intercom?.failed, true)
  assert.equal(failed?.intercom?.delivery, "failed")
  assert.match(failed?.intercom?.error ?? "", /not delivered/)

  const delivered = cards.find((event) => event.intercom?.toolCallId === "toolu_ok")
  assert.equal(delivered?.intercom?.failed, false)
  assert.equal(delivered?.intercom?.delivery, "delivered")
})

test("teammate and subagent envelopes are peer cards in the Channel, never operator bubbles", () => {
  const file = join(SCRATCH, "teammate.jsonl")
  const line = (uuid: string, content: string, extra: Record<string, unknown> = {}) =>
    `${JSON.stringify({ type: "user", uuid, timestamp: "2026-12-15T23:00:00.000Z", message: { role: "user", content }, ...extra })}\n`
  const note =
    "\n\nThis came from another Claude session — not typed by your user, but very likely working on their behalf."
  writeFileSync(
    file,
    line(
      "t1",
      'Another Claude session sent a message:\n<teammate-message teammate_id="qm-batch-a" color="blue" summary="Clock ruling">\nThe ruling.\n</teammate-message>' +
        note,
    ) +
      line(
        "t2",
        'Another Claude session sent a message:\n<teammate-message teammate_id="qm-batch-a" color="blue">\n' +
          '{"type":"idle_notification","from":"qm-batch-a","idleReason":"available","result":"Ruling sent."}' +
          "\n</teammate-message>" +
          note,
      ) +
      line(
        "t3",
        'Another Claude session sent a message: <agent-message from="a440b158e852b0b21">\n' +
          "[Subagent hand-back] The report follows:\n  ## Report\n  body\n</agent-message>\n\n" +
          'That "other Claude session" is an agent working inside this same session.',
        { isMeta: true },
      ) +
      line(
        "t4",
        '<teammate-message teammate_id="team-lead" summary="Task">\nDo the thing.\n</teammate-message>',
      ) +
      line("t5", "operator says hi"),
  )
  const events = eventsOf(file)
  const cards = dedupeIntercoms(events).filter((event) => event.kind === "intercom")
  assert.equal(cards.length, 4)
  assert.equal(
    events.some((event) => event.kind === "user" && /teammate-message|idle_notification|Subagent hand-back/.test(event.text ?? "")),
    false,
  )
  assert.equal(events.find((event) => event.kind === "user")?.text, "operator says hi")
  const idle = cards.find((event) => event.intercom?.body === "Ruling sent.")
  assert.equal(idle?.intercom?.from, "qm-batch-a")
  assert.equal(idle?.intercom?.direction, "received")
  const handback = cards.find((event) => event.intercom?.from === "a440b158e852b0b21")
  assert.match(handback?.intercom?.body ?? "", /^## Report/)
  assert.equal(channelTimeline(events).filter((item) => item.kind === "intercom").length, 4)
})
