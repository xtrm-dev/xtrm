import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { claudePermissionChoices, piPermissionChoices, type PermissionAction, type PermissionOption, type PermissionRequest } from "../src/shared/operator-request.ts"

import { agentInstanceKey, type AgentInstance } from "../src/shared/agent-key.ts"
import type { AgentProvider, ViewerAgent } from "../src/shared/types.ts"
import { tmuxArgs, TMUX_SOCKET } from "./tmux.ts"
import { bumpSpawn } from "./telemetry.ts"

/**
 * Permission prompts never reach the transcript: while one is open the agent reads as
 * `working · running tools`. This module reads the visible pane with `tmux capture-pane -p`
 * (operator ruling on XTRM-1026, 2026-11-25: read-only, no attach, no keys) and recognises
 * the prompts of Claude Code and of the Pi permission gate.
 *
 * Bounds: only an agent that is `working` or `quiet` and has written nothing for
 * `CAPTURE_AFTER_MS` (half a second) is read; reads run in the background (never on the request
 * path), one pane at most once per `CAPTURE_EVERY_MS` (four fifths of a second), at most four at
 * once; only the last 60 lines of the visible screen are matched; the prompt text sent to the
 * browser is capped; reads of panes that are gone are dropped. The two constants are the
 * operator's promise (XTRM-1192) and a test pins them with literals, so this prose names them
 * rather than repeating numbers that can drift.
 *
 * Two drivers share those bounds (XTRM-1142). With nobody watching, a discovery pass reads the
 * candidates it finds and reports the result one pass later. While someone watches, the pane
 * watch (`watchPanePrompts`) owns the reads: it asks tmux which screens moved, reads only those,
 * and wakes discovery when the prompt it holds differs from the one the sidebar shows, so a dialog
 * reaches the browser in about one watch tick instead of two discovery intervals.
 */

export interface PanePrompt {
  /** Short tool label for the status note, e.g. `Bash`. */
  tool: string
  /** The prompt block as the operator sees it, without borders, capped. */
  text: string
  request: PermissionRequest
  /** Server-only choice digits, obtained from the options after the question. */
  nativeKeys?: Partial<Record<PermissionAction, string>>
}

const SCREEN_LINES = 60
/** The prompt must sit in the bottom part of the screen, where an open dialog is drawn. */
const PROMPT_WINDOW = 30
const TEXT_CAP = 1_500
export const CAPTURE_AFTER_MS = 500
export const CAPTURE_EVERY_MS = 800

/** A rule or box edge: three or more line glyphs at the start, an optional label after. */
const BORDER = /^\s*[─━═╭╮╰╯┌┐└┘╌┄]{3,}/
const BOX_EDGE = /^\s*[│┃|]\s?|\s?[│┃|]\s*$/g

/** Strips up to three levels of box edges (a dialog box can nest a diff box) and trailing space. */
function clean(line: string): string {
  let out = line
  for (let level = 0; level < 3; level += 1) {
    const next = out.replace(BOX_EDGE, "")
    if (next === out) break
    out = next
  }
  return out.replace(/\s+$/, "")
}

/** The block's text lines, rules dropped and common indentation removed. The observation caps its display separately. */
function capText(lines: string[]): string {
  const kept = lines.filter((line) => line.trim() && !BORDER.test(line))
  const indent = Math.min(...kept.map((line) => line.length - line.trimStart().length))
  const text = kept.map((line) => line.slice(indent)).join("\n")
  return text
}

function observedPrompt(tool: string, lines: string[], options: PermissionOption[], clipped = false, nativeKeys?: Partial<Record<PermissionAction, string>>): PanePrompt {
  const full = capText(lines)
  const truncated = clipped || full.length > TEXT_CAP || /(?:^|\n)\s*…\s*(?:\n|$)/.test(full)
  // Include all observed text (before the display cap) and actual options. Selection markers
  // may change the fingerprint; a fresh review is safer than accepting a different dialog.
  const id = createHash("sha256").update(JSON.stringify([tool, full, options, truncated, nativeKeys])).digest("hex")
  return { tool, text: full.length > TEXT_CAP ? `${full.slice(0, TEXT_CAP)}\n…` : full,
    request: { kind: "permission", id, tool, options, truncated }, nativeKeys }
}

const CLAUDE_ASK = /^\s*Do you want to (?:proceed|make this edit|create|allow|run|fetch|use|overwrite|delete|write)\b.*\?\s*$/
const CLAUDE_YES = /^\s*(?:[❯›>]\s*)?1\.\s+Yes\b/
const CLAUDE_OPTION = /^\s*(?:[❯›>]\s*)?\d\.\s+\S/

const CLAUDE_TOOLS: Array<[RegExp, string]> = [
  [/^Bash command\b/, "Bash"],
  [/^Edit file\b/, "Edit"],
  [/^Create file\b/, "Write"],
  [/^Overwrite file\b/, "Write"],
  [/^Read file\b/, "Read"],
  [/^Fetch\b/, "WebFetch"],
  [/^Web Search\b/, "WebSearch"],
  [/^Tool use\b/, "MCP tool"],
]

function claudeTool(title: string): string {
  for (const [pattern, tool] of CLAUDE_TOOLS) if (pattern.test(title)) return tool
  return title.length > 40 ? `${title.slice(0, 39)}…` : title
}

/** Claude Code: a dialog with a title, the request, `Do you want to …?` and numbered options. */
function claudePrompt(lines: string[]): PanePrompt | null {
  const from = Math.max(0, lines.length - PROMPT_WINDOW)
  for (let index = lines.length - 1; index >= from; index -= 1) {
    if (!CLAUDE_ASK.test(lines[index])) continue
    const options = lines.slice(index + 1, index + 5)
    if (!options.some((line) => CLAUDE_YES.test(line))) return null
    let end = index + 1
    while (end < lines.length && end < index + 6 && CLAUDE_OPTION.test(lines[end])) end += 1
    // The block starts at a known dialog title within 20 lines above the ask, else after the
    // nearest rule above it (a diff or a nested box can sit between the title and the ask).
    const top = Math.max(0, index - 20)
    let start = -1
    for (let line = index - 1; line >= top; line -= 1) {
      if (CLAUDE_TOOLS.some(([pattern]) => pattern.test(lines[line].trim()))) {
        start = line
        break
      }
    }
    if (start < 0) {
      start = index
      while (start > top && !BORDER.test(lines[start - 1])) start -= 1
    }
    const block = lines.slice(start, end)
    const title = block.find((line) => line.trim() && !BORDER.test(line))?.trim() ?? "permission"
    const choices = claudePermissionChoices(capText(lines.slice(index + 1, end)))
    return observedPrompt(claudeTool(title), block, choices.map(({ action, label }) => ({ action, label })), end === lines.length,
      Object.fromEntries(choices.map(({ action, key }) => [action, key])))
  }
  return null
}

const PI_ASK = /^\s*Allow execution\?\s*$/
/** Matched on the lines after the question joined by a space: Pi wraps the key hint in a narrow pane. */
const PI_KEYS = /y\/enter:\s+allow/
const PI_TITLE = /^\s*Dangerous Command Detected\s*$/
const PI_HINT_START = /^\s*↑\/↓ or j\/k:/

/** Pi permission gate (@aliou/pi-guardrails): a red-bordered block ending in `Allow execution?`. */
function piPrompt(lines: string[]): PanePrompt | null {
  const from = Math.max(0, lines.length - PROMPT_WINDOW)
  for (let index = lines.length - 1; index >= from; index -= 1) {
    if (!PI_ASK.test(lines[index])) continue
    // The key hint is the first text under the question and the dialog's closing rule follows it.
    // Requiring both, and the opening rule above the title, keeps prose that quotes the dialog out.
    const after = lines.slice(index + 1, index + 7)
    const first = after.findIndex((line) => line.trim())
    if (first < 0 || !PI_HINT_START.test(after[first])) return null
    // The closing rule may sit below the captured screen; then the hint runs to the last line.
    const ruled = after.findIndex((line, at) => at > first && BORDER.test(line))
    const clippedBottom = ruled < 0 && index + after.length >= lines.length - 1
    if (ruled < 0 && !clippedBottom) return null
    const close = ruled < 0 ? after.length : ruled
    const hint = after
      .slice(first, close)
      .map((line) => line.trim())
      .join(" ")
    if (!PI_KEYS.test(hint)) return null
    // The command viewport is 12 rows (pi-guardrails COMMAND_VIEWPORT_LINES), so the title sits
    // well inside the prompt window even when the reason and the rows wrap in a narrow pane.
    let start = index
    while (start > 0 && index - start < PROMPT_WINDOW && !PI_TITLE.test(lines[start])) start -= 1
    // The opening rule may sit above the captured screen when the title is its first line.
    if (!PI_TITLE.test(lines[start]) || (start > 0 && !BORDER.test(lines[start - 1]))) return null
    return observedPrompt("Bash", lines.slice(start, index + 1), piPermissionChoices(hint), clippedBottom)
  }
  return null
}

/** Recognises an open permission prompt on a captured pane screen. Pure; tested on fixtures. */
export function detectPermissionPrompt(screen: string, provider: AgentProvider): PanePrompt | null {
  const lines = screen.split("\n").slice(-SCREEN_LINES).map(clean)
  return provider === "claude" ? claudePrompt(lines) : piPrompt(lines)
}

export type CapturePane = (paneId: string, socket?: string) => Promise<string | null>

/**
 * `tmux capture-pane -p` of the visible screen: a read, never an attach, never a key. Async, so
 * a slow tmux never blocks the request that discovers agents.
 */
export const capturePane: CapturePane = (paneId, socket) =>
  new Promise((resolve) => {
    bumpSpawn("tmux capture-pane")
    execFile(
      "tmux",
      tmuxArgs(["capture-pane", "-p", "-J", "-t", paneId], socket),
      { encoding: "utf8", timeout: 1_000, maxBuffer: 1024 * 1024 },
      (error, stdout) => resolve(error ? null : stdout),
    )
  })

/** At most this many pane reads run at once, across all requests. */
export const MAX_READS_IN_FLIGHT = 4

interface PaneRead {
  at: number
  prompt: PanePrompt | null
}

const lastRead = new Map<string, PaneRead>()
const inFlight = new Map<string, Promise<void>>()
/**
 * Reads are asynchronous, and the pane can change while one runs. `epoch` invalidates every
 * read started before a reset; `generations` invalidates the reads of one pane that became
 * waiting, fresh, or gone. A result from an older read must never repopulate the cache.
 */
let epoch = 0
const generations = new Map<string, number>()

/**
 * How many pane reads this process has spawned. The prompt-detection budget (XTRM-1259 ruling 3)
 * is stated against spawns, so the gate needs a counter rather than a wall-clock guess.
 */
let spawns = 0

export function paneCaptureSpawns(): number {
  return spawns
}

function invalidateRead(key: string): void {
  if (inFlight.has(key)) generations.set(key, (generations.get(key) ?? 0) + 1)
  lastRead.delete(key)
}

/** Forget the cache and wait for nothing (tests). */
export function resetPaneReads(): void {
  epoch += 1
  generations.clear()
  lastRead.clear()
  inFlight.clear()
}

/** Resolves when every pane read started so far has finished (tests). */
export async function settlePaneReads(): Promise<void> {
  await Promise.all(Array.from(inFlight.values()))
}

/** Drops cached reads of panes that no longer hold an agent; called once per discovery. */
export function prunePaneReads(live: ReadonlySet<string>): void {
  for (const key of new Set([...lastRead.keys(), ...inFlight.keys()])) {
    if (!live.has(key)) {
      invalidateRead(key)
    }
  }
}

/** Statuses during which a permission prompt can be open: a turn that runs or went quiet. */
const READ_WHILE = new Set<ViewerAgent["status"]>(["working", "quiet"])

/** A pane whose attention is the permission dialog itself: its own screen change can clear it. */
function paneAttention(agent: Pick<ViewerAgent, "status" | "statusNote">): boolean {
  return agent.status === "attention" && String(agent.statusNote ?? "").startsWith("permission:")
}

/**
 * Starts the background read of one pane, whatever its status: the caller owns the policy that
 * decides a read is worth spawning (the discovery pass's silence rule, or the pane watch's moved
 * screen). Four reads at most run at once; a pane with a read in flight is never read twice.
 */
function startRead(
  agent: AgentInstance & Pick<ViewerAgent, "provider" | "tmuxServer">,
  now: number,
  capture: CapturePane,
): void {
  const key = agentInstanceKey(agent)
  if (inFlight.has(key) || inFlight.size >= MAX_READS_IN_FLIGHT) return
  const readEpoch = epoch
  const readGeneration = generations.get(key) ?? 0
  spawns += 1
  const read = capture(agent.paneId, agent.tmuxServer)
    .catch(() => null)
    .then((screen) => {
      if (readEpoch !== epoch) return
      if ((generations.get(key) ?? 0) !== readGeneration) return
      // A failed capture (timeout, tmux error, gone pane) must not poison the cache at a later clock
      // second: while a dialog waits the activity clock is frozen, so a cached null would suppress
      // every retry. Leave the previous read untouched and let the next tick try again.
      if (screen === null) return
      lastRead.set(key, {
        at: now,
        prompt: detectPermissionPrompt(screen, agent.provider),
      })
    })
    .finally(() => {
      if (inFlight.get(key) === read) {
        inFlight.delete(key)
        generations.delete(key)
      }
    })
  inFlight.set(key, read)
}

/**
 * True while the pane watch owns the reads, so a discovery pass only reports what the watch
 * found instead of spawning reads of its own (XTRM-1142 gate 3).
 */
let watchOwnsReads = false

export function setPaneWatchOwnsReads(owns: boolean): void {
  watchOwnsReads = owns
}

/**
 * The permission prompt open on an agent's pane, from the last read, or null. The pane is read
 * in the background, never on the caller's path: only for a working or quiet agent that has been
 * silent for `CAPTURE_AFTER_MS`, at most once per `CAPTURE_EVERY_MS` per pane, and with at most
 * four reads in flight. Without `refresh` the caller owns the reads (the pane watch) and this
 * only reports the last one; a pass that owns the reads reports a prompt one discovery later.
 */
export function panePrompt(
  agent: AgentInstance & Pick<ViewerAgent, "provider" | "status" | "modifiedAt" | "tmuxServer">,
  now = Date.now(),
  capture: CapturePane = capturePane,
  refresh = true,
): PanePrompt | null {
  const key = agentInstanceKey(agent)
  const cached = lastRead.get(key)
  // Only a live turn can hold a dialog. A settled agent keeps its cached screen for one more poll
  // otherwise, and the permission card outlives the prompt it came from (XTRM-1140 review round 4).
  if (!READ_WHILE.has(agent.status) && agent.status !== "attention") {
    invalidateRead(key)
    return null
  }
  if (now - agent.modifiedAt < CAPTURE_AFTER_MS) {
    if (refresh) invalidateRead(key)
    return cached?.prompt ?? null
  }
  if (refresh && (!cached || now - cached.at >= CAPTURE_EVERY_MS)) startRead(agent, now, capture)
  return cached?.prompt ?? null
}

/** `tmux`'s own clock per pane: the second any output last reached its screen. */
export type PaneActivity = (socket: string) => Promise<Map<string, number>>

/**
 * The last time each pane's window was written to, in epoch seconds. tmux 3.6a leaves
 * `#{pane_activity}` empty, so the clock is the pane's window: panes that share one window are read
 * together, which costs at most one extra read per pane in the rare window that runs two agents.
 * A pane missing from the map has no clock and falls back to the interval.
 */
export const paneActivitySeconds: PaneActivity = (socket) => {
  // Counted: the clock read is one external process per tick per socket.
  bumpSpawn("tmux list-panes")
  return new Promise((resolve) => {
    execFile(
      "tmux",
      tmuxArgs(["list-panes", "-a", "-F", "#{pane_id} #{window_activity}"], socket),
      { encoding: "utf8", timeout: 1_000, maxBuffer: 256 * 1024 },
      (error, stdout) => {
        if (error) {
          resolve(new Map())
          return
        }
        const clock = new Map<string, number>()
        for (const line of stdout.split("\n")) {
          const [paneId, at] = line.trim().split(/\s+/)
          const seconds = Number(at)
          if (paneId && Number.isFinite(seconds) && seconds > 0) clock.set(paneId, seconds)
        }
        resolve(clock)
      },
    )
  })
}

/**
 * A watched pane is re-read at least this often when its activity clock is unavailable or it shows
 * a dialog. It equals the discovery interval, so such a pane costs no more reads than the pass that
 * read it before the watch existed.
 */
export const PANE_RESCAN_MS = 2_000

/**
 * The pane watch (XTRM-1142 gate 3): asks tmux which screens moved, reads only those panes, and
 * answers whether the prompts it holds disagree with the ones the sidebar shows. One `list-panes`
 * per socket is the whole cost of a tick with no output; an open dialog that is not redrawn costs
 * nothing, and answering it repaints the screen, which clears it. Returns true when discovery must
 * run to publish what changed.
 */
type WatchedAgent = AgentInstance & Pick<ViewerAgent, "provider" | "status" | "statusNote" | "modifiedAt" | "tmuxServer" | "operatorRequest">

export async function watchPanePrompts(
  agents: ReadonlyArray<WatchedAgent>,
  now = Date.now(),
  capture: CapturePane = capturePane,
  activity: PaneActivity = paneActivitySeconds,
): Promise<boolean> {
  const watched: WatchedAgent[] = []
  for (const agent of agents) {
    if (READ_WHILE.has(agent.status) || paneAttention(agent)) watched.push(agent)
    else invalidateRead(agentInstanceKey(agent))
  }
  if (!watched.length) return false
  const sockets = [...new Set(watched.map((agent) => agent.tmuxServer ?? TMUX_SOCKET))]
  const clocks = new Map<string, Map<string, number>>()
  await Promise.all(
    sockets.map(async (socket) => {
      clocks.set(socket, await activity(socket).catch(() => new Map<string, number>()))
    }),
  )
  for (const agent of watched) {
    const key = agentInstanceKey(agent)
    if (READ_WHILE.has(agent.status) && now - agent.modifiedAt < CAPTURE_AFTER_MS) continue
    const moved = clocks.get(agent.tmuxServer ?? TMUX_SOCKET)?.get(agent.paneId)
    const cached = lastRead.get(key)
    const readSecond = cached === undefined ? null : Math.floor(cached.at / 1_000)
    // The clock has one second of resolution, so `moved >= readSecond` covers both a repaint since
    // the read and a repaint that shared the read's second. Reading again raises `readSecond` to the
    // new read's second, so an idle pane stops costing reads within one second of its last output.
    const movedSinceRead = moved !== undefined && readSecond !== null && moved >= readSecond
    const rescan = !cached || now - cached.at >= PANE_RESCAN_MS
    if (!(cached === undefined || (moved === undefined ? rescan : movedSinceRead))) continue
    startRead(agent, now, capture)
  }
  await settlePaneReads()
  const at = Date.now()
  return watched.some((agent) => {
    const prompt = panePrompt(agent, at, capture, false)
    return (prompt !== null) !== paneAttention(agent) ||
      (prompt !== null && agent.operatorRequest?.kind === "permission" && prompt.request.id !== agent.operatorRequest.id)
  })
}

/** Applies an open permission prompt to a discovered agent: `attention · permission: <tool>`. */
export function withPaneAttention(agent: ViewerAgent, now = Date.now(), capture: CapturePane = capturePane): ViewerAgent {
  const prompt = panePrompt(agent, now, capture, !watchOwnsReads)
  if (!prompt) return agent
  return { ...agent, status: "attention", statusNote: `permission: ${prompt.tool}`, statusDetail: prompt.text, operatorRequest: prompt.request }
}
