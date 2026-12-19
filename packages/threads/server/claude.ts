import { createHash } from "node:crypto"
import { closeSync, existsSync, openSync, readSync, readdirSync, readFileSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import type { ViewerEvent } from "../src/shared/types.ts"
import { listOnce, statOnce } from "./stat-pass.ts"
import { readChunk, warnOnce, type ReadOptions, type SourceRecord, type TranscriptRange } from "./transcripts.ts"
import {
  RAW_CAP,
  cap,
  contentText,
  dropFileCache,
  firstLine,
  chunkFields,
  normalizeEvent,
  statusOf,
  turnWriteAt,
  type AgentState,
  type ParsedFile,
} from "./session.ts"

/**
 * Claude Code adapter.
 *
 * Claude Code writes one JSONL transcript per session under
 * `<config>/projects/<slug(cwd)>/<session-id>.jsonl`. The viewer reads it without
 * attaching, the same way it reads Pi's sessions. Transcript records are converted into
 * Pi-shaped entries so `normalizeEvent`, the intercom mapping and the browser's turn
 * grouping stay the single implementation for both runtimes.
 */

type Raw = Record<string, unknown>

function isRecord(value: unknown): value is Raw {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

// ---------------------------------------------------------------------------
// Pane to transcript matching
// ---------------------------------------------------------------------------

/** Claude Code names a project directory after the cwd, every non-alphanumeric becoming "-". */
export function claudeSlug(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, "-")
}

/** Claude truncates slugs longer than this and appends a hash. */
const SLUG_LIMIT = 200

const SESSION_ID = /^[A-Za-z0-9_-]{8,128}$/

export function defaultConfigDir(): string {
  return process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude")
}

/** The claude process may run with its own CLAUDE_CONFIG_DIR; its environment is the truth. */
export function configDirOf(pid: number | null): string {
  if (pid) {
    try {
      for (const entry of readFileSync(`/proc/${pid}/environ`, "utf8").split("\0")) {
        if (entry.startsWith("CLAUDE_CONFIG_DIR=") && entry.length > "CLAUDE_CONFIG_DIR=".length) {
          return entry.slice("CLAUDE_CONFIG_DIR=".length)
        }
      }
    } catch {
      // not readable: fall back to the viewer's own environment
    }
  }
  return defaultConfigDir()
}

export interface ProcStart {
  /** `starttime` of /proc/<pid>/stat, in clock ticks since boot (string, as Claude records it). */
  ticks: string | null
  /** Wall-clock start in epoch milliseconds. */
  ms: number | null
}

/**
 * `/proc/stat` carries the boot time every process start is relative to, and the machine boots once
 * (XTRM-1260): reading it per candidate process made one discovery pass re-read the same file dozens
 * of times. A failed read is remembered as unreadable for this process rather than retried per pid.
 */
let bootTimeSeconds: number | null | undefined

function readBootTime(): number | null {
  if (bootTimeSeconds === undefined) {
    try {
      const raw = /^btime\s+(\d+)/m.exec(readFileSync("/proc/stat", "utf8"))?.[1]
      const value = raw === undefined ? NaN : Number(raw)
      bootTimeSeconds = Number.isFinite(value) ? value : null
    } catch {
      bootTimeSeconds = null
    }
  }
  return bootTimeSeconds
}

export function readProcStart(pid: number): ProcStart {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
    // Field 2 (comm) may contain spaces and parentheses: split after the last ")".
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
    const ticks = rest[19] ?? null
    let ms: number | null = null
    const btime = readBootTime()
    if (ticks && btime !== null) ms = (btime + Number(ticks) / 100) * 1000
    return { ticks, ms }
  } catch {
    return { ticks: null, ms: null }
  }
}

export interface ClaudeRegistryEntry {
  pid: number
  sessionId: string
  cwd: string | null
  procStart: string | null
  name: string | null
}

/** `<config>/sessions/<pid>.json`, written by every interactive claude process. */
export function readClaudeRegistry(configDir: string, pid: number): ClaudeRegistryEntry | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(configDir, "sessions", `${pid}.json`), "utf8"))
    if (!isRecord(parsed)) return null
    const sessionId = asString(parsed.sessionId)
    if (!sessionId || !SESSION_ID.test(sessionId)) return null
    return {
      pid,
      sessionId,
      cwd: asString(parsed.cwd) ?? null,
      procStart: parsed.procStart === undefined ? null : String(parsed.procStart),
      name: asString(parsed.name) ?? null,
    }
  } catch {
    return null
  }
}

function projectDirs(configDir: string, cwds: string[]): string[] {
  const root = join(configDir, "projects")
  const found: string[] = []
  const names = new Set<string>()
  for (const cwd of cwds) {
    if (!cwd) continue
    names.add(claudeSlug(cwd))
    try {
      names.add(claudeSlug(realpathSync(cwd)))
    } catch {
      // cwd may have been removed
    }
  }
  let listing: string[] | null = null
  for (const name of names) {
    if (name.length <= SLUG_LIMIT) {
      const dir = join(root, name)
      if (existsSync(dir)) found.push(dir)
      continue
    }
    try {
      listing ??= readdirSync(root)
    } catch {
      listing = []
    }
    const prefix = name.slice(0, SLUG_LIMIT)
    for (const entry of listing) if (entry.startsWith(prefix)) found.push(join(root, entry))
  }
  return found
}

function findTranscript(configDir: string, sessionId: string, cwds: string[]): string | null {
  for (const dir of projectDirs(configDir, cwds)) {
    const file = join(dir, `${sessionId}.jsonl`)
    if (existsSync(file)) return file
  }
  // The project directory may carry another spelling of the cwd: look for the id across projects.
  const root = join(configDir, "projects")
  try {
    for (const name of readdirSync(root)) {
      const file = join(root, name, `${sessionId}.jsonl`)
      if (existsSync(file)) return file
    }
  } catch {
    return null
  }
  return null
}

/** Session ids that a live claude process has registered; no other pane may adopt them. */
function registeredSessionIds(configDir: string, exceptPid: number): Set<string> {
  const ids = new Set<string>()
  try {
    for (const name of readdirSync(join(configDir, "sessions"))) {
      const match = /^(\d+)\.json$/.exec(name)
      if (!match) continue
      const pid = Number(match[1])
      if (pid === exceptPid || !existsSync(`/proc/${pid}`)) continue
      const entry = readClaudeRegistry(configDir, pid)
      if (entry) ids.add(entry.sessionId)
    }
  } catch {
    // no registry directory
  }
  return ids
}

export type ClaudeMatchRule = "registry" | "newest-since-start"

export interface ClaudeTranscript {
  file: string | null
  rule: ClaudeMatchRule | null
  sessionId: string | null
}

export interface ClaudeTranscriptQuery {
  pid: number
  /** Candidate cwds of the pane, most trusted first (process cwd, pane path). */
  cwds: string[]
  configDir: string
  start: ProcStart
  /** Transcripts already assigned to another pane in this discovery pass. */
  claimed: Set<string>
  /** True when another claude process shares this cwd: the pairing must then stay stable across polls. */
  contested?: boolean
}

/** Fallback pairings per pid, kept while the pid (start time) and the transcript stay the same. */
const assignments = new Map<number, { ticks: string | null; file: string }>()

/**
 * Pick the transcript a claude pane is writing.
 *
 * 1. registry: `<config>/sessions/<pid>.json` names the session id of that exact process.
 *    The entry is trusted only when its `procStart` equals the process start time in
 *    /proc/<pid>/stat, so a recycled pid cannot borrow another process's session.
 *    A valid entry whose transcript does not exist yet (a session with no message) yields
 *    no file: the heuristic below never overrides a valid registry entry.
 * 2. newest-since-start: only when there is no valid registry entry. The newest transcript in
 *    the cwd's project directory that was written after the process started, excluding
 *    transcripts claimed by another pane and session ids registered by other live claude
 *    processes. When another claude process shares the cwd, the pairing is remembered per
 *    pid (start time) and kept while its transcript exists, so mtimes that flip between
 *    polls cannot swap two panes. `resolveClaudeTranscripts` orders the panes.
 */
export function resolveClaudeTranscript(query: ClaudeTranscriptQuery): ClaudeTranscript {
  const { pid, cwds, configDir, start, claimed } = query
  const registry = readClaudeRegistry(configDir, pid)
  const registryValid = registry !== null && (registry.procStart === null || start.ticks === null || registry.procStart === start.ticks)

  if (registry && registryValid) {
    const file = findTranscript(configDir, registry.sessionId, registry.cwd ? [registry.cwd, ...cwds] : cwds)
    assignments.delete(pid)
    if (file) {
      claimed.add(file)
      return { file, rule: "registry", sessionId: registry.sessionId }
    }
    return { file: null, rule: null, sessionId: registry.sessionId }
  }

  const others = registeredSessionIds(configDir, pid)
  const remembered = assignments.get(pid)
  if (query.contested && remembered && remembered.ticks === start.ticks) {
    const id = transcriptSessionId(remembered.file)
    if (existsSync(remembered.file) && !claimed.has(remembered.file) && !(id && others.has(id))) {
      claimed.add(remembered.file)
      return { file: remembered.file, rule: "newest-since-start", sessionId: id }
    }
  }
  const candidates: Array<{ file: string; mtimeMs: number }> = []
  for (const dir of projectDirs(configDir, cwds)) {
    let names: string[]
    try {
      names = listOnce(dir)
    } catch {
      continue
    }
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue
      const id = name.slice(0, -".jsonl".length)
      const file = join(dir, name)
      if (claimed.has(file) || others.has(id)) continue
      try {
        const mtimeMs = statOnce(file).mtimeMs
        if (start.ms !== null && mtimeMs < start.ms - 2_000) continue
        candidates.push({ file, mtimeMs })
      } catch {
        // vanished during listing
      }
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const best = candidates[0]
  if (!best) {
    assignments.delete(pid)
    return { file: null, rule: null, sessionId: null }
  }
  claimed.add(best.file)
  assignments.set(pid, { ticks: start.ticks, file: best.file })
  return { file: best.file, rule: "newest-since-start", sessionId: transcriptSessionId(best.file) }
}

export interface ClaudePaneQuery extends Omit<ClaudeTranscriptQuery, "claimed" | "contested"> {
  paneId: string
}

function paneNumber(paneId: string): number {
  const value = Number(paneId.replace(/^%/, ""))
  return Number.isFinite(value) ? value : Number.MAX_SAFE_INTEGER
}

/**
 * Resolve every claude pane of one discovery pass together. Panes are ordered by process
 * start time, then pane id, so which pane meets a shared transcript first never depends on
 * tmux's pane order. Remembered pairings of pids that are gone are dropped.
 */
export function resolveClaudeTranscripts(queries: ClaudePaneQuery[]): Map<number, ClaudeTranscript> {
  const ordered = [...queries].sort(
    (a, b) =>
      (a.start.ticks === null ? Number.MAX_SAFE_INTEGER : Number(a.start.ticks)) -
        (b.start.ticks === null ? Number.MAX_SAFE_INTEGER : Number(b.start.ticks)) ||
      paneNumber(a.paneId) - paneNumber(b.paneId),
  )
  const perCwd = new Map<string, number>()
  for (const query of ordered) {
    const key = query.cwds[0] ?? ""
    perCwd.set(key, (perCwd.get(key) ?? 0) + 1)
  }
  const claimed = new Set<string>()
  const found = new Map<number, ClaudeTranscript>()
  for (const query of ordered) {
    const { paneId: _paneId, ...rest } = query
    const contested = (perCwd.get(query.cwds[0] ?? "") ?? 0) > 1
    found.set(query.pid, resolveClaudeTranscript({ ...rest, claimed, contested }))
  }
  const live = new Set(queries.map((query) => query.pid))
  for (const pid of assignments.keys()) if (!live.has(pid)) assignments.delete(pid)
  return found
}

export function transcriptSessionId(file: string): string | null {
  const name = file.slice(file.lastIndexOf("/") + 1)
  return name.endsWith(".jsonl") ? name.slice(0, -".jsonl".length) : null
}

/** Name for a pane: the transcript's title, else the cwd's last segment plus a short session id. */
export function claudeAgentName(sessionName: string | null, cwd: string, sessionId: string | null, fallback: string): string {
  if (sessionName) return sessionName
  const base = cwd.split("/").filter(Boolean).pop() || fallback
  return sessionId ? `${base} · ${sessionId.slice(0, 8)}` : base
}

// ---------------------------------------------------------------------------
// Transcript parsing
// ---------------------------------------------------------------------------

/** Bookkeeping and wire telemetry that carries no conversation: never shown. */
const SKIPPED_TYPES = new Set([
  "api-request",
  "api-request-blob",
  "api-request-shape",
  "data-flow-records",
  "data-flow-incomplete",
  "last-prompt",
  "mode",
  "permission-mode",
  "session-owner",
  "atis-latch",
  "tools-used",
])

interface QueuedPrompt {
  content?: string
  entry?: Raw
  removed?: boolean
  /** False for peer envelopes and task notifications, which are not typed into the pane. */
  operator?: boolean
}

interface ClaudeState {
  source?: SourceRecord
  positions?: number[]
  ordinal: number
  parsed?: ParsedFile
  entries: Raw[]
  versions: number[]
  branchIds: Set<string>
  /** Assistant message id to the entry still accepting thinking/text/the first tool_use. */
  openEntry: Map<string, number>
  toolNames: Map<string, string>
  lastTimestamp: string | number | null
  customTitle: string | null
  agentName: string | null
  model: string | null
  /** Newest assistant usage block; context reads this, not the normalised entries. */
  usage: Raw | null
  queue: QueuedPrompt[]
  /** Every on-disk locator registered by this parse, so a preview can check the file identity first. */
  sources: SourceRecord[]
}

function freshState(positioned: boolean): ClaudeState {
  return {
    positions: positioned ? [] : undefined,
    ordinal: 0,
    entries: [],
    versions: [],
    branchIds: new Set(),
    openEntry: new Map(),
    toolNames: new Map(),
    lastTimestamp: null,
    sources: [],
    customTitle: null,
    agentName: null,
    model: null,
    usage: null,
    queue: [],
  }
}

function stopReasonOf(record: Raw, message: Raw): string | undefined {
  if (record.isApiErrorMessage === true) return "error"
  switch (asString(message.stop_reason)) {
    case "tool_use":
      return "toolUse"
    case "end_turn":
    case "stop_sequence":
      return "stop"
    case "max_tokens":
      return "length"
    default:
      return undefined
  }
}

type DetailSource = SourceRecord | string
const detailSources = new WeakMap<Raw, DetailSource[]>()

function addEntry(state: ClaudeState, entry: Raw, record: Raw, sidechain: boolean): void {
  const id = typeof entry.id === "string" ? entry.id : `claude:${state.entries.length}`
  entry.id = id
  entry._sidechain = sidechain
  const source = state.source
  // Queue entries are synthesized. All other originals are addressed on disk, not retained.
  const synthetic = record.type === "queue-operation" && !record.uuid
  if (source) {
    detailSources.set(entry, [synthetic ? JSON.stringify(record) : source])
    if (!synthetic) state.sources.push(source)
    // `positions` is also the client's byte cursor, so it has to stay a byte offset. Uniqueness is
    // structural, not lucky: a record contributes one position per entry, every entry costs at least
    // two bytes of its own record ("{}" plus a separator, and one comma per array item), so
    // ordinal < record bytes and `offset + ordinal` stays below the next record's offset (XTRM-1225
    // review, L4). Worst case measured on the 90 MB Claude transcript: 3 entries in a 900-byte record.
    state.positions?.push(source.offset + state.ordinal++)
  }
  state.entries.push(entry)
  state.versions.push(0)
  if (!sidechain) state.branchIds.add(id)
}

/**
 * Local output proves that the slash command before it ran without the model (`/goal` writes
 * output with no caveat before it): the command is marked local and its revision bumped, so
 * caches re-read it. A command with neither (a skill or prompt command such as `/review`)
 * stays a prompt.
 */
function markCommandLocal(state: ClaudeState): void {
  for (let index = state.entries.length - 1; index >= 0; index -= 1) {
    const entry = state.entries[index]
    if (entry._sidechain === true || entry.type === "claude-event") continue
    if (entry._command === true && entry._local !== true) {
      entry._local = true
      state.versions[index] += 1
      markTypedCommand(state, index)
    }
    return
  }
}

/**
 * Some Claude versions also record the command as typed (`/compact`) before running it, as a
 * plain user record ahead of the compaction (2f0aa11a line 6365). When the command proves
 * local, that typed record is local too: it never reached the model.
 */
function markTypedCommand(state: ClaudeState, commandIndex: number): void {
  const command = state.entries[commandIndex]
  const content = isRecord(command.message) ? command.message.content : undefined
  const name = typeof content === "string" ? content.split(/\s+/)[0] : ""
  if (!name) return
  for (let index = commandIndex - 1; index >= 0; index -= 1) {
    const entry = state.entries[index]
    if (entry._sidechain === true || entry.type === "claude-event" || entry.type === "compaction") continue
    const message = isRecord(entry.message) ? entry.message : null
    const text = message?.role === "user" && typeof message.content === "string" ? message.content.trim() : ""
    if (entry._command !== true && entry._local !== true && (text === name || text.startsWith(`${name} `))) {
      entry._local = true
      state.versions[index] += 1
    }
    return
  }
}

function eventEntry(label: string, summary: string, text?: string): Raw {
  return { type: "claude-event", _label: label, _summary: summary, _text: text }
}

function assistantBlock(state: ClaudeState, block: unknown): Raw | null {
  if (!isRecord(block)) return null
  if (block.type === "text" && typeof block.text === "string") return { type: "text", text: block.text }
  if (block.type === "thinking" && typeof block.thinking === "string") {
    // Claude stores redacted thinking as an empty string with a signature.
    return block.thinking.trim() ? { type: "thinking", thinking: block.thinking } : null
  }
  if (block.type === "tool_use" && typeof block.id === "string") {
    const name = typeof block.name === "string" ? block.name : "tool"
    state.toolNames.set(block.id, name)
    return { type: "toolCall", id: block.id, name, arguments: block.input ?? {} }
  }
  return null
}

/**
 * A tool_result may carry structured blocks instead of text. A tool_reference names another
 * tool; keeping only text/image would render the whole result empty, so it becomes a readable
 * line (XTRM-1318).
 */
function toolResultContent(content: unknown): unknown {
  if (!Array.isArray(content)) return content
  return content.map((block) => {
    if (isRecord(block) && block.type === "tool_reference") {
      const name = asString(block.tool_name) ?? asString(block.name) ?? asString(block.id)
      return { type: "text", text: `[tool reference: ${name ?? "unknown tool"}]` }
    }
    return block
  })
}

/** A payload as readable text: strings verbatim, everything else as pretty JSON. */
function payloadText(value: unknown): string {
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value, null, 2) ?? String(value)
  } catch {
    return String(value)
  }
}

/** Content that may be a string or a list of blocks, joined without JSON quoting. */
function contentLines(value: unknown): string {
  if (Array.isArray(value)) return value.map((item) => (typeof item === "string" ? item : payloadText(item))).join("\n\n")
  return payloadText(value)
}

/** Readable `label: value` lines, skipping empty fields; arrays are listed one item per line. */
function lines(pairs: [string, unknown][]): string {
  const out: string[] = []
  for (const [label, value] of pairs) {
    if (value === undefined || value === null || value === "") continue
    if (Array.isArray(value)) {
      if (!value.length) continue
      out.push(`${label}:`)
      for (const item of value) out.push(`  ${typeof item === "string" ? item : payloadText(item)}`)
    } else if (typeof value === "object") {
      out.push(`${label}: ${payloadText(value)}`)
    } else {
      out.push(`${label}: ${String(value)}`)
    }
  }
  return out.join("\n")
}

function newAssistantEntry(record: Raw, message: Raw, stopReason: string | undefined): Raw {
  return {
    type: "message",
    id: asString(record.uuid),
    parentId: asString(record.parentUuid),
    timestamp: record.timestamp,
    message: { role: "assistant", content: [] as Raw[], stopReason, model: asString(message.model) },
  }
}

/**
 * One Claude message arrives as one record per content block, with other records (tool
 * results) written between them. Thinking and text join the message's open entry. Each
 * tool_use closes that entry or gets an entry of its own, so every event carries the calls
 * it issued and the browser pairs a result with the call that precedes it, in file order.
 */
function ingestAssistant(state: ClaudeState, record: Raw, sidechain: boolean): void {
  const message = isRecord(record.message) ? record.message : null
  if (!message) return
  const stringContent = typeof message.content === "string" ? message.content : null
  if (stringContent === null && !Array.isArray(message.content)) return
  const messageId = asString(message.id)
  const stopReason = stopReasonOf(record, message)
  const model = asString(message.model)
  if (model && model !== "<synthetic>" && !sidechain) state.model = model
  if (!sidechain && isRecord(message.usage)) state.usage = message.usage

  const touch = (entry: Raw): void => {
    const sources = detailSources.get(entry)
    if (sources && state.source && sources.at(-1) !== state.source) sources.push(state.source)
    if (stopReason) (entry.message as Raw).stopReason = stopReason
    const index = state.entries.indexOf(entry)
    if (index >= 0) state.versions[index] += 1
  }

  // A plain-string message is one text block (XTRM-1316).
  const blocks: Raw[] = Array.isArray(message.content)
    ? message.content.map((block) => assistantBlock(state, block)).filter((block): block is Raw => block !== null)
    : stringContent?.trim()
      ? [{ type: "text", text: stringContent }]
      : []
  if (!blocks.length) {
    // An empty string says nothing at all; do not invent an entry for it.
    if (stringContent !== null) return
    // Nothing visible (redacted thinking): keep the message known so a later block can join it.
    if (messageId !== undefined && !state.openEntry.has(messageId)) {
      const entry = newAssistantEntry(record, message, stopReason)
      addEntry(state, entry, record, sidechain)
      state.openEntry.set(messageId, state.entries.length - 1)
    } else if (messageId !== undefined) {
      touch(state.entries[state.openEntry.get(messageId) as number])
    }
    return
  }

  for (const block of blocks) {
    const open = messageId !== undefined ? state.openEntry.get(messageId) : undefined
    let entry: Raw
    if (open !== undefined) {
      entry = state.entries[open]
      touch(entry)
    } else {
      entry = newAssistantEntry(record, message, stopReason)
      addEntry(state, entry, record, sidechain)
      if (messageId !== undefined) state.openEntry.set(messageId, state.entries.length - 1)
    }
    ;((entry.message as Raw).content as Raw[]).push(block)
    if (block.type === "toolCall" && messageId !== undefined) state.openEntry.delete(messageId)
  }
}

const ENVELOPE = /^\s*(?:Another Claude session sent a message:\s*)?<(?:cross-session-message|teammate-message|agent-message)\b/
/** Output of a local slash command (`/model`): proof that the command ran without the model. */
const LOCAL_OUTPUT = /^\s*<local-command-(?:stdout|stderr)\b/
/** Claude writes this note just before a command it runs itself (`/compact`, `/model`, `/cd`). */
const LOCAL_CAVEAT = /^\s*<local-command-caveat\b/
/** Injected notifications that wake the agent: each starts a turn, like a Pi wake-up notice. */
const WAKE = /^\s*<(?:task-notification|monitor-event)\b/
const INJECTED = /^\s*<(?:system-reminder|local-command-caveat|local-command-stdout|local-command-stderr|user-prompt-submit-hook|task-notification|monitor-event|command-stdout)\b/
/** Bash mode: the operator runs a command in the pane; it is not an agent turn. */
const BASH_INPUT = /^\s*<bash-input>([\s\S]*?)<\/bash-input>/
const BASH_OUTPUT = /^\s*<bash-(stdout|stderr)\b/

function slashCommand(text: string): string | null {
  const name = /<command-name>\s*([^<]+?)\s*<\/command-name>/.exec(text)?.[1]
  if (!name) return null
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim()
  return args ? `${name} ${args}` : name
}

/**
 * Claude Code records a prompt that arrived as a paste (a long composer send typed by tmux reads as one)
 * wrapped in `<pasted_content id="…">…</pasted_content id="…">`. The operator wrote the inner text, so the
 * row shows it and the composer's optimistic row can match it (XTRM-1114).
 *
 * Only a message that OPENS with a wrapper is a paste. Prose that quotes a complete wrapper keeps its
 * markup: unwrapping that would drop the words the operator typed and break the echo match (XTRM-1116).
 */
const PASTED_OPENS = /^\s*<pasted_content\b/
/** A wrapper with no wrapper inside, so innermost-first unwrapping collapses nesting without a dangling tag. */
const PASTED_INNERMOST = /<pasted_content\b[^>]*>((?:(?!<\/?pasted_content\b)[\s\S])*?)<\/pasted_content\b[^>]*>/g

export function unwrapPasted(text: string): string {
  if (!PASTED_OPENS.test(text)) return text
  let current = text
  // Repeat until stable: one pass unwraps the innermost wrapper of a nested paste, the next its parent.
  for (let pass = 0; pass < 32; pass += 1) {
    const next = current.replace(PASTED_INNERMOST, "$1")
    if (next === current) break
    current = next
  }
  // A wrapper that never closes is left as it came: showing the raw markup is the pre-change behaviour.
  if (current.includes("<pasted_content")) return text
  return current.trim()
}

function queuedText(value: string): string {
  return value.replace(/\s+/g, " ").trim()
}

/** Task notifications and peer envelopes are not operator prompts typed into the pane. */
function operatorQueuedText(text: string): boolean {
  const body = text.trim()
  if (!body) return false
  return !/^(?:<(?:task-notification|monitor-event|system-reminder|cross-session-message|teammate-message|agent-message|channel|local-command|user-prompt-submit-hook|command-)[\s>]|\[Request interrupted by user)/i.test(body)
}

function queueEntryId(at: unknown, text: string): string {
  return `queue:${createHash("sha1").update(`${String(at ?? "")}\n${text}`).digest("hex").slice(0, 16)}`
}

function addQueuedEntry(state: ClaudeState, at: unknown, text: string, sidechain: boolean): Raw {
  const entry: Raw = {
    type: "message",
    id: queueEntryId(at, text),
    timestamp: at,
    message: { role: "user", content: text },
    _queued: true,
  }
  addEntry(state, entry, { type: "queue-operation", operation: "enqueue", timestamp: at }, sidechain)
  return entry
}

function findQueued(state: ClaudeState, text: string): QueuedPrompt | undefined {
  const wanted = queuedText(text)
  return (
    state.queue.find((item) => item.operator !== false && item.content && queuedText(item.content) === wanted) ??
    state.queue.find((item) => item.operator !== false && item.removed === true) ??
    state.queue.find((item) => item.operator !== false)
  )
}

/** A peer envelope is delivered through the intercom mapper; drop its queue slot, not the message. */
function consumeQueued(state: ClaudeState, text: string): void {
  const wanted = queuedText(text)
  const pending = state.queue.find((item) => item.content && queuedText(item.content) === wanted) ?? state.queue.find((item) => item.operator === false)
  if (pending) state.queue = state.queue.filter((item) => item !== pending)
}

/** A prompt delivered as a plain user record retires its queued bubble, whichever queue slot the dequeue took. */
function dropQueuedCopy(state: ClaudeState, text: string): void {
  const wanted = queuedText(text)
  if (!wanted) return
  const pending = state.queue.find((item) => item.entry && item.entry._queued === true && item.content && queuedText(item.content) === wanted)
  const entry =
    pending?.entry ??
    state.entries.find((item) => item._queued === true && isRecord(item.message) && typeof item.message.content === "string" && queuedText(item.message.content) === wanted)
  if (pending) state.queue = state.queue.filter((item) => item !== pending)
  if (!entry) return
  entry._queued = false
  entry._hidden = true
  const index = state.entries.indexOf(entry)
  if (index >= 0) state.versions[index] += 1
}

function deliverQueued(state: ClaudeState, record: Raw, text: string, sidechain: boolean): void {
  const pending = findQueued(state, text)
  if (pending) {
    state.queue = state.queue.filter((item) => item !== pending)
    if (pending.entry) {
      const entry = pending.entry
      entry.timestamp = record.timestamp
      if (isRecord(entry.message) && typeof text === "string" && text.trim()) entry.message.content = text
      entry._queued = false
      entry._hidden = false
      const index = state.entries.indexOf(entry)
      if (index >= 0) state.versions[index] += 1
      return
    }
  }
  const at = record.timestamp
  addEntry(
    state,
    { type: "message", id: queueEntryId(at, text), parentId: asString(record.parentUuid), timestamp: at, message: { role: "user", content: text } },
    record,
    sidechain,
  )
}

function ingestUserText(state: ClaudeState, record: Raw, raw: string, sidechain: boolean, suffix: string): void {
  const text = unwrapPasted(raw)
  // An empty wrapper unwraps to nothing. The caller gates on the RAW text, so without this guard the
  // record became a blank user row (XTRM-1116, PR #512 review).
  if (!text.trim()) return
  const uuid = asString(record.uuid)
  const id = uuid ? `${uuid}${suffix}` : undefined
  const origin = isRecord(record.origin) ? asString(record.origin.kind) : undefined
  const base = { id, parentId: asString(record.parentUuid), timestamp: record.timestamp }

  if (BASH_INPUT.test(text)) {
    // Claude's bash mode (!cmd): a local command like Pi's bashExecution, not a user prompt.
    const command = BASH_INPUT.exec(text)?.[1].trim() ?? ""
    addEntry(
      state,
      {
        type: "message",
        ...base,
        message: { role: "bashExecution", command, output: "", exitCode: 0, timestamp: base.timestamp },
      },
      record,
      sidechain,
    )
    return
  }
  if (BASH_OUTPUT.test(text)) {
    const body = text.replace(/<\/?bash-(?:stdout|stderr)>/g, "").trim()
    const entry = { ...eventEntry("bash-output", `bash output · ${firstLine(body) || "output"}`, body), ...base, _localOutput: true }
    addEntry(state, entry, record, sidechain)
    return
  }
  if (ENVELOPE.test(text)) {
    // Peer message: server/intercom.ts reads the envelope.
    addEntry(state, { type: "message", ...base, message: { role: "user", content: text } }, record, sidechain)
    return
  }
  if (record.isCompactSummary === true) {
    addEntry(state, { type: "compaction", ...base, summary: text }, record, sidechain)
    return
  }
  if (/^\s*\[Request interrupted by user/.test(text)) {
    const entry = { ...eventEntry("interrupt", firstLine(text), text), ...base, _interrupt: true }
    addEntry(state, entry, record, sidechain)
    return
  }
  const injected =
    record.isMeta === true || INJECTED.test(text) || (origin !== undefined && origin !== "human" && origin !== "peer")
  if (injected) {
    const label = origin && origin !== "human" ? origin : "injected"
    const body = text.replace(/<\/?system-reminder>/g, "")
    const entry = { ...eventEntry("injected", `${label} · ${firstLine(body) || "context"}`, body), ...base }
    if (LOCAL_OUTPUT.test(text)) {
      addEntry(state, { ...entry, _localOutput: true }, record, sidechain)
      if (!sidechain) markCommandLocal(state)
      return
    }
    const flagged = LOCAL_CAVEAT.test(text)
      ? { ...entry, _caveat: true }
      : WAKE.test(text) && record.isMeta !== true
        ? { ...entry, _wake: true }
        : entry
    // A plain wake record that follows its queued_command attachment delivery is the
    // same wake, not a second one: the attachment already emitted it (XTRM-1360).
    if (
      (flagged as Raw)._wake === true &&
      state.entries.some(
        (existing) =>
          existing._fromQueuedAttachment === true &&
          existing._wake === true &&
          queuedText(asString(existing._text) ?? "") === queuedText(body),
      )
    ) {
      return
    }
    addEntry(state, flagged, record, sidechain)
    return
  }
  const slash = slashCommand(text)
  if (!slash) dropQueuedCopy(state, text)
  const message = { type: "message", ...base, message: { role: "user", content: slash ?? text } }
  // A command right after the local-command caveat runs in Claude Code, not in the model.
  const local = slash !== null && !sidechain && afterCaveat(state)
  addEntry(state, slash ? { ...message, _command: true, _local: local } : message, record, sidechain)
  if (local) markTypedCommand(state, state.entries.length - 1)
}

/** True when the newest main-line injected record is the local-command caveat. */
function afterCaveat(state: ClaudeState): boolean {
  for (let index = state.entries.length - 1; index >= 0; index -= 1) {
    const entry = state.entries[index]
    if (entry._sidechain === true) continue
    if (entry.type === "claude-event" && entry._label !== "injected") continue
    return entry._caveat === true
  }
  return false
}

function ingestUser(state: ClaudeState, record: Raw, sidechain: boolean): void {
  const message = isRecord(record.message) ? record.message : null
  if (!message) return
  const content = message.content
  const blocks = Array.isArray(content) ? content : []
  const results = blocks.filter((block): block is Raw => isRecord(block) && block.type === "tool_result")
  const uuid = asString(record.uuid)

  results.forEach((block, index) => {
    const toolUseId = asString(block.tool_use_id)
    const entry: Raw = {
      type: "message",
      id: uuid ? (results.length > 1 ? `${uuid}:r${index}` : uuid) : undefined,
      parentId: asString(record.parentUuid),
      timestamp: record.timestamp,
      // The structured result beside the plain block is shown on expand (XTRM-1319).
      ...(record.toolUseResult === undefined ? {} : { _toolUseResult: record.toolUseResult }),
      message: {
        role: "toolResult",
        toolCallId: toolUseId,
        toolName: (toolUseId ? state.toolNames.get(toolUseId) : undefined) ?? "tool",
        content: toolResultContent(block.content),
        isError: block.is_error === true,
      },
    }
    addEntry(state, entry, record, sidechain)
  })

  const rest = results.length ? contentText(blocks.filter((block) => !(isRecord(block) && block.type === "tool_result"))) : contentText(content)
  if (rest.trim()) ingestUserText(state, record, rest, sidechain, results.length ? ":t" : "")
}

/** Attachment types whose payload is worth showing on expand (XTRM-1320). */
const ATTACHMENT_BODY_TYPES = new Set([
  "hook_additional_context",
  "compact_file_reference",
  "edited_text_file",
  "invoked_skills",
  "file",
  "task_status",
  "goal_status",
])

function attachmentText(attachment: Raw): string {
  switch (asString(attachment.type)) {
    case "hook_additional_context":
      return contentLines(attachment.content)
    case "compact_file_reference":
      return asString(attachment.displayPath) ?? asString(attachment.filename) ?? payloadText(attachment)
    case "edited_text_file": {
      const filename = asString(attachment.filename) ?? "?"
      const snippet = asString(attachment.snippet) ?? ""
      return snippet ? `${filename}\n${snippet}` : filename
    }
    case "invoked_skills": {
      const skills = Array.isArray(attachment.skills) ? attachment.skills : []
      return skills
        .map((skill) => {
          if (!isRecord(skill)) return payloadText(skill)
          const name = asString(skill.name) ?? "?"
          const path = asString(skill.path)
          const content = asString(skill.content) ?? ""
          return `${name}${path ? ` (${path})` : ""}${content ? `\n${content}` : ""}`
        })
        .join("\n\n")
    }
    case "file": {
      const filename = asString(attachment.filename) ?? "?"
      const content = isRecord(attachment.content) ? attachment.content : null
      const file = content && isRecord(content.file) ? content.file : null
      const body = file ? asString(file.content) : undefined
      return body ? `${filename}\n${body}` : filename
    }
    case "task_status":
      return lines([
        ["task", [asString(attachment.taskId), asString(attachment.taskType), asString(attachment.status)].filter(Boolean).join(" · ")],
        ["description", attachment.description],
        ["delta", attachment.deltaSummary],
        ["output", attachment.outputFilePath],
        ["command", isRecord(attachment.shell) ? attachment.shell.command : undefined],
      ])
    case "goal_status":
      return lines([
        ["goal", attachment.met === true ? "met" : "not met"],
        ["condition", attachment.condition],
      ])
    default:
      return payloadText(attachment)
  }
}

function compactBoundaryText(record: Raw): string {
  const meta = isRecord(record.compactMetadata) ? record.compactMetadata : null
  const detail = lines([
    ["trigger", meta?.trigger],
    ["pre tokens", meta?.preTokens],
    ["post tokens", meta?.postTokens],
    ["dropped tokens", meta?.cumulativeDroppedTokens],
    ["level", record.level],
    ["tool limits", record.toolLimits],
  ])
  const head = asString(record.content) ?? "Conversation compacted"
  return detail ? `${head}\n${detail}` : head
}

/** The structured fields a system subtype carries; undefined keeps the current one-line row. */
function systemText(record: Raw, subtype: string): string | undefined {
  switch (subtype) {
    case "turn_duration":
      return lines([
        ["duration", typeof record.durationMs === "number" ? `${record.durationMs} ms` : undefined],
        ["messages", record.messageCount],
        ["pending background agents", record.pendingBackgroundAgentCount],
      ])
    case "stop_hook_summary":
      return lines([
        ["hooks", record.hookCount],
        ["prevented continuation", record.preventedContinuation === true ? "yes" : undefined],
        ["stop reason", record.stopReason],
        ["hook errors", record.hookErrors],
        ["hook context", record.hookAdditionalContext],
      ])
    case "scheduled_task_fire":
      return lines([
        ["task", record.taskId],
        ["cron", record.cron],
        ["prompt", record.prompt],
      ])
    case "away_summary":
      return lines([
        ["summary", record.content],
        ["slug", record.slug],
      ])
    case "informational":
      return lines([
        ["info", record.content],
        ["tag", record.tag],
        ["level", record.level],
      ])
    case "local_command":
      return lines([
        ["command", record.content],
        ["run", record.commandRun],
        ["display only", record.isDisplayOnly === true ? "yes" : undefined],
      ])
    default:
      return undefined
  }
}

function ingestSystem(state: ClaudeState, record: Raw, sidechain: boolean): void {
  const subtype = asString(record.subtype) ?? "event"
  const id = asString(record.uuid)
  const timestamp = record.timestamp
  if (subtype === "compact_boundary") {
    // A changed context window, not a bookkeeping line: the turn state model resumes on it.
    addEntry(state, { type: "compaction", id, timestamp, summary: compactBoundaryText(record) }, record, sidechain)
    return
  }
  const duration = typeof record.durationMs === "number" ? ` · ${Math.round(record.durationMs / 100) / 10}s` : ""
  const hooks = typeof record.hookCount === "number" ? ` · ${record.hookCount} hooks` : ""
  const text = asString(record.content) ?? asString(record.message)
  const tail = text ? ` · ${firstLine(text, 120)}` : ""
  const body = systemText(record, subtype) || undefined
  addEntry(
    state,
    {
      ...eventEntry("system", `system · ${subtype}${duration}${hooks}${tail}`, body ?? text),
      id,
      timestamp,
      _textCap: body ? RAW_CAP : undefined,
    },
    record,
    sidechain,
  )
}

function ingest(state: ClaudeState, record: Raw): void {
  const type = asString(record.type) ?? "event"
  if (record.timestamp !== undefined && (typeof record.timestamp === "string" || typeof record.timestamp === "number")) {
    state.lastTimestamp = record.timestamp
  }
  // Bookkeeping records carry no timestamp: borrow the previous one so All events stays ordered.
  const sidechain = record.isSidechain === true || typeof record.agentId === "string"
  const carried = record.timestamp ?? state.lastTimestamp ?? undefined
  const stamped = { id: asString(record.uuid), timestamp: carried }

  switch (type) {
    case "assistant":
      ingestAssistant(state, record, sidechain)
      return
    case "user":
      ingestUser(state, record, sidechain)
      return
    case "system":
      ingestSystem(state, record, sidechain)
      return
    case "custom-title": {
      const title = asString(record.customTitle)
      if (!title || title === state.customTitle) return
      state.customTitle = title
      addEntry(state, { ...eventEntry("title", `session titled ${title}`), ...stamped }, record, sidechain)
      return
    }
    case "agent-name": {
      const name = asString(record.agentName)
      if (!name || name === state.agentName) return
      state.agentName = name
      addEntry(state, { ...eventEntry("agent-name", `agent named ${name}`), ...stamped }, record, sidechain)
      return
    }
    case "attachment": {
      const attachmentRecord = isRecord(record.attachment) ? record.attachment : null
      const attachment = attachmentRecord ? asString(attachmentRecord.type) : undefined
      if (attachment === "queued_command" && asString(attachmentRecord?.commandMode) === "prompt") {
        const prompt = unwrapPasted(asString(attachmentRecord?.prompt) ?? "")
        // A peer envelope is not an operator prompt; it goes through the intercom mapper.
        if (ENVELOPE.test(prompt)) {
          consumeQueued(state, prompt)
          ingestUserText(state, record, prompt, sidechain, "")
        } else if (operatorQueuedText(prompt)) {
          deliverQueued(state, record, prompt, sidechain)
        } else if (WAKE.test(prompt)) {
          // A wake delivered only as a queued_command attachment must still emit its
          // notice; returning silently here dropped attachment-only wakes (XTRM-1360).
          consumeQueued(state, prompt)
          if (!state.entries.some((entry) => entry._wake === true && queuedText(asString(entry._text) ?? "") === queuedText(prompt))) {
            ingestUserText(state, record, prompt, sidechain, "")
            const added = state.entries[state.entries.length - 1]
            if (added && added._wake === true) {
              added._fromQueuedAttachment = true
              const index = state.entries.indexOf(added)
              if (index >= 0) state.versions[index] += 1
            }
          }
        }
        return
      }
      const body =
        attachmentRecord && attachment && ATTACHMENT_BODY_TYPES.has(attachment) ? attachmentText(attachmentRecord) : undefined
      addEntry(
        state,
        { ...eventEntry("attachment", `attachment · ${attachment ?? "?"}`, body), ...stamped, _textCap: body ? RAW_CAP : undefined },
        record,
        sidechain,
      )
      return
    }
    case "queue-operation": {
      const operation = asString(record.operation) ?? "?"
      const content = unwrapPasted(asString(record.content) ?? "").trim() || undefined
      if (operation === "enqueue") {
        const pending: QueuedPrompt = { content, operator: !content || operatorQueuedText(content) }
        if (content && pending.operator) {
          pending.entry = addQueuedEntry(state, carried, content, sidechain)
        }
        state.queue.push(pending)
        return
      }
      if (operation === "dequeue") {
        // Skip slots already removed: a removed peer envelope that never comes back as a prompt
        // would otherwise absorb every later dequeue and leave the operator's prompt queued (XTRM-1096).
        const at = state.queue.findIndex((item) => !item.removed)
        const pending = at >= 0 ? state.queue.splice(at, 1)[0] : state.queue.shift()
        if (pending?.entry) {
          pending.entry._queued = false
          pending.entry._hidden = true
          const index = state.entries.indexOf(pending.entry)
          if (index >= 0) state.versions[index] += 1
        }
        return
      }
      if (operation === "remove") {
        const wanted = content ? queuedText(content) : ""
        const pending =
          (wanted ? state.queue.find((item) => item.content && queuedText(item.content) === wanted) : undefined) ??
          (wanted ? state.queue.find((item) => !item.content && !item.removed) : undefined) ??
          state.queue[0] ??
          { operator: true }
        if (state.queue[0] !== pending) state.queue.unshift(pending)
        pending.removed = true
        if (!pending.content && content) pending.content = content
        if (!pending.entry && content && pending.operator !== false && operatorQueuedText(content)) {
          pending.entry = addQueuedEntry(state, carried, content, sidechain)
        }
        return
      }
      addEntry(state, { ...eventEntry("queue", `queue · ${operation}`), ...stamped }, record, sidechain)
      return
    }
    case "summary": {
      const summary = asString(record.summary) ?? ""
      addEntry(state, { ...eventEntry("summary", `summary · ${firstLine(summary)}`, summary), ...stamped }, record, sidechain)
      return
    }
    case "pr-link": {
      const repo = asString(record.prRepository)
      const number = typeof record.prNumber === "number" ? `#${record.prNumber}` : undefined
      const url = asString(record.prUrl)
      const summary = ["PR", number, repo ? `(${repo})` : undefined, url].filter(Boolean).join(" ")
      addEntry(state, { ...eventEntry("pr-link", summary || "PR link"), ...stamped }, record, sidechain)
      return
    }
    case "ai-title": {
      const title = asString(record.aiTitle)
      addEntry(state, { ...eventEntry("ai-title", title ? `session title · ${title}` : "session title"), ...stamped }, record, sidechain)
      return
    }
    default:
      addEntry(state, { ...eventEntry(type, type), ...stamped }, record, sidechain)
  }
}

/** Forget every cached read of `file`; the next read reparses its window. */
export function dropClaudeCache(file: string): void {
  dropFileCache(file)
}

/** True while the newest assistant record has announced tool use but its tool_use block is not yet written. */
function hasPendingTail(entry: Raw | undefined): boolean {
  if (!entry || entry.type !== "message" || !isRecord(entry.message)) return false
  const message = entry.message
  if (message.role !== "assistant" || message.stopReason !== "toolUse") return false
  return !(message.content as Raw[]).some((block) => block.type === "toolCall")
}

export function parseClaudeFile(file: string, range?: TranscriptRange, options?: ReadOptions): ParsedFile {
  const chunk = readChunk("claude", file, range, freshState, (state, record, source) => {
    if (SKIPPED_TYPES.has(asString(record.type) ?? "")) return
    state.source = source
    state.ordinal = 0
    ingest(state, record)
  }, (state) => state.entries.length * 1000, options)
  const { state } = chunk
  for (const source of state.sources) source.identity = chunk.identity
  const cached = state.parsed
  if (cached && cached.modifiedAt === chunk.mtimeMs && cached.size === chunk.size) return cached

  const events = !range && hasPendingTail(state.entries[state.entries.length - 1]) ? state.entries.slice(0, -1) : state.entries
  const seqById = new Map<string, number>()
  events.forEach((entry, index) => {
    if (typeof entry.id === "string") seqById.set(entry.id, index)
  })
  const parsed: ParsedFile = {
    events,
    positions: state.positions,
    ...chunkFields(chunk),
    seqById,
    branchIds: state.branchIds,
    entryVersions: state.versions.slice(0, events.length),
    sessionName: state.customTitle ?? state.agentName,
    model: state.model,
    usage: state.usage,
    thinkingLevel: null,
    turnWriteAt: turnWriteAt(events),
  }
  state.parsed = parsed
  return parsed
}

/**
 * Status of a Claude agent: the same turn state model as Pi (src/lib/turn-state.ts). The
 * converted entries carry the Claude facts the model needs: sidechain records have no effect,
 * an interrupt marker aborts, a task notification opens, a slash command with local output
 * is local.
 */
export function claudeStatusOf(parsed: ParsedFile, now = Date.now()): AgentState {
  return statusOf(parsed, now)
}

export function normalizeClaudeEvent(
  entry: Raw,
  agent: { id: string; name: string },
  seq: number,
  onBranch: boolean,
  options: { raw?: boolean } = {},
): ViewerEvent {
  const event = normalizeEvent(entry, agent, seq, onBranch, options)
  if (entry._hidden === true) {
    event.kind = "meta"
    event.summary = "queued message delivered as a turn"
    event.detail = "queued"
    event.queued = undefined
  }
  if (entry.type === "claude-event") {
    // A wake is a real notice in the Channel; other bookkeeping rows stay meta (XTRM-1317).
    event.kind = entry._wake === true ? "notice" : "meta"
    event.summary = typeof entry._summary === "string" ? entry._summary : event.summary
    event.detail = typeof entry._label === "string" ? entry._label : event.detail
    if (typeof entry._text === "string" && entry._text) {
      const limit = typeof entry._textCap === "number" ? entry._textCap : 2_000
      const capped = cap(entry._text, limit)
      event.text = capped.text
      event.truncated = capped.truncated || undefined
    }
  }
  // Claude assistant entries carry only `model`, which the shared Pi assistantDetail would
  // turn into a lone `model: …` Details block on every Claude reply (XTRM-1359 LOW). The Pi
  // metadata block belongs to Pi entries; parsed.model still comes from ingestAssistant.
  if (event.kind === "assistant" && event.detailText !== undefined && /^model: [^\n]+$/.test(event.detailText)) {
    event.detailText = undefined
  }
  // The structured result Claude records beside the plain tool_result block (XTRM-1319).
  if (event.kind === "tool-result" && entry._toolUseResult !== undefined) {
    event.detailText = cap(payloadText(entry._toolUseResult), RAW_CAP).text
  }
  const sources = options.raw === false ? undefined : detailSources.get(entry)
  if (sources?.length) {
    try {
      event.raw = sourcePreview(sources)
    } catch (error) {
      // The window was rotated or evicted between parsing and expansion. Say so: an operator who
      // sees no detail cannot tell "nothing recorded" from "detail lost".
      event.rawMissing = true
      // Once per record: the same record is normalised again after its chunk is evicted and
      // re-read, and a repeated line would let an operator infer damage that is not happening
      // (XTRM-1225 seconder round).
      warnOnce(`raw:${agent.id}#${seq}:claude`,
        `[threads] transcript detail unavailable for ${agent.id}#${seq}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return event
}

function sourcePreview(sources: DetailSource[]): string {
  let text = sources.length > 1 ? "[" : ""
  for (const source of sources) {
    if (text.length > RAW_CAP) break
    if (text.length > 1 && sources.length > 1) text += ","
    if (typeof source === "string") {
      text += source
      continue
    }
    // The locator was recorded by an earlier read. Prove the file still is the same file and still
    // covers that range before trusting the offset: a rotation or a truncation would otherwise
    // return another record's bytes, or nothing at all, as if it were this one (XTRM-1225 review, L3).
    const stat = statOnce(source.file)
    if ((source.identity && source.identity !== `${stat.dev}:${stat.ino}`) || source.offset + source.bytes > stat.size) {
      throw new Error("transcript record moved since it was read")
    }
    const fd = openSync(source.file, "r")
    try {
      const wanted = Math.min(source.bytes, 4 * (RAW_CAP + 1 - text.length))
      const buffer = Buffer.allocUnsafe(wanted)
      const read = readSync(fd, buffer, 0, buffer.length, source.offset)
      if (read < wanted) throw new Error("transcript record is shorter than it was read")
      text += buffer.toString("utf8", 0, read).trimEnd()
    } finally {
      closeSync(fd)
    }
  }
  return cap(text + (sources.length > 1 ? "]" : ""), RAW_CAP).text
}
