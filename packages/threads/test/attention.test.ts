import { strict as assert } from "node:assert"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { after, beforeEach, test } from "node:test"
import { fileURLToPath } from "node:url"

import {
  CAPTURE_AFTER_MS,
  MAX_READS_IN_FLIGHT,
  PANE_RESCAN_MS,
  detectPermissionPrompt,
  paneCaptureSpawns,
  panePrompt,
  prunePaneReads,
  resetPaneReads,
  settlePaneReads,
  watchPanePrompts,
  withPaneAttention,
} from "../server/attention.ts"
import { claudeStatusOf, parseClaudeFile } from "../server/claude.ts"
import { QUIET_MS, statusOf, type ParsedFile } from "../server/session.ts"
import { agentKey } from "../src/shared/agent-key.ts"
import type { ViewerAgent } from "../src/shared/types.ts"

const HERE = dirname(fileURLToPath(import.meta.url))
const pane = (name: string) => readFileSync(join(HERE, "fixtures", "panes", name), "utf8")
const SCRATCH = mkdtempSync(join(tmpdir(), "threads-attention-"))
after(() => rmSync(SCRATCH, { recursive: true, force: true }))
beforeEach(() => resetPaneReads())

const NOW = Date.parse("2026-11-25T12:00:00.000Z")

function parsed(messages: Array<Record<string, unknown>>, modifiedAt = NOW): ParsedFile {
  return {
    events: messages.map((message, index) => ({ type: "message", id: `e${index}`, message })),
    seqById: new Map(),
    branchIds: new Set(),
    sessionName: null,
    model: null,
    thinkingLevel: null,
    modifiedAt,
    size: 0,
  }
}

const toolUse = (name: string, args: unknown) => ({
  role: "assistant",
  stopReason: "toolUse",
  content: [{ type: "toolCall", id: "t1", name, arguments: args }],
})

// ── attention from the transcript ──

test("an open AskUserQuestion call is attention with the question as detail", () => {
  const state = statusOf(
    parsed([{ role: "user", content: "go" }, toolUse("AskUserQuestion", { questions: [{ question: "Ship option B?" }] })]),
    NOW,
  )
  assert.deepEqual(state, { status: "attention", note: "question", detail: "Ship option B?" })
})

test("an open ExitPlanMode call is attention with the plan as detail", () => {
  const state = statusOf(parsed([toolUse("ExitPlanMode", { plan: "1. split presence\n2. mount the line" })]), NOW)
  assert.equal(state.status, "attention")
  assert.equal(state.note, "plan approval")
  assert.equal(state.detail, "1. split presence\n2. mount the line")
})

test("a question stays attention after 15 minutes; once answered the turn is working again", () => {
  const ask = toolUse("AskUserQuestion", { questions: [{ question: "Which branch?" }] })
  assert.equal(statusOf(parsed([ask], NOW - QUIET_MS - 60_000), NOW).status, "attention")
  const answered = parsed([ask, { role: "toolResult", toolCallId: "t1", content: "main" }])
  assert.equal(statusOf(answered, NOW).status, "working")
})

test("any other tool call is plain working", () => {
  assert.deepEqual(statusOf(parsed([toolUse("Bash", { command: "pwd" })]), NOW), {
    status: "working",
    note: "running tools",
  })
})

test("Claude transcript: AskUserQuestion and ExitPlanMode tool_use blocks become attention", () => {
  const now = new Date().toISOString()
  const line = (name: string, input: unknown) =>
    `${JSON.stringify({ type: "user", uuid: "u1", timestamp: now, message: { role: "user", content: "go" } })}\n` +
    `${JSON.stringify({
      type: "assistant",
      uuid: "a1",
      timestamp: now,
      message: { id: "m1", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name, input }] },
    })}\n`
  const ask = join(SCRATCH, "ask.jsonl")
  writeFileSync(ask, line("AskUserQuestion", { questions: [{ question: "Merge now?", options: [] }] }))
  assert.deepEqual(claudeStatusOf(parseClaudeFile(ask)), { status: "attention", note: "question", detail: "Merge now?" })
  const plan = join(SCRATCH, "plan.jsonl")
  writeFileSync(plan, line("ExitPlanMode", { plan: "Build option B" }))
  assert.deepEqual(claudeStatusOf(parseClaudeFile(plan)), {
    status: "attention",
    note: "plan approval",
    detail: "Build option B",
  })
})

// ── local commands open no turn ──

test("a Pi !cmd (bashExecution) after a reply keeps the agent waiting, then idle; never quiet", () => {
  const reply = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] }
  const bash = { role: "bashExecution", command: "ls", output: "a\nb", exitCode: 0 }
  assert.equal(statusOf(parsed([{ role: "user", content: "go" }, reply, bash]), NOW).status, "waiting")
  assert.deepEqual(statusOf(parsed([reply, bash], NOW - QUIET_MS - 60_000), NOW), { status: "idle", note: "quiet for 15m" })
  // A !cmd during a running turn does not end it.
  assert.equal(statusOf(parsed([toolUse("Bash", {}), bash]), NOW).status, "working")
})

test("a Claude local slash command (/model) opens no turn; a prompt-type slash command does", () => {
  const now = new Date().toISOString()
  const rec = (value: Record<string, unknown>) => `${JSON.stringify({ timestamp: now, ...value })}\n`
  const settled =
    rec({ type: "user", uuid: "u1", message: { role: "user", content: "go" } }) +
    rec({ type: "assistant", uuid: "a1", parentUuid: "u1", message: { id: "m1", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "done" }] } })
  const local = join(SCRATCH, "local.jsonl")
  writeFileSync(
    local,
    settled +
      rec({ type: "user", uuid: "c0", parentUuid: "a1", isMeta: true, message: { role: "user", content: "<local-command-caveat>Caveat: local commands</local-command-caveat>" } }) +
      rec({ type: "user", uuid: "c1", parentUuid: "c0", message: { role: "user", content: "<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args></command-args>" } }) +
      rec({ type: "user", uuid: "c2", parentUuid: "c1", message: { role: "user", content: "<local-command-stdout>Set model to opus</local-command-stdout>" } }),
  )
  assert.equal(claudeStatusOf(parseClaudeFile(local)).status, "waiting")

  const prompted = join(SCRATCH, "prompted.jsonl")
  writeFileSync(
    prompted,
    settled +
      rec({ type: "user", uuid: "c1", parentUuid: "a1", message: { role: "user", content: "<command-name>/review</command-name>\n<command-args>42</command-args>" } }),
  )
  assert.equal(claudeStatusOf(parseClaudeFile(prompted)).status, "working", "a slash command with no local output runs the model")
})

test("a compaction after a settled turn settles (waiting, then idle); after an unanswered prompt the turn stays open", () => {
  const open = { role: "user", content: "a prompt the agent has not answered yet" }
  const reply = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] }
  const compacted = (messages: Array<Record<string, unknown>>, modifiedAt: number): ParsedFile => ({
    ...parsed(messages, modifiedAt),
    events: [...messages.map((message, index) => ({ type: "message", id: `e${index}`, message })), { type: "compaction", id: "c1", summary: "…" }],
  })
  assert.equal(statusOf(compacted([open, reply], NOW), NOW).status, "waiting")
  assert.equal(statusOf(compacted([open, reply], NOW - QUIET_MS - 60_000), NOW).status, "idle")
  // An auto compaction between a prompt and the first step (e9rd line 8097): the turn goes on.
  assert.deepEqual(statusOf(compacted([open], NOW), NOW), { status: "working", note: "compacting context" })

  // Claude: the typed /compact record, the summary, then the slash command and its local output.
  // The local command makes the typed record local too.
  const now = new Date().toISOString()
  const rec = (value: Record<string, unknown>) => `${JSON.stringify({ timestamp: now, ...value })}\n`
  const file = join(SCRATCH, "compact.jsonl")
  writeFileSync(
    file,
    rec({ type: "user", uuid: "u1", message: { role: "user", content: "/compact" } }) +
      rec({ type: "system", subtype: "compact_boundary", uuid: "b1", parentUuid: null }) +
      rec({ type: "user", uuid: "s1", parentUuid: "b1", isCompactSummary: true, message: { role: "user", content: "This session is being continued…" } }) +
      rec({ type: "user", uuid: "c1", parentUuid: "s1", message: { role: "user", content: "<command-name>/compact</command-name>" } }) +
      rec({ type: "user", uuid: "c2", parentUuid: "c1", message: { role: "user", content: "<local-command-stdout>Compacted</local-command-stdout>" } }),
  )
  assert.equal(claudeStatusOf(parseClaudeFile(file)).status, "waiting")
})

test("a compaction inside an open tool loop keeps the turn working, then closes after the retry window", () => {
  const at = NOW - 5_000
  const tool = { type: "message", id: "e0", timestamp: at, message: toolUse("Bash", { command: "build" }) }
  const compact = { type: "compaction", id: "c1", timestamp: new Date(NOW).toISOString(), summary: "…" }
  const mid: ParsedFile = { ...parsed([], NOW), events: [tool, compact] }
  assert.deepEqual(statusOf(mid, NOW), { status: "working", note: "compacting context" })
  assert.deepEqual(statusOf(mid, NOW + 31_000), { status: "working", note: "compacting context" }, "no fixed retry timer flips the turn")

  // Claude auto-compact mid tool loop: the compact summary is followed by /compact and its output.
  const now = new Date(NOW).toISOString()
  const rec = (value: Record<string, unknown>) => `${JSON.stringify({ timestamp: now, ...value })}\n`
  const file = join(SCRATCH, "compact-tool.jsonl")
  writeFileSync(
    file,
    rec({ type: "user", uuid: "u1", message: { role: "user", content: "build it" } }) +
      rec({ type: "assistant", uuid: "a1", parentUuid: "u1", message: { id: "m1", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "build" } }] } }) +
      rec({ type: "user", uuid: "s1", parentUuid: "a1", isCompactSummary: true, message: { role: "user", content: "This session is being continued…" } }) +
      rec({ type: "user", uuid: "c1", parentUuid: "s1", message: { role: "user", content: "<command-name>/compact</command-name>" } }) +
      rec({ type: "user", uuid: "c2", parentUuid: "c1", message: { role: "user", content: "<local-command-stdout>Compacted</local-command-stdout>" } }),
  )
  assert.equal(claudeStatusOf(parseClaudeFile(file), NOW + 1_000).status, "working")
})

test("Claude bash mode is a local command, not a user turn", () => {
  const now = new Date(NOW).toISOString()
  const rec = (value: Record<string, unknown>) => `${JSON.stringify({ timestamp: now, ...value })}\n`
  const file = join(SCRATCH, "bash-mode.jsonl")
  writeFileSync(
    file,
    rec({ type: "user", uuid: "u1", message: { role: "user", content: "go" } }) +
      rec({ type: "assistant", uuid: "a1", parentUuid: "u1", message: { id: "m1", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "done" }] } }) +
      rec({ type: "user", uuid: "b1", parentUuid: "a1", message: { role: "user", content: "<bash-input>ls</bash-input>" } }) +
      rec({ type: "user", uuid: "b2", parentUuid: "b1", message: { role: "user", content: "<bash-stdout>a\nb</bash-stdout>" } }),
  )
  assert.deepEqual(claudeStatusOf(parseClaudeFile(file), NOW + 1_000), { status: "waiting", note: "awaiting input" })
})

// ── quiet ──

test("an open turn with no write for 15 minutes is quiet, not idle", () => {
  const old = NOW - QUIET_MS - 60_000
  assert.deepEqual(statusOf(parsed([toolUse("Bash", { command: "sleep 3600" })], old), NOW), {
    status: "quiet",
    note: "no output for 16m",
  })
  assert.equal(statusOf(parsed([{ role: "user", content: "go" }], old), NOW).status, "quiet")
  // Just under the threshold it is still working.
  assert.equal(statusOf(parsed([toolUse("Bash", {})], NOW - QUIET_MS + 1_000), NOW).status, "working")
})

test("a finished or aborted turn older than 15 minutes stays idle; an error stays an error", () => {
  const old = NOW - QUIET_MS - 60_000
  assert.deepEqual(statusOf(parsed([{ role: "assistant", stopReason: "stop", content: [] }], old), NOW), {
    status: "idle",
    note: "quiet for 15m",
  })
  assert.equal(statusOf(parsed([{ role: "assistant", stopReason: "aborted", content: [] }], old), NOW).status, "idle")
  assert.equal(statusOf(parsed([{ role: "assistant", stopReason: "error", content: [] }], old), NOW).status, "error")
})

// ── permission prompts on the pane ──

test("Claude Code permission prompt: tool and the request text, borders removed", () => {
  const prompt = detectPermissionPrompt(pane("claude-bash.txt"), "claude")
  assert.ok(prompt)
  assert.equal(prompt.tool, "Bash")
  assert.match(prompt.text, /^Bash command\n/)
  assert.match(prompt.text, /npm test --prefix packages\/pi-viewer/)
  assert.match(prompt.text, /Do you want to proceed\?/)
  assert.match(prompt.text, /3\. No, and tell Claude what to do differently/)
  assert.doesNotMatch(prompt.text, /─{3}/)
  assert.doesNotMatch(prompt.text, /Running…/, "transcript lines above the dialog are not part of it")
})

test("Claude Code boxed edit prompt with a nested diff box keeps its title", () => {
  const prompt = detectPermissionPrompt(pane("claude-edit-boxed.txt"), "claude")
  assert.ok(prompt)
  assert.equal(prompt.tool, "Edit")
  assert.match(prompt.text, /^Edit file\n/)
  assert.match(prompt.text, /Do you want to make this edit to thread\.ts\?/)
  assert.doesNotMatch(prompt.text, /│/)
})

test("Pi permission gate: Bash with the command, the reason and the question", () => {
  const prompt = detectPermissionPrompt(pane("pi-gate.txt"), "pi")
  assert.ok(prompt)
  assert.equal(prompt.tool, "Bash")
  assert.equal(
    prompt.text,
    "Dangerous Command Detected\nThis command contains recursive delete:\n 1 rm -rf /home/u/.cache/XTRM-1035/build\nAllow execution?",
  )
})

test("Pi permission gate in a narrow pane: the key hint wraps at any word", () => {
  const rule = "─".repeat(54)
  const screen = (hint: string[]) =>
    [
      " Running bash…",
      "",
      rule,
      " Dangerous Command Detected",
      "",
      " This command contains recursive force delete:",
      rule,
      "  1 cd /tmp && rm -rf xtpl-m3 && mkdir xtpl-m3 &&",
      "  1 node -e '",
      "  2 const {spawnSync} =",
      rule,
      " Allow execution?",
      "",
      ...hint,
      rule,
    ].join("\n")
  for (const hint of [
    [" ↑/↓ or j/k: scroll • y/enter: allow • a: session •", " n/esc: deny • s: decline & stop"],
    [" ↑/↓ or j/k: scroll • y/enter:", " allow • a: session • n/esc: deny • s: decline &", " stop"],
    [" ↑/↓ or j/k:", " scroll • y/enter:", " allow • a:", " session"],
  ]) {
    const prompt = detectPermissionPrompt(screen(hint), "pi")
    assert.ok(prompt, hint.join("|"))
    assert.match(prompt.text, /^Dangerous Command Detected\n/)
    assert.match(prompt.text, /Allow execution\?$/)
  }
})

test("Pi permission gate: prose that quotes the dialog with a wrapped hint is not a prompt", () => {
  const quoted = [
    "The worker was stuck on this dialog:",
    "",
    " Dangerous Command Detected",
    " This command contains recursive force delete:",
    "  1 rm -rf /tmp/x",
    " Allow execution?",
    "",
    " ↑/↓ or j/k: scroll • y/enter:",
    " allow • a: session • n/esc: deny",
    "",
    "I approved it after reading the command.",
  ].join("\n")
  assert.equal(detectPermissionPrompt(quoted, "pi"), null)
})

test("Pi permission gate: a title that scrolled above the prompt window is not used", () => {
  const rule = "─".repeat(54)
  const filler = Array.from({ length: 34 }, (_, index) => `  ${index + 1} echo line ${index}`)
  const screen = [rule, " Dangerous Command Detected", ...filler, rule, " Allow execution?", "", " ↑/↓ or j/k: scroll • y/enter: allow", rule].join("\n")
  assert.equal(detectPermissionPrompt(screen, "pi"), null)
})

test("Pi permission gate: a dialog clipped at the top or bottom of the captured screen is still a prompt", () => {
  const rule = "─".repeat(54)
  const body = [" Dangerous Command Detected", "", " This command contains recursive force delete:", rule, "  1 rm -rf /tmp/x", rule, " Allow execution?", ""]
  const clippedTop = [...body, " ↑/↓ or j/k: scroll • y/enter: allow • a: session", rule].join("\n")
  const clippedBottom = ["output", rule, ...body, " ↑/↓ or j/k: scroll • y/enter:", " allow • a: session"].join("\n")
  for (const screen of [clippedTop, clippedBottom]) {
    const prompt = detectPermissionPrompt(screen, "pi")
    assert.ok(prompt)
    assert.match(prompt.text, /Allow execution\?$/)
  }
})

test("no prompt: idle panes, prose that quotes the question, the bypass-permissions footer", () => {
  assert.equal(detectPermissionPrompt(pane("claude-idle.txt"), "claude"), null)
  assert.equal(detectPermissionPrompt(pane("pi-idle.txt"), "pi"), null)
  // A prompt of the other runtime is not matched.
  assert.equal(detectPermissionPrompt(pane("pi-gate.txt"), "claude"), null)
  assert.equal(detectPermissionPrompt(pane("claude-bash.txt"), "pi"), null)
})

test("a prompt that scrolled above the bottom 30 lines is not open", () => {
  const screen = `${pane("claude-bash.txt")}${"● later output\n".repeat(31)}`
  assert.equal(detectPermissionPrompt(screen, "claude"), null)
})

// ── read bounds ──

function agent(over: Partial<ViewerAgent> = {}): ViewerAgent {
  return {
    id: "%7",
    paneId: "%7",
    panePid: 1,
    provider: "claude",
    piPid: 2,
    tmuxSession: "xx",
    windowIndex: 1,
    windowId: "@1",
    windowName: "w",
    paneIndex: 0,
    name: "worker",
    role: null,
    title: "",
    cwd: "/tmp",
    sessionFile: null,
    sessionId: null,
    sessionName: null,
    model: null,
    thinkingLevel: null,
    modifiedAt: NOW - CAPTURE_AFTER_MS,
    lastWriteAt: NOW - CAPTURE_AFTER_MS,
    eventCount: 0,
    status: "working",
    statusNote: "running tools",
    statusDetail: null,
    ...over,
  }
}

test("the pane is read in the background for a working or quiet agent past the silence guard, at most once per cadence", async () => {
  const reads: string[] = []
  const capture = async (id: string) => {
    reads.push(id)
    return pane("claude-bash.txt")
  }
  assert.equal(panePrompt(agent({ status: "waiting" }), NOW, capture), null)
  assert.equal(panePrompt(agent({ status: "idle" }), NOW, capture), null)
  // Literals, not the exported constants: the operator's promise is half a second of silence and four
  // fifths of a second per read, and a test that reads the constant it checks cannot catch a widening
  // back to the 5 s guard that delivered the card after the human had already answered (review XTRM-1207).
  assert.equal(panePrompt(agent({ modifiedAt: NOW - 500 + 1 }), NOW, capture), null)
  assert.equal(reads.length, 0, "no read for a waiting or idle agent or a fresh write")

  // The first call starts a read and answers from the (empty) cache: nothing waits on tmux.
  assert.equal(panePrompt(agent(), NOW, capture), null)
  assert.equal(panePrompt(agent(), NOW, capture), null)
  assert.equal(reads.length, 1, "a read in flight is not started twice")
  await settlePaneReads()
  assert.equal(panePrompt(agent(), NOW + 800 - 1, capture)?.tool, "Bash")
  assert.equal(reads.length, 1, "a call inside the cadence uses the cached read")
  panePrompt(agent(), NOW + 800, capture)
  await settlePaneReads()
  assert.equal(reads.length, 2)
})

test("every pane read is counted, so the prompt-detection budget has a numerator", async () => {
  // XTRM-1259 ruling 3 states the capture budget as `capture_pane_spawns_total`; without the counter
  // neither the baseline nor the candidate can be reported, and the gate stays unmeasurable.
  const before = paneCaptureSpawns()
  const capture = async () => null
  panePrompt(agent(), NOW, capture)
  panePrompt(agent({ paneId: "%8", id: "%8" }), NOW, capture)
  await settlePaneReads()
  panePrompt(agent(), NOW + 800, capture)
  await settlePaneReads()
  assert.equal(paneCaptureSpawns() - before, 3)
})

test("a permission prompt open past 15 minutes stays attention: quiet agents are read too", async () => {
  const quiet = agent({ provider: "pi", status: "quiet", statusNote: "no output for 16m", modifiedAt: NOW - QUIET_MS - 60_000 })
  const capture = async () => pane("pi-gate.txt")
  assert.equal(withPaneAttention(quiet, NOW, capture).status, "quiet", "the first poll only starts the read")
  await settlePaneReads()
  const out = withPaneAttention(quiet, NOW + 1_500, capture)
  assert.equal(out.status, "attention")
  assert.equal(out.statusNote, "permission: Bash")
})

test("the permission cache follows the host, socket and tmux generation", async () => {
  const identity = (host: string, tmuxServer: string, tmuxEpoch: string) =>
    agent({ host, tmuxServer, tmuxEpoch, key: agentKey(host, tmuxServer, "%1"), paneId: "%1" })
  const original = identity("laptop", "/tmux/default", "41")
  const withPrompt = async (target: string) => {
    assert.equal(target, "%1", "tmux receives the local pane id")
    return pane("claude-bash.txt")
  }
  panePrompt(original, NOW, withPrompt)
  await settlePaneReads()
  assert.equal(panePrompt(original, NOW + 1, withPrompt)?.tool, "Bash")

  const otherTargets = [
    identity("desktop", "/tmux/default", "41"),
    identity("laptop", "/tmux/secondary", "41"),
    identity("laptop", "/tmux/default", "42"),
  ]
  for (const target of otherTargets) {
    assert.equal(panePrompt(target, NOW + 1, async () => null), null)
  }
  await settlePaneReads()
  assert.equal(panePrompt(original, NOW + 2, withPrompt)?.tool, "Bash")
})

test("withPaneAttention turns a working agent into attention · permission with the prompt as detail", async () => {
  const capture = async () => pane("pi-gate.txt")
  withPaneAttention(agent({ provider: "pi" }), NOW, capture)
  await settlePaneReads()
  const out = withPaneAttention(agent({ provider: "pi" }), NOW + 1_500, capture)
  assert.equal(out.status, "attention")
  assert.equal(out.statusNote, "permission: Bash")
  assert.match(out.statusDetail ?? "", /Allow execution\?$/)
  resetPaneReads()
  const plain = agent()
  withPaneAttention(plain, NOW, async () => null)
  await settlePaneReads()
  assert.equal(withPaneAttention(plain, NOW + 1_500, async () => null), plain, "a failed capture changes nothing")
})

test("a late capture cannot repopulate a pane after it was pruned or answered", async () => {
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const slow = agent({ paneId: "%9" })
  assert.equal(panePrompt(slow, NOW, async () => {
    await gate
    return pane("claude-bash.txt")
  }), null)
  prunePaneReads(new Set())
  release()
  await settlePaneReads()
  // The pruned pane's slow read finished, but its result must be discarded. A fresh call
  // starts a new read; it must not see the expired prompt from the cache.
  assert.equal(panePrompt(agent({ paneId: "%9" }), NOW + 1, async () => null), null)
})

test("at most four reads run at once; reads of panes that are gone are dropped", async () => {
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const reads: string[] = []
  const capture = async (id: string) => {
    reads.push(id)
    await gate
    return pane("claude-bash.txt")
  }
  for (let index = 1; index <= 6; index += 1) panePrompt(agent({ paneId: `%${index}` }), NOW, capture)
  assert.equal(reads.length, MAX_READS_IN_FLIGHT)
  release()
  await settlePaneReads()
  assert.equal(panePrompt(agent({ paneId: "%1" }), NOW + 1, capture)?.tool, "Bash")
  prunePaneReads(new Set(["%2"]))
  // %1 was pruned: its next call starts a fresh read and has no cached prompt.
  assert.equal(panePrompt(agent({ paneId: "%1" }), NOW + 2, capture), null)
  assert.equal(panePrompt(agent({ paneId: "%2" }), NOW + 2, capture)?.tool, "Bash")
  await settlePaneReads()
})

test("the silence guard is half a second and the cadence four fifths, as promised", async () => {
  // Pinned with literals on purpose (review XTRM-1207): the shipped promise is 500 ms of silence and
  // one read per 800 ms. A test written against the exported constants widens with them, so it could
  // not catch the 5 s guard that delivered the card after the operator had answered in the terminal.
  const reads: string[] = []
  const capture = async (id: string) => {
    reads.push(id)
    return pane("claude-bash.txt")
  }
  assert.equal(panePrompt(agent({ modifiedAt: NOW - 499 }), NOW, capture), null)
  assert.equal(reads.length, 0, "a write 499 ms old has not passed the guard")
  panePrompt(agent({ modifiedAt: NOW - 500 }), NOW, capture)
  await settlePaneReads()
  assert.equal(reads.length, 1, "a write 500 ms old is read")

  panePrompt(agent(), NOW + 799, capture)
  await settlePaneReads()
  assert.equal(reads.length, 1, "a call 799 ms after the last read uses the cache")
  panePrompt(agent(), NOW + 800, capture)
  await settlePaneReads()
  assert.equal(reads.length, 2, "a call 800 ms after the last read reads again")
})

// ── the pane watch (XTRM-1142 gate 3) ──

const at = (offset: number) => NOW + offset

test("the watch reads a pane whose window moved since its read and leaves an idle pane alone", async () => {
  const reads: string[] = []
  const capture = async (id: string) => {
    reads.push(id)
    return ""
  }
  const second = Math.floor(NOW / 1_000)
  let move = second - 5
  const activity = async () => new Map([["%7", move]])
  await watchPanePrompts([agent()], NOW, capture, activity)
  assert.deepEqual(reads, ["%7"], "a pane that was never read is read on the first tick")
  await watchPanePrompts([agent()], at(800), capture, activity)
  assert.deepEqual(reads, ["%7"], "a window that has not moved since the read costs nothing")
  move = second + 2
  await watchPanePrompts([agent()], at(1_600), capture, activity)
  assert.equal(reads.length, 2, "a window that moved past the read's second is read again")
  await watchPanePrompts([agent()], at(2_400), capture, activity)
  await watchPanePrompts([agent()], at(3_200), capture, activity)
  const settled = reads.length
  await watchPanePrompts([agent()], at(4_000), capture, activity)
  await watchPanePrompts([agent()], at(4_800), capture, activity)
  assert.equal(reads.length, settled, "a frozen clock stops costing reads once a read lands after it")
})

test("a failed capture does not poison a frozen activity clock", async () => {
  const reads: string[] = []
  let hasPrompt = false
  const capture = async (id: string) => {
    reads.push(id)
    return hasPrompt ? pane("pi-gate.txt") : null
  }
  const second = Math.floor(NOW / 1_000)
  const activity = async () => new Map([["%7", second]])
  const target = agent({ provider: "pi", status: "working", statusNote: "running tools", modifiedAt: NOW - QUIET_MS - 60_000 })
  hasPrompt = false
  // First read starts after the activity second boundary and times out; the dialog stays frozen.
  assert.equal(await watchPanePrompts([target], NOW + 1_100, capture, activity), false)
  assert.equal(reads.length, 1, "the failed read spawned once")
  hasPrompt = true
  assert.equal(await watchPanePrompts([target], NOW + 2_600, capture, activity), true, "the next tick retries and finds the dialog")
  assert.equal(reads.length, 2, "the failed read was not cached")
})

test("a pane with no activity clock falls back to the discovery interval, not to every tick", async () => {
  const reads: string[] = []
  const capture = async (id: string) => {
    reads.push(id)
    return ""
  }
  const noClock = async () => new Map<string, number>()
  await watchPanePrompts([agent()], NOW, capture, noClock)
  assert.equal(reads.length, 1)
  await watchPanePrompts([agent()], at(PANE_RESCAN_MS - 1), capture, noClock)
  assert.equal(reads.length, 1, "the fallback is the interval the pass charged before the watch")
  await watchPanePrompts([agent()], at(PANE_RESCAN_MS), capture, noClock)
  assert.equal(reads.length, 2)
})

test("the watch reports a change when a read finds a dialog the session does not show", async () => {
  const capture = async () => pane("pi-gate.txt")
  const noClock = async () => new Map<string, number>()
  const shown = agent({ provider: "pi", status: "attention", statusNote: "permission: Bash", modifiedAt: NOW - QUIET_MS - 60_000 })
  assert.equal(await watchPanePrompts([shown], NOW, capture, noClock), false, "the first tick only starts the read")
  assert.equal(await watchPanePrompts([shown], at(100), capture, noClock), false, "the dialog matches what the sidebar shows")
  const working = agent({ provider: "pi", status: "working", statusNote: "running tools" })
  assert.equal(await watchPanePrompts([working], at(200), capture, noClock), true, "a dialog the session hides must be published")
})

test("the watch ignores agents that cannot hold a dialog and forgets their cached prompt", async () => {
  const reads: string[] = []
  const capture = async (id: string) => {
    reads.push(id)
    return pane("pi-gate.txt")
  }
  const noClock = async () => new Map<string, number>()
  assert.equal(await watchPanePrompts([agent({ paneId: "%9", id: "%9", status: "waiting" })], NOW, capture, noClock), false)
  assert.deepEqual(reads, [], "a waiting agent is not read")
})

test("a settled pane stops showing the dialog it held while its turn was live", async () => {
  // Review round 5: the previous guard returned the cached prompt from any status, so the card
  // outlived the dialog by one poll. This test seeds the cache the way a real pass does.
  const capture = async () => pane("pi-gate.txt")
  const busy = agent({ provider: "pi", status: "working", statusNote: "running tools", modifiedAt: NOW - QUIET_MS - 60_000 })
  assert.equal(panePrompt(busy, NOW, capture), null, "the first call only starts the read")
  await settlePaneReads()
  assert.ok(panePrompt(busy, NOW + 10, capture), "a live turn reports the dialog it read")
  const settled = { ...busy, status: "waiting" as const, statusNote: "turn complete" }
  assert.equal(panePrompt(settled, NOW + 20, capture), null, "a settled pane cannot hold a dialog")
  assert.equal(withPaneAttention(settled, NOW + 20, capture).status, "waiting")
})


test("AskUserQuestion projects the tool id, multiple questions and all option descriptions", () => {
  const questions = [
    { header: "Base", question: "Which base?", multiSelect: false, options: [{ label: "main", description: "Default branch" }, { label: "stack", description: "Current stack" }] },
    { header: "Checks", question: "Which checks?", multiSelect: true, options: [{ label: "CI", description: "Automated checks" }, { label: "Visual", description: "Screenshot review" }] },
  ]
  const ask = toolUse("AskUserQuestion", { questions })
  const state = statusOf(parsed([ask]), NOW)
  assert.deepEqual(state.operatorRequest, { kind: "question", id: "t1", questions })
  const answered = statusOf(parsed([ask, { role: "toolResult", toolCallId: "t1", content: "main" }]), NOW)
  assert.equal(answered.operatorRequest, undefined)
})

test("permission request preserves the provider options and changes identity when the command changes", () => {
  const original = pane("claude-bash.txt")
  const prompt = detectPermissionPrompt(original, "claude")!
  assert.ok(prompt.request.options.some((option) => option.action === "allow"))
  assert.ok(!prompt.request.options.some((option) => option.action === "stop"))
  const changed = detectPermissionPrompt(original.replaceAll("npm test", "npm run build"), "claude")!
  assert.notEqual(changed.request.id, prompt.request.id)
})
