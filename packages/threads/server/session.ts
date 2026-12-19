import { closeSync, openSync, readSync } from "node:fs"
import { basename } from "node:path"
import { statOnce } from "./stat-pass.ts"
import { dropTranscript, readChunk, retain, retained, retainedKeys, warnOnce, type Chunk, type ReadOptions, type TranscriptRange } from "./transcripts.ts"

import type { AgentStatus, EventKind, TurnEffect, ViewerEvent, ViewerPart } from "../src/shared/types.ts"
import { isContextOverflow, resolveTurnState } from "../src/lib/turn-state.ts"
import { questionRequest, type QuestionRequest } from "../src/shared/operator-request.ts"
import { intercomsFromEntry, isIntercomTool } from "./intercom.ts"

type Raw = Record<string, unknown>

const TEXT_CAP = 20_000
const THINKING_CAP = 6_000
const TOOL_OUTPUT_CAP = 6_000
const TOOL_INPUT_CAP = 2_000
const INTERCOM_CAP = 40_000
export const RAW_CAP = 6_000

export interface ParsedFile {
  events: Raw[]
  positions?: number[]
  range?: TranscriptRange
  previousEnd?: number
  /** A record too large for one window, stepped over by this read (XTRM-1225 review, B1). */
  skipped?: { start: number; end: number }
  /**
   * The file's last record is still being written, so this read stopped in front of it. The cache uses
   * this to look at the same size once more before it calls the record final.
   */
  unterminated?: boolean
  identity?: string
  nominalStart?: number
  seqById: Map<string, number>
  branchIds: Set<string>
  branchParent?: string | null
  sessionName: string | null
  model: string | null
  /** Newest assistant usage block, kept while parsing so context needs no second pass. */
  usage?: Raw | null
  thinkingLevel: string | null
  modifiedAt: number
  size: number
  /** Write time of the newest record that moves a turn (`turnWriteAt`), computed once per parse. */
  turnWriteAt?: number
  /** Per-entry revision for parsers that mutate an existing entry in place (Claude). */
  entryVersions?: number[]
}

function isRecord(value: unknown): value is Raw {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function cap(value: string, limit: number): { text: string; truncated: boolean } {
  if (value.length <= limit) return { text: value, truncated: false }
  return { text: `${value.slice(0, limit)}\n… [truncated ${value.length - limit} chars]`, truncated: true }
}

export function contentText(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  const chunks: string[] = []
  for (const part of content) {
    if (typeof part === "string") {
      chunks.push(part)
      continue
    }
    if (!isRecord(part)) continue
    if (part.type === "text" && typeof part.text === "string") chunks.push(part.text)
    else if (part.type === "image") chunks.push("[image]")
  }
  return chunks.join("\n")
}

function assistantParts(content: unknown): ViewerPart[] {
  if (!Array.isArray(content)) return []
  const parts: ViewerPart[] = []
  for (const raw of content) {
    if (!isRecord(raw) || typeof raw.type !== "string") continue
    if (raw.type === "text" && typeof raw.text === "string") {
      const capped = cap(raw.text, TEXT_CAP)
      parts.push({ type: "text", text: capped.text, truncated: capped.truncated || undefined })
    } else if (raw.type === "thinking" && typeof raw.thinking === "string") {
      const capped = cap(raw.thinking, THINKING_CAP)
      parts.push({ type: "thinking", text: capped.text, truncated: capped.truncated || undefined })
    } else if (raw.type === "toolCall") {
      let input = ""
      try {
        input = JSON.stringify(raw.arguments ?? {})
      } catch {
        input = String(raw.arguments ?? "")
      }
      const argumentsError = typeof raw.argumentsError === "string" ? raw.argumentsError : ""
      const capped = cap(argumentsError ? `argumentsError: ${argumentsError}\n${input}` : input, TOOL_INPUT_CAP)
      parts.push({
        type: "tool-call",
        toolCallId: typeof raw.id === "string" ? raw.id : undefined,
        toolName: typeof raw.name === "string" ? raw.name : "tool",
        input: capped.text,
        summary: argumentsError ? "malformed arguments" : toolSubject(capped.text),
        truncated: capped.truncated || undefined,
      })
    } else if (raw.type === "image") {
      parts.push({ type: "image", text: "[image]" })
    }
  }
  return parts
}

function argumentsErrorText(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined
  const lines: string[] = []
  for (const raw of content) {
    if (!isRecord(raw) || raw.type !== "toolCall" || typeof raw.argumentsError !== "string") continue
    const name = typeof raw.name === "string" ? raw.name : "tool"
    lines.push(`${name}: ${raw.argumentsError}`)
  }
  return lines.length ? cap(lines.join("\n"), RAW_CAP).text : undefined
}

export function firstLine(value: string, limit = 180): string {
  const line = value.replace(/\s+/g, " ").trim()
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line
}

function parseToolInput(input: string | undefined): Raw | null {
  if (!input) return null
  try {
    const value: unknown = JSON.parse(input)
    return isRecord(value) ? value : null
  } catch {
    return null
  }
}

const SUBJECT_KEYS = [
  "command",
  "description",
  "query",
  "pattern",
  "path",
  "file_path",
  "filePath",
  "url",
  "prompt",
  "name",
  "target",
] as const

export function toolSubject(input: string | undefined): string {
  const parsed = parseToolInput(input)
  if (!parsed) return ""
  for (const key of SUBJECT_KEYS) {
    const value = parsed[key]
    if (typeof value === "string" && value.trim()) return firstLine(value, 120)
  }
  const first = Object.values(parsed).find((value) => typeof value === "string" && value.trim())
  return typeof first === "string" ? firstLine(first, 120) : ""
}

function atOf(entry: Raw): number {
  const message = isRecord(entry.message) ? entry.message : null
  const raw = message?.timestamp ?? entry.timestamp
  if (typeof raw === "number") return raw
  if (typeof raw === "string") {
    const parsed = Date.parse(raw)
    return Number.isNaN(parsed) ? 0 : parsed
  }
  return 0
}

const fileMisses = new Map<string, number>()

export function pruneFileCaches(live: Set<string>): number {
  const files = new Set(cachedFiles())
  for (const file of fileMisses.keys()) {
    if (!files.has(file)) fileMisses.delete(file)
  }
  let dropped = 0
  for (const file of files) {
    if (live.has(file)) {
      fileMisses.delete(file)
    } else if (fileMisses.has(file)) {
      dropFileCache(file)
      dropped += 1
    } else {
      fileMisses.set(file, 1)
    }
  }
  return dropped
}

export function cachedFiles(): string[] {
  return [...new Set(retainedKeys("chunk:").map((key) => key.slice(key.indexOf(":", 6) + 1, key.indexOf("\0"))))]
}

export function dropFileCache(file: string): void {
  dropTranscript(file)
  fileMisses.delete(file)
}

export function chunkFields(chunk: Chunk<unknown>) {
  return {
    range: { ...chunk.range }, previousEnd: chunk.previousEnd,
    nominalStart: chunk.nominalStart, identity: chunk.identity,
    modifiedAt: chunk.mtimeMs, size: chunk.size,
    ...(chunk.skipped ? { skipped: { ...chunk.skipped } } : {}),
    ...(chunk.tailOpen !== undefined ? { unterminated: true } : {}),
  }
}

/** Follow the leaf in this chunk; return the first ancestor left of the chunk. */
export function piBranch(
  events: Raw[],
  seqById: Map<string, number>,
  anchor?: string | null,
): { branchIds: Set<string>; branchParent: string | null } {
  let id = anchor === undefined ? events.findLast((entry) => typeof entry.id === "string")?.id as string | undefined : anchor
  const branchIds = new Set<string>()
  while (id && !branchIds.has(id)) {
    const index = seqById.get(id)
    if (index === undefined) return { branchIds, branchParent: id }
    branchIds.add(id)
    const parent = events[index].parentId
    id = typeof parent === "string" ? parent : null
  }
  return { branchIds, branchParent: null }
}

interface PiState {
  raw: Raw[]
  positions?: number[]
  parsed?: ParsedFile
}

export function parseSessionFile(file: string, range?: TranscriptRange, options?: ReadOptions): ParsedFile {
  const chunk = readChunk<PiState>("pi", file, range,
    (positioned) => ({ raw: [], positions: positioned ? [] : undefined }),
    (state, record, source) => {
      state.raw.push(record)
      state.positions?.push(source.offset)
    },
    (state) => state.raw.length * 800,
    options,
  )
  const { state } = chunk
  const cached = state.parsed
  if (cached && cached.modifiedAt === chunk.mtimeMs && cached.size === chunk.size) {
    // The chunk clears `tailOpen` when a tail is finalised, and the file's size and write time then
    // stay the same, so a cached parse would report `unterminated: true` for ever and every discovery
    // poll would re-merge the file (XTRM-1225 review 6141790232). Derive the flag from the chunk this
    // read produced, and keep the corrected parse for the next call.
    const open = chunk.tailOpen !== undefined
    if ((cached.unterminated === true) === open) return cached
    if (open) {
      const reopened: ParsedFile = { ...cached, unterminated: true }
      state.parsed = reopened
      return reopened
    }
    const { unterminated: _finalised, ...rest } = cached
    const finalised: ParsedFile = rest
    state.parsed = finalised
    return finalised
  }
  const raw = state.raw
  let sessionName: string | null = cached?.sessionName ?? null
  let model: string | null = null
  let thinkingLevel: string | null = null
  let usage: Raw | null = null

  for (const entry of raw) {
    if (entry.type === "session_info" && typeof entry.name === "string") sessionName = entry.name
    else if (entry.type === "model_change" && typeof entry.modelId === "string") {
      model = typeof entry.provider === "string" ? `${entry.provider}/${entry.modelId}` : entry.modelId
    } else if (entry.type === "thinking_level_change" && typeof entry.thinkingLevel === "string") {
      thinkingLevel = entry.thinkingLevel
    }
    const message = entry.message
    if (isRecord(message) && message.role === "assistant" && isRecord(message.usage)) {
      usage = message.usage
    }
  }
  // Older sessions carry the model on the assistant message rather than a model_change entry.
  if (!model) {
    for (let index = raw.length - 1; index >= 0; index -= 1) {
      const message = raw[index].message
      if (isRecord(message) && message.role === "assistant" && typeof message.model === "string") {
        model = typeof message.provider === "string" ? `${message.provider}/${message.model}` : message.model
        break
      }
    }
  }

  const seqById = new Map<string, number>()
  raw.forEach((entry, index) => {
    if (typeof entry.id === "string") seqById.set(entry.id, index)
  })

  const parsed = {
    events: raw,
    positions: state.positions,
    ...chunkFields(chunk),
    seqById,
    ...piBranch(raw, seqById),
    sessionName: sessionName ?? (chunk.nominalStart && !range ? readSessionName(file) : null),
    model,
    usage,
    thinkingLevel,
    turnWriteAt: turnWriteAt(raw),
  }
  state.parsed = parsed
  return parsed
}

/** Latest session_info name in a file, without parsing the transcript. */
export function readSessionName(file: string): string | null {
  try {
    const stat = statOnce(file)
    const key = `name:${file}`
    const limit = Math.min(stat.size, 512 * 1024)
    const version = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`
    const cached = retained<{ version: string; name: string | null }>(key)
    if (cached?.version === version) return cached.name
    const fd = openSync(file, "r")
    let text = ""
    try {
      const buffer = Buffer.alloc(limit)
      const read = readSync(fd, buffer, 0, limit, 0)
      text = buffer.subarray(0, read).toString("utf8")
    } finally {
      closeSync(fd)
    }
    let name: string | null = null
    for (const line of text.split("\n")) {
      if (!line.includes('"session_info"')) continue
      try {
        const parsed: unknown = JSON.parse(line)
        if (isRecord(parsed) && parsed.type === "session_info" && typeof parsed.name === "string") {
          name = parsed.name
        }
      } catch {
        // ignore partial line
      }
    }
    retain(key, { version, name }, 128 + (name?.length ?? 0) * 2, file)
    return name
  } catch {
    return null
  }
}

/** How much of the file the header read may look at before it calls the header unread. */
const HEADER_BYTES = 512 * 1024

interface HeaderMemo {
  /** `dev:ino:size:mtimeMs`, the validation for a header with no complete first record. */
  version: string
  /** The first record's text, compared on every call; `null` when it does not end inside the bound. */
  first: string | null
  worktree: string | null
  partial: boolean
}

/**
 * The `session` header — the first record of the file — without parsing the transcript. The header
 * carries `cwd`, which is the activation's worktree; no window that starts past byte 0 holds it, so
 * the activation row reads it directly instead of reporting the worktree as unknown (XTRM-1225
 * review 6140428814, major). The memo is validated against the first record's own text on every
 * call, so a file whose header was rewritten in place is re-read even when its inode, size and write
 * time all look unchanged.
 */
export function readSessionHeader(file: string): { worktree: string | null; partial: boolean } {
  const key = `header:${file}`
  const limit = HEADER_BYTES
  try {
    const stat = statOnce(file)
    const version = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`
    const cached = retained<HeaderMemo>(key)
    // Validate the memo against the record it was built from, not against the file's metadata: the
    // file is append-only, so size and write time change on every turn while the header never moves,
    // and a per-poll re-read of the header would cost 512 KiB per activation per pass
    // (XTRM-1225 review 6140806903, item 4). A header that has no newline inside the bound cannot be
    // compared by content — there is no complete record to compare — so that one case keeps the
    // metadata check.
    if (cached && (cached.first !== null || cached.version === version)) {
      const first = readFirstRecord(file, Math.min(stat.size, limit))
      if (first === cached.first) return cached
    }
    const first = readFirstRecord(file, Math.min(stat.size, limit))
    let worktree: string | null = null
    if (first !== null || stat.size > 0) {
      const text = readPrefix(file, Math.min(stat.size, limit))
      for (const line of text.split("\n")) {
        if (!line.includes('"cwd"')) continue
        try {
          const parsed: unknown = JSON.parse(line)
          if (isRecord(parsed) && parsed.type === "session" && typeof parsed.cwd === "string") {
            worktree = parsed.cwd
            break
          }
        } catch {
          // a partial record inside the header limit is not the header
        }
      }
    }
    // The header record itself is longer than the bound: the worktree is not "absent", it is
    // unread, and a row that hides the difference shows a state that never happened
    // (XTRM-1225 review 6140806903, item 4).
    const partial = worktree === null && stat.size > limit
    const value: HeaderMemo = { version, first, worktree, partial }
    retain(key, value, 128 + (worktree?.length ?? 0) * 2 + (first?.length ?? 0) * 2, file)
    return value
  } catch {
    // Cache and charge the failure too, so a file that cannot be read is not re-read on every poll.
    const value: HeaderMemo = { version: "unreadable", first: null, worktree: null, partial: true }
    retain(key, value, 128, file)
    return value
  }
}

/** The first 512 KiB of a file, or all of it when shorter: the header record lives at the top. */
function readPrefix(file: string, limit: number): string {
  const fd = openSync(file, "r")
  try {
    const buffer = Buffer.alloc(limit)
    let read = 0
    while (read < limit) {
      const count = readSync(fd, buffer, read, limit - read, read)
      if (count <= 0) break
      read += count
    }
    return buffer.subarray(0, read).toString("utf8")
  } finally {
    closeSync(fd)
  }
}

/**
 * The file's first record, without reading further than its newline: the memo is validated against
 * this text, so the cost is one small read (a header is a few hundred bytes) rather than the bound.
 * `null` means no newline within the bound, so there is no complete first record to compare.
 */
function readFirstRecord(file: string, limit: number): string | null {
  const fd = openSync(file, "r")
  try {
    const block = Buffer.allocUnsafe(4096)
    let read = 0
    const parts: Buffer[] = []
    while (read < limit) {
      const want = Math.min(block.length, limit - read)
      const buffer = block.subarray(0, want)
      const count = readSync(fd, buffer, 0, want, read)
      if (count <= 0) break
      const newline = buffer.subarray(0, count).indexOf(10)
      if (newline >= 0) {
        parts.push(buffer.subarray(0, newline))
        return Buffer.concat(parts).toString("utf8")
      }
      parts.push(Buffer.from(buffer.subarray(0, count)))
      read += count
    }
    return null
  } finally {
    closeSync(fd)
  }
}

function jsonText(value: unknown): string {
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value, null, 2) ?? String(value)
  } catch {
    return String(value)
  }
}

function detailsText(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (isRecord(value) && Object.keys(value).length === 0) return undefined
  if (Array.isArray(value) && value.length === 0) return undefined
  if (typeof value === "string" && !value.trim()) return undefined
  const text = jsonText(value)
  return text ? cap(text, RAW_CAP).text : undefined
}

function durationText(ms: unknown): string | undefined {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return undefined
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`
}

function nestedCallsText(value: unknown): string | undefined {
  const calls = isRecord(value) && Array.isArray(value.calls) ? value.calls : Array.isArray(value) ? value : null
  if (!calls?.length) return undefined
  const lines = calls.map((call, index) => {
    if (!isRecord(call)) return `${index + 1}. ${String(call)}`
    const name = typeof call.name === "string" ? call.name : "call"
    const subject = toolSubject(jsonText(call.arguments ?? {}))
    const status = typeof call.status === "string" ? call.status : ""
    const duration = durationText(call.durationMs)
    const error = typeof call.error === "string" ? firstLine(call.error, 160) : ""
    return [`${index + 1}. ${name}`, subject && `· ${subject}`, status && `· ${status}`, duration && `· ${duration}`, error && `· ${error}`]
      .filter(Boolean)
      .join(" ")
  })
  return cap(lines.join("\n"), RAW_CAP).text
}

function toolResultDetail(message: Raw): string | undefined {
  const lines: string[] = []
  const duration = durationText(message.durationMs)
  if (duration) lines.push(`duration: ${duration}`)
  const nested = nestedCallsText(message.nestedCalls)
  if (nested) lines.push(`nested calls:\n${nested}`)
  const details = detailsText(message.details)
  if (details) lines.push(`details:\n${details}`)
  return lines.length ? cap(lines.join("\n"), RAW_CAP).text : undefined
}

function assistantDetail(message: Raw): string | undefined {
  const lines: string[] = []
  const duration = durationText(message.durationMs)
  if (duration) lines.push(`duration: ${duration}`)
  if (isRecord(message.usage)) lines.push(`usage: ${jsonText(message.usage)}`)
  if (typeof message.model === "string") {
    lines.push(`model: ${typeof message.provider === "string" ? `${message.provider}/` : ""}${message.model}`)
  }
  if (typeof message.responseId === "string") lines.push(`response: ${message.responseId}`)
  if (typeof message.responseModel === "string") lines.push(`response model: ${message.responseModel}`)
  if (typeof message.thinkingLevel === "string") lines.push(`thinking: ${message.thinkingLevel}`)
  if (typeof message.api === "string") lines.push(`api: ${message.api}`)
  return lines.length ? cap(lines.join("\n"), RAW_CAP).text : undefined
}

function customDataText(customType: string, data: unknown): string | undefined {
  if (data === undefined || data === null) return undefined
  if (customType === "xtrm-turn-summary" && isRecord(data)) {
    const bits: string[] = []
    if (typeof data.seconds === "number") bits.push(`${data.seconds}s`)
    if (typeof data.tokens === "number") bits.push(`${data.tokens.toLocaleString("en-US")} tokens`)
    if (bits.length) return `turn summary · ${bits.join(" · ")}`
  }
  if (customType === "codemode-store" && isRecord(data)) {
    const lines: string[] = []
    const set = isRecord(data.set) ? data.set : {}
    for (const [key, value] of Object.entries(set)) {
      const size = typeof value === "string" ? value.length : jsonText(value).length
      lines.push(`set ${key} (${size} chars)`)
    }
    const deleted = Array.isArray(data.delete) ? data.delete : []
    for (const key of deleted) lines.push(`delete ${String(key)}`)
    if (lines.length) return lines.join("\n")
  }
  return cap(jsonText(data), RAW_CAP).text
}

function metaDetail(entry: Raw): { kind: EventKind; summary: string; text?: string } {
  const type = typeof entry.type === "string" ? entry.type : "event"
  if (type === "session") {
    const cwd = typeof entry.cwd === "string" ? entry.cwd : ""
    return { kind: "meta", summary: `session start${cwd ? ` · ${cwd}` : ""}` }
  }
  if (type === "session_info") {
    return { kind: "meta", summary: `session named ${String(entry.name ?? "?")}` }
  }
  if (type === "model_change") {
    return { kind: "meta", summary: `model ${String(entry.provider ?? "")}/${String(entry.modelId ?? "")}` }
  }
  if (type === "thinking_level_change") {
    return { kind: "meta", summary: `thinking ${String(entry.thinkingLevel ?? "?")}` }
  }
  if (type === "context_edit") {
    return { kind: "meta", summary: `context edited · target ${String(entry.targetId ?? "?")}` }
  }
  if (type === "compaction") {
    const summary = typeof entry.summary === "string" ? entry.summary : ""
    const capped = cap(summary, 12_000)
    return {
      kind: "compaction",
      summary: `context compacted · ${firstLine(summary)}`,
      text: capped.text,
    }
  }
  if (type === "custom_message") {
    const text = contentText(entry.content)
    const details = detailsText(entry.details)
    const hidden = entry.display === false
    // Join the raw text and details first, then cap once: capping the text first would let
    // the outer slice consume the inner marker and misreport the omitted count (XTRM-1359).
    const joined = [text, details ? `details:\n${details}` : ""].filter(Boolean).join("\n\n")
    const body = cap(joined, TEXT_CAP).text
    return {
      kind: "notice",
      summary: `${hidden ? "hidden notice" : "notice"} · ${firstLine(text || details || "")}`,
      text: body || undefined,
    }
  }
  if (type === "custom") {
    const customType = typeof entry.customType === "string" ? entry.customType : "custom"
    return { kind: "meta", summary: `custom · ${customType}`, text: customDataText(customType, entry.data) }
  }
  return { kind: "meta", summary: type }
}

export interface NormalizeOptions {
  /** Bulk payloads do not need the capped raw JSON; detail requests do. */
  raw?: boolean
}

export function normalizeEvent(
  entry: Raw,
  agent: { id: string; name: string },
  seq: number,
  onBranch: boolean,
  options: NormalizeOptions = {},
): ViewerEvent {
  const at = atOf(entry)
  const base: Pick<ViewerEvent, "id" | "agentId" | "agentName" | "seq" | "at" | "onBranch" | "effect" | "overflow"> & {
    raw?: string
    rawMissing?: boolean
  } = {
    id: `${agent.id}:${seq}`,
    agentId: agent.id,
    agentName: agent.name,
    seq,
    at,
    onBranch,
    effect: entryEffect(entry),
  }
  if (entryOverflow(entry)) base.overflow = true
  if (options.raw !== false) {
    try {
      base.raw = cap(JSON.stringify(entry), RAW_CAP).text
    } catch (error) {
      // The record cannot yield its own source line. Say so: a "[object Object]" panel claims a raw
      // event exists, and an empty panel claims none was recorded. Both are wrong.
      base.rawMissing = true
      // Once per record: a re-read after eviction normalises it again, and a second line would
      // suggest a second loss (XTRM-1225 seconder round).
      warnOnce(`raw:${agent.id}#${seq}:pi`,
        `[threads] transcript detail unavailable for ${agent.id}#${seq}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const intercoms = intercomsFromEntry(entry, agent)
  const assistantMessage =
    entry.type === "message" && isRecord(entry.message) && entry.message.role === "assistant"
      ? entry.message
      : null
  const hasOtherToolCalls = assistantMessage
    ? assistantParts(assistantMessage.content).some(
        (part) => part.type === "tool-call" && !isIntercomTool(part.toolName),
      )
    : false
  const singleIntercom = intercoms.length === 1 && (!assistantMessage || !hasOtherToolCalls)
  // A user record can carry several peer envelopes (a teammate correction and its idle
  // notification arrive together): each is a card, never the raw text as an operator prompt.
  const receivedIntercoms = !assistantMessage && intercoms.length > 0
  if (singleIntercom || receivedIntercoms) {
    const cappedIntercoms = intercoms.map((meta) => {
      const body = cap(meta.body, INTERCOM_CAP)
      return { ...meta, body: body.text, truncated: body.truncated || undefined }
    })
    const intercom = cappedIntercoms[0]
    const summary =
      intercom.direction === "sent"
        ? `→ ${intercom.to} · ${intercom.summary ?? firstLine(intercom.body)}`
        : `← ${intercom.from} · ${intercom.summary ?? firstLine(intercom.body)}`
    return {
      ...base,
      kind: "intercom",
      role: typeof entry.type === "string" ? entry.type : "intercom",
      summary: cappedIntercoms.length > 1 ? `${summary} +${cappedIntercoms.length - 1}` : summary,
      intercom,
      ...(cappedIntercoms.length > 1 ? { intercoms: cappedIntercoms } : {}),
      truncated: cappedIntercoms.some((meta) => meta.truncated) || undefined,
      detail:
        intercom.direction === "sent"
          ? `intercom sent to ${intercom.to}`
          : `intercom received from ${intercom.from}`,
    }
  }

  if (entry.type !== "message" || !isRecord(entry.message)) {
    const detail = metaDetail(entry)
    return {
      ...base,
      kind: detail.kind,
      role: typeof entry.type === "string" ? entry.type : null,
      summary: detail.summary,
      text: detail.text,
      detail: detail.summary,
    }
  }

  const message = entry.message
  const role = typeof message.role === "string" ? message.role : null
  const stopReason = typeof message.stopReason === "string" ? message.stopReason : undefined

  if (role === "user") {
    const rawText = contentText(message.content)
    const skill = /^<skill\s+name="([^"]+)"/.exec(rawText.trim())
    if (skill) {
      return {
        ...base,
        kind: "meta",
        role,
        summary: `skill loaded · ${skill[1]}`,
        detail: "skill",
      }
    }
    // Pi records the operator prompt with its TUI marker; the marker is not user content.
    const text = rawText.replace(/^›\s+/, "")
    const capped = cap(text, TEXT_CAP)
    return {
      ...base,
      kind: "user",
      role,
      summary: firstLine(text),
      text: capped.text,
      truncated: capped.truncated || undefined,
      queued: entry._queued === true || undefined,
    }
  }

  if (role === "assistant") {
    const parts = assistantParts(message.content)
    const text = parts
      .filter((part) => part.type === "text")
      .map((part) => part.text ?? "")
      .join("\n")
    const calls = parts.filter((part) => part.type === "tool-call")
    const first = calls[0]
    const subject = first ? toolSubject(first.input) : ""
    const extra = calls.length > 1 ? ` +${calls.length - 1}` : ""
    const summary = first
      ? `${first.toolName ?? "tool"}${subject ? ` · ${subject}` : ""}${extra}`
      : firstLine(
          text ||
            parts.find((part) => part.type === "thinking")?.text ||
            (stopReason === "error" ? "failed · no reply" : "no reply"),
        )
    const cappedIntercoms = intercoms.map((meta) => {
      const capped = cap(meta.body, INTERCOM_CAP)
      return { ...meta, body: capped.text, truncated: capped.truncated || undefined }
    })
    const argumentsError = argumentsErrorText(message.content)
    return {
      ...base,
      kind: "assistant",
      role,
      summary,
      text: text || undefined,
      parts,
      stopReason,
      isError: argumentsError ? true : undefined,
      ...(cappedIntercoms.length ? { intercoms: cappedIntercoms } : {}),
      detail: stopReason ? `stopReason: ${stopReason}` : undefined,
      detailText:
        [argumentsError ? `argumentsError:\n${argumentsError}` : "", assistantDetail(message)].filter(Boolean).join("\n") ||
        undefined,
    }
  }

  if (role === "toolResult") {
    const output = contentText(message.content)
    const capped = cap(output, TOOL_OUTPUT_CAP)
    const toolName = typeof message.toolName === "string" ? message.toolName : "tool"
    if (isIntercomTool(toolName)) {
      return {
        ...base,
        kind: "meta",
        role,
        toolName,
        toolCallId: typeof message.toolCallId === "string" ? message.toolCallId : undefined,
        isError: message.isError === true,
        summary: `intercom · ${firstLine(output, 140) || (message.isError === true ? "failed" : "delivered")}`,
        output: capped.text,
        truncated: capped.truncated || undefined,
        detail: "intercom delivery",
        detailText: toolResultDetail(message),
      }
    }
    return {
      ...base,
      kind: "tool-result",
      role,
      toolName,
      toolCallId: typeof message.toolCallId === "string" ? message.toolCallId : undefined,
      isError: message.isError === true,
      summary: `${toolName} · ${firstLine(output, 140) || (message.isError === true ? "failed" : "done")}`,
      output: capped.text,
      truncated: capped.truncated || undefined,
      detailText: toolResultDetail(message),
    }
  }

  if (role === "bashExecution") {
    const command = typeof message.command === "string" ? message.command : ""
    const output = typeof message.output === "string" ? message.output : ""
    const capped = cap(output, TOOL_OUTPUT_CAP)
    const exitCode = typeof message.exitCode === "number" ? message.exitCode : null
    return {
      ...base,
      kind: "bash",
      role,
      toolName: "bash",
      isError: exitCode !== null && exitCode !== 0,
      summary: `! ${firstLine(command, 140)}${exitCode !== null && exitCode !== 0 ? ` · exit ${exitCode}` : ""}`,
      input: command,
      output: capped.text,
      text: command,
      truncated: capped.truncated || undefined,
    }
  }

  if (role === "system") {
    const text = contentText(message.content)
    const capped = cap(text, 2_000)
    const sections = isRecord(message.sections) ? message.sections : null
    const toolsAdded = Array.isArray(message.toolsAdded) ? message.toolsAdded : []
    const sectionText = sections
      ? Object.entries(sections)
          .map(([key, value]) => `${key}:\n${jsonText(value)}`)
          .join("\n\n")
      : ""
    const toolsText = toolsAdded.length
      ? `tools added:\n${toolsAdded
          .map((tool) =>
            isRecord(tool)
              ? `- ${String(tool.name ?? "tool")}${typeof tool.description === "string" ? `: ${firstLine(tool.description, 120)}` : ""}`
              : `- ${String(tool)}`,
          )
          .join("\n")}`
      : ""
    const extras = [sectionText, toolsText].filter(Boolean).join("\n\n")
    const snippet =
      firstLine(text) ||
      (sections && Object.keys(sections).length ? `sections: ${Object.keys(sections).join(", ")}` : "") ||
      (toolsAdded.length ? `${toolsAdded.length} tools added` : "")
    return {
      ...base,
      kind: "meta",
      role,
      summary: snippet ? `system · ${snippet}` : "system",
      text: [capped.text, extras ? cap(extras, RAW_CAP).text : ""].filter(Boolean).join("\n\n"),
    }
  }

  const fallback = firstLine(contentText(message.content))
  return {
    ...base,
    kind: "meta",
    role,
    summary: fallback ? `${role ?? "message"} · ${fallback}` : (role ?? "message"),
    text: contentText(message.content),
    detail: role ?? undefined,
  }
}

/** Tools whose open call means the agent waits for the operator, with the note shown for each. */
const ASK_TOOLS: Record<string, string> = { AskUserQuestion: "question", ExitPlanMode: "plan approval" }

/** No transcript write for this long while a turn is open reads as quiet, not idle. */
export const QUIET_MS = 15 * 60 * 1000

export interface AgentState {
  status: AgentStatus
  note: string | null
  /** The pending request the operator is asked to answer, shown read-only (attention only). */
  detail?: string
  operatorRequest?: QuestionRequest
}

function askText(name: string, args: unknown): string {
  if (!isRecord(args)) return ""
  if (name === "ExitPlanMode") return typeof args.plan === "string" ? cap(args.plan, 1_500).text : ""
  const questions = Array.isArray(args.questions) ? args.questions : []
  return cap(
    questions
      .map((entry) => (isRecord(entry) && typeof entry.question === "string" ? entry.question : ""))
      .filter(Boolean)
      .join("\n"),
    1_500,
  ).text
}

/** The first open AskUserQuestion or ExitPlanMode call of an assistant tool-use message. */
function pendingAsk(message: Raw): AgentState | null {
  const content = Array.isArray(message.content) ? message.content : []
  for (const part of content) {
    if (!isRecord(part) || part.type !== "toolCall" || typeof part.name !== "string") continue
    const note = ASK_TOOLS[part.name]
    if (!note) continue
    const detail = askText(part.name, part.arguments)
    const request = part.name === "AskUserQuestion" ? questionRequest(part.id, part.arguments) : null
    return { status: "attention", note, ...(detail ? { detail } : {}), ...(request ? { operatorRequest: request } : {}) }
  }
  return null
}

/**
 * Pi custom messages that wake the agent, so each starts a turn. Measured over 30 days of
 * real sessions: these types got an assistant reply within 60 s in 2,594 of 2,605 cases;
 * `skill_suggestion` and `substrate_suggestion` did not and stay without effect.
 */
const WAKE_CUSTOM_TYPES = new Set(["intercom_message", "task_notification", "monitor_event", "specialist_settled", "specialist_ask"])

function hasToolCall(message: Raw): boolean {
  return Array.isArray(message.content) && message.content.some((part) => isRecord(part) && part.type === "toolCall")
}

/**
 * The one classification of a record for the turn state model (src/lib/turn-state.ts). Pi
 * entries are read as written; Claude records arrive converted to the same shape with flags
 * (`_sidechain`, `_interrupt`, `_wake`, `_local`) set by server/claude.ts.
 */
export function entryEffect(entry: Raw): TurnEffect {
  if (entry._sidechain === true) return "none"
  if (entry._interrupt === true) return "abort"
  if (entry._wake === true) return "open"
  if (entry.type === "compaction") return "compact"
  if (entry.type === "custom_message") return WAKE_CUSTOM_TYPES.has(String(entry.customType)) ? "open" : "none"
  if (entry.type !== "message" || !isRecord(entry.message)) return "none"
  const message = entry.message
  switch (message.role) {
    case "user":
      // A local command (`/model` with its output) never reaches the model.
      return entry._local === true ? "none" : "open"
    case "toolResult":
      return "step"
    case "assistant":
      if (message.stopReason === "error") return "fail"
      if (message.stopReason === "aborted") return "abort"
      // Claude writes `stop_sequence` on many tool_use blocks: the call decides, not the reason.
      return message.stopReason === "toolUse" || hasToolCall(message) ? "step" : "reply"
    default:
      // bashExecution (`!ls`), system and other roles: run in the pane, never by the model.
      return "none"
  }
}

/** A failed assistant record whose error is a context overflow, which a compaction resumes. */
export function entryOverflow(entry: Raw): boolean {
  const message = isRecord(entry.message) ? entry.message : null
  if (!message || message.role !== "assistant" || message.stopReason !== "error") return false
  const error = typeof message.errorMessage === "string" ? message.errorMessage : ""
  return isContextOverflow(`${error} ${contentText(message.content)}`)
}

/** Write time of a record: Pi and Claude stamp each record when it is appended. */
function writeAtOf(entry: Raw): number {
  const raw = entry.timestamp
  if (typeof raw === "number") return raw
  if (typeof raw === "string") {
    const parsed = Date.parse(raw)
    if (!Number.isNaN(parsed)) return parsed
  }
  return atOf(entry)
}

/**
 * Write time of the newest record that moves a turn, from the records themselves, so a fresh
 * parse and an incremental parse agree. A record cannot be written before the records above
 * it, so its write time is the newest timestamp up to it: Claude stamps a compaction summary
 * and a typed command with an earlier time than their write (e9rd line 8101). Zero when no
 * record moves a turn.
 */
export function turnWriteAt(events: Raw[]): number {
  let clock = 0
  let at = 0
  for (const entry of events) {
    const time = writeAtOf(entry)
    if (time > clock) clock = time
    if (entryEffect(entry) !== "none") at = clock
  }
  return at
}

/**
 * `turnWriteAt`, never later than the file time: nothing was written after the file's last
 * write, so a record stamped in the future (a clock skew) cannot hold off quiet.
 */
export function lastWriteAt(parsed: ParsedFile): number {
  const at = parsed.turnWriteAt ?? turnWriteAt(parsed.events)
  return parsed.modifiedAt > 0 ? Math.min(at, parsed.modifiedAt) : at
}

/**
 * Agent status from the turn state model. The state comes from the records alone; the write
 * time of the newest record that moves a turn separates a long silence (quiet, idle) from a
 * recent one, so bookkeeping writes (titles, modes, model changes) do not reset it.
 */
export function statusOf(parsed: ParsedFile, now = Date.now()): AgentState {
  const { state, last } = resolveTurnState(parsed.events, entryEffect, entryOverflow)
  const age = now - (lastWriteAt(parsed) || parsed.modifiedAt)
  switch (state.phase) {
    case "none":
      return { status: "idle", note: "no messages" }
    case "failed":
      return { status: "error", note: "last turn failed" }
    case "aborted":
      if (last?._interrupt === true) return { status: "idle", note: "turn interrupted" }
      return age > QUIET_MS ? { status: "idle", note: "quiet for 15m" } : { status: "idle", note: "turn aborted" }
    case "settled":
      return age > QUIET_MS ? { status: "idle", note: "quiet for 15m" } : { status: "waiting", note: "awaiting input" }
    case "open": {
      const message = last && isRecord(last.message) && last.message.role === "assistant" ? last.message : null
      // A question or a plan waits for the operator however long it has been open.
      const ask = message ? pendingAsk(message) : null
      if (ask) return ask
      // An open turn with no write for 15 minutes is a long tool or a stuck agent.
      if (age > QUIET_MS) return { status: "quiet", note: `no output for ${Math.floor(age / 60_000)}m` }
      if (state.compacting) return { status: "working", note: "compacting context" }
      return { status: "working", note: message ? "running tools" : "turn in progress" }
    }
  }
}

export function sessionIdFromFile(file: string): string | null {
  const name = basename(file, ".jsonl")
  const index = name.indexOf("_")
  return index === -1 ? name : name.slice(index + 1)
}

