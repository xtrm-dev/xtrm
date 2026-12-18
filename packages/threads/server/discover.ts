import { execFile, execFileSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs"
import { homedir, hostname } from "node:os"
import { basename, join } from "node:path"

import type { ParentPane, ViewerAgent, ViewerSession } from "../src/shared/types.ts"
import { agentInstanceKey, agentKey, paneOnServer } from "../src/shared/agent-key.ts"
import { contextUsageFrom } from "../src/lib/context-usage.ts"
import { piContextWindow } from "./model-windows.ts"
import {
  claudeAgentName,
  claudeStatusOf,
  configDirOf,
  parseClaudeFile,
  readClaudeRegistry,
  readProcStart,
  resolveClaudeTranscripts,
  transcriptSessionId,
  type ClaudePaneQuery,
  type ClaudeTranscript,
} from "./claude.ts"
import { githubRepoOf, repoNameOf } from "./repo.ts"
import { timed } from "./transcripts.ts"
import { bumpSpawn } from "./telemetry.ts"
import { refreshSpecialists } from "./specialists.ts"
import { applyIssuePresence } from "./issue-presence.ts"
import { applyHostStatus, finalizeHostStatus } from "./specialists-control.ts"
import { listOnce, statOnce, withStatPass } from "./stat-pass.ts"
import { prunePaneReads, withPaneAttention } from "./attention.ts"
import { lastWriteAt, parseSessionFile, readSessionName, sessionIdFromFile, statusOf, type AgentState } from "./session.ts"
import { TMUX_SOCKET, TMUX_SOCKETS, tmuxArgs } from "./tmux.ts"

const HOME = homedir()
const SESSIONS_ROOT = join(HOME, ".pi", "agent", "sessions")
export const LOCAL_HOST_ID = process.env.PI_VIEWER_HOST_ID?.trim() || hostname()

export interface TmuxPane {
  session: string
  windowIndex: number
  windowId: string
  windowName: string
  paneIndex: number
  paneId: string
  panePid: number
  command: string
  cwd: string
  title: string
  role: string | null
  serverPid: string
  socketPath: string
  defaultSocket: boolean
  /** Read-only identity (XTRM-1160): @agent_worktree and @agent_branch, null when unset. */
  worktree: string | null
  branch: string | null
  /**
   * Dispatch identity (XTRM-1181, design note docs/design/xtrm-1181-agent-graph.md §2): the pane that
   * launched this one, the launcher's holder name, this pane's holder name and its issue. Null when unset.
   */
  parentPane: string | null
  dispatcher: string | null
  holder: string | null
  issue: string | null
}

interface Proc {
  pid: number
  ppid: number
  comm: string
  args: string
  depth: number
}

function run(command: string, args: string[]): string | null {
  bumpSpawn(`${command} ${args[0] ?? ""}`.trim())
  try {
    return execFileSync(command, args, {
      encoding: "utf8",
      timeout: 5_000,
      maxBuffer: 16 * 1024 * 1024,
    })
  } catch {
    return null
  }
}

function runAsync(command: string, args: string[]): Promise<string | null> {
  bumpSpawn(`${command} ${args[0] ?? ""}`.trim())
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { encoding: "utf8", timeout: 5_000, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => resolve(error ? null : stdout),
    )
  })
}

const TMUX_FORMAT = [
  "#{session_name}",
  "#{window_index}",
  "#{window_id}",
  "#{window_name}",
  "#{pane_index}",
  "#{pane_id}",
  "#{pane_pid}",
  "#{pane_current_command}",
  "#{pane_current_path}",
  "#{pane_title}",
  "#{@agent_role}",
  "#{pid}",
  "#{socket_path}",
  "#{@agent_worktree}",
  "#{@agent_branch}",
  "#{@agent_parent_pane}",
  "#{@agent_dispatcher}",
  "#{@agent_holder}",
  "#{@agent_issue}",
].join("\t")
const LIST_PANES = ["list-panes", "-a", "-F", TMUX_FORMAT]
const PS_ARGS = ["-eo", "pid=,ppid=,comm=,args="]

/**
 * The process table without a subprocess (XTRM-1142 predicate 1). `ps -eo pid=,ppid=,comm=,args=` costs about
 * 20 ms of CPU per call, and discovery made that call every interval: measured on the 15-pane bench it was the
 * largest single item of the warm budget. Reading `/proc` directly costs a few milliseconds of this process's
 * own time instead, and returns the same text `parseProcessTable` already parses, so the parser and its tests
 * keep their shape.
 */
function psTextFromProc(): string | null {
  // The subprocess form stays available behind a switch: it is the reference the /proc reader is
  // measured against, and a host where /proc is unavailable needs the fallback anyway.
  if (process.env.THREADS_PS_TABLE === "1") return null
  const lines: string[] = []
  let entries: string[]
  try {
    entries = readdirSync("/proc")
  } catch {
    return null
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue
    try {
      // `comm` can contain spaces and parentheses, so the state field is found from the right.
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8")
      const close = stat.lastIndexOf(")")
      if (close < 0) continue
      const comm = stat.slice(stat.indexOf("(") + 1, close)
      const fields = stat.slice(close + 2).split(" ")
      const ppid = Number(fields[1])
      if (!Number.isFinite(ppid)) continue
      const args = readFileSync(`/proc/${entry}/cmdline`, "utf8").split("\0").filter(Boolean).join(" ")
      lines.push(`${entry} ${ppid} ${comm} ${args}`.trim())
    } catch {
      // A process that exited while the table was read simply has no row, which is what `ps` would omit too.
    }
  }
  return lines.join("\n")
}

/**
 * The no-server message names the socket the viewer asked, so a wrong socket is diagnosable from the page
 * (XTRM-1162 item 2): PI_VIEWER_TMUX_SOCKET, else the default path (server/tmux.ts).
 */
export function noTmuxMessage(socket: string = TMUX_SOCKET): string {
  return `tmux is not running on ${socket} (set PI_VIEWER_TMUX_SOCKET to read another server)`
}

export function parseTmuxPanes(output: string | null, socket: string = TMUX_SOCKET): { panes: TmuxPane[]; error?: string } {
  if (output === null) return { panes: [], error: noTmuxMessage(socket) }
  const panes: TmuxPane[] = []
  for (const line of output.split("\n")) {
    if (!line.trim()) continue
    const [session, windowIndex, windowId, windowName, paneIndex, paneId, panePid, command, cwd, title, role, serverPid, socketPath, worktree, branch, parentPane, dispatcher, holder, issue] =
      line.split("\t")
    if (!session || !paneId) continue
    panes.push({
      session,
      windowIndex: Number(windowIndex) || 0,
      windowId,
      windowName: windowName ?? "",
      paneIndex: Number(paneIndex) || 0,
      paneId,
      panePid: Number(panePid) || 0,
      command: command ?? "",
      cwd: cwd ?? "",
      title: title ?? "",
      role: role?.trim() || null,
      serverPid: serverPid ?? "",
      socketPath: socketPath || socket,
      defaultSocket: socket === TMUX_SOCKET,
      worktree: worktree?.trim() || null,
      branch: branch?.trim() || null,
      parentPane: parentPane?.trim() || null,
      dispatcher: dispatcher?.trim() || null,
      holder: holder?.trim() || null,
      issue: issue?.trim() || null,
    })
  }
  return { panes }
}

export function listTmuxPanes(): { panes: TmuxPane[]; error?: string } {
  return parseTmuxPanes(run("tmux", tmuxArgs(LIST_PANES)))
}

function parseProcessTable(output: string | null): Map<number, Proc> {
  const table = new Map<number, Proc>()
  if (!output) return table
  for (const line of output.split("\n")) {
    const parts = line.trim().split(/\s+/, 4)
    if (parts.length < 3) continue
    const pid = Number(parts[0])
    const ppid = Number(parts[1])
    if (!pid) continue
    table.set(pid, {
      pid,
      ppid,
      comm: parts[2] ?? "",
      args: parts[3] ?? "",
      depth: 0,
    })
  }
  return table
}

/**
 * One pass of panes over one process table (XTRM-1260). The parent-to-children map is built once per
 * pass, not once per pane: with 15 panes and a few hundred host processes the per-pane rebuild was the
 * dominant discovery cost measured on the XTRM-1142 bench.
 */
interface ProcessIndex {
  descendantsOf(rootPid: number): Proc[]
}

function processIndexOf(table: Map<number, Proc>): ProcessIndex {
  const children = new Map<number, number[]>()
  for (const proc of table.values()) {
    const list = children.get(proc.ppid) ?? []
    list.push(proc.pid)
    children.set(proc.ppid, list)
  }
  return {
    descendantsOf(rootPid: number): Proc[] {
      const found: Proc[] = []
      const queue: Array<{ pid: number; depth: number }> = [{ pid: rootPid, depth: 0 }]
      const seen = new Set<number>()
      while (queue.length) {
        const next = queue.shift()
        if (!next || seen.has(next.pid)) continue
        seen.add(next.pid)
        for (const childPid of children.get(next.pid) ?? []) {
          const proc = table.get(childPid)
          if (!proc) continue
          proc.depth = next.depth + 1
          found.push(proc)
          queue.push({ pid: childPid, depth: next.depth + 1 })
        }
      }
      return found
    },
  }
}

function isPiProcess(proc: Proc): boolean {
  if (proc.comm === "pi" || proc.comm === "pi-coding-agent") return true
  const first = proc.args.trim().split(/\s+/)[0] ?? ""
  if (basename(first) === "pi") return true
  return /(?:^|\/)pi-coding-agent(?:\/|\s|$)/.test(proc.args)
}

function isClaudeProcess(proc: Proc): boolean {
  if (proc.comm === "claude") return true
  const first = proc.args.trim().split(/\s+/)[0] ?? ""
  return basename(first) === "claude"
}

function readProcCwd(pid: number): string | null {
  try {
    return readlinkSync(`/proc/${pid}/cwd`)
  } catch {
    return null
  }
}

function encodeCwd(cwd: string): string {
  return `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`
}

function sessionFiles(dir: string): Array<{ file: string; mtimeMs: number }> {
  if (!existsSync(dir)) return []
  const files: Array<{ file: string; mtimeMs: number }> = []
  try {
    for (const name of listOnce(dir)) {
      if (!name.endsWith(".jsonl")) continue
      const file = join(dir, name)
      try {
        files.push({ file, mtimeMs: statOnce(file).mtimeMs })
      } catch {
        // vanished during listing
      }
    }
  } catch {
    return []
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return files
}

/**
 * The session file a pane's agent process owns.
 *
 * A pane is titled with its agent's name (`π - xtrm-xt-pi-specnest-events-build`), and pi records that
 * name in `session_info`, so the name looks like the identity — but every run of the same pane writes a
 * NEW file and only the old files keep the name (`-s` names the session, not the process). Matching by
 * name alone therefore pinned a restarted agent to its previous run's file: the tree showed it quiet for
 * minutes while its terminal was working (operator, 2026-12-01). A file last written before the process
 * started cannot be that process's, so the pool is filtered by the process start first, and only then
 * is the name preferred; the newest living file is the fallback.
 */
export function pickSessionFile(
  files: Array<{ file: string; mtimeMs: number }>,
  titleName: string | null,
  sinceMs: number | null,
  nameOf: (file: string) => string | null = readSessionName,
): string | null {
  if (!files.length) return null
  const living = sinceMs === null ? files : files.filter((entry) => entry.mtimeMs >= sinceMs)
  const pool = living.length ? living : files
  if (titleName) {
    for (const entry of pool.slice(0, 8)) {
      if (nameOf(entry.file) === titleName) return entry.file
    }
  }
  return pool[0].file
}

export function resolveSessionFile(cwd: string, titleName: string | null, sinceMs: number | null = null): string | null {
  const candidates = new Set<string>([cwd])
  try {
    candidates.add(realpathSync(cwd))
  } catch {
    // cwd may have been removed
  }

  for (const candidate of candidates) {
    const file = pickSessionFile(sessionFiles(join(SESSIONS_ROOT, encodeCwd(candidate))), titleName, sinceMs)
    if (file) return file
  }

  // The worktree may have been renamed, or pi may run with a different resolved cwd.
  // Fall back to a bounded scan of directories that mention the title or cwd basename.
  if (!existsSync(SESSIONS_ROOT)) return null
  const needle = (titleName || basename(cwd)).toLowerCase()
  if (!needle) return null
  let best: { file: string; mtimeMs: number } | null = null
  try {
    for (const dirName of readdirSync(SESSIONS_ROOT)) {
      if (!dirName.toLowerCase().includes(needle.replace(/[/\\:]/g, "-"))) continue
      const living = sessionFiles(join(SESSIONS_ROOT, dirName)).slice(0, 6)
      for (const entry of living) {
        if (sinceMs !== null && entry.mtimeMs < sinceMs) continue
        if (titleName && readSessionName(entry.file) !== titleName) continue
        if (!best || entry.mtimeMs > best.mtimeMs) best = entry
      }
    }
  } catch {
    return null
  }
  return best?.file ?? null
}

export function titleName(title: string): string | null {
  const cleaned = title.replace(/^[^A-Za-z0-9.@_]+/, "").trim()
  if (!cleaned) return null
  const parts = cleaned.split(/\s+-\s+/)
  return parts.length >= 2 ? parts[1].trim() || null : cleaned
}

interface ResolvedAgent {
  agent: ViewerAgent
  parsed: ReturnType<typeof parseSessionFile> | null
  sessionName: string | null
}

function uniqueName(name: string, pane: TmuxPane, usedNames: Set<string>): string {
  if (usedNames.has(name)) {
    const suffix = pane.windowName && pane.windowName !== name ? pane.windowName : pane.paneId
    name = `${name} · ${suffix}`
  }
  usedNames.add(name)
  return name
}

function claudeQuery(pane: TmuxPane, proc: Proc): ClaudePaneQuery {
  const cwd = readProcCwd(proc.pid) ?? pane.cwd
  return {
    pid: proc.pid,
    paneId: pane.paneId,
    cwds: [cwd, pane.cwd].filter(Boolean),
    configDir: configDirOf(proc.pid),
    start: readProcStart(proc.pid),
  }
}

function resolveClaudePane(
  pane: TmuxPane,
  proc: Proc,
  usedNames: Set<string>,
  found: ClaudeTranscript,
): ResolvedAgent {
  const cwd = readProcCwd(proc.pid) ?? pane.cwd
  const configDir = configDirOf(proc.pid)
  let parsed: ReturnType<typeof parseSessionFile> | null = null
  if (found.file) {
    try {
      const file = found.file
      parsed = timed("transcriptDelta", () => parseClaudeFile(file))
    } catch {
      parsed = null
    }
  }
  const sessionId = found.sessionId ?? (found.file ? transcriptSessionId(found.file) : null)
  const state: AgentState = parsed ? claudeStatusOf(parsed) : { status: "unknown", note: "no transcript" }
  const registry = readClaudeRegistry(configDir, proc.pid)
  const name = uniqueName(
    claudeAgentName(parsed?.sessionName ?? null, registry?.cwd ?? cwd, sessionId, pane.windowName || pane.paneId),
    pane,
    usedNames,
  )
  const agent: ViewerAgent = {
    id: pane.paneId,
    paneId: pane.paneId,
    panePid: pane.panePid,
    provider: "claude",
    piPid: proc.pid,
    tmuxSession: pane.session,
    windowIndex: pane.windowIndex,
    windowId: pane.windowId,
    windowName: pane.windowName,
    paneIndex: pane.paneIndex,
    name,
    role: pane.role,
    worktree: pane.worktree,
    branch: pane.branch,
    parentPane: pane.parentPane,
    dispatcher: pane.dispatcher,
    holder: pane.holder,
    issue: pane.issue,
    title: pane.title,
    cwd,
    repo: repoNameOf(cwd),
    githubRepo: githubRepoOf(cwd),
    sessionFile: found.file,
    sessionId,
    sessionName: parsed?.sessionName ?? null,
    model: parsed?.model ?? null,
    thinkingLevel: null,
    modifiedAt: parsed?.modifiedAt ?? 0,
    lastWriteAt: parsed ? lastWriteAt(parsed) : 0,
    eventCount: parsed?.events.length ?? 0,
    status: state.status,
    statusNote: state.note,
    statusDetail: state.detail ?? null,
    operatorRequest: state.operatorRequest ?? null,
    context: contextUsageOfParsed(parsed),
  }
  return { agent, parsed, sessionName: parsed?.sessionName ?? null }
}

/** Context from the usage block the parser kept; the window may come from Pi's model registry. */
export function contextUsageOfParsed(parsed: { usage?: unknown; model: string | null } | null | undefined): ViewerAgent["context"] {
  if (!parsed) return null
  return contextUsageFrom(parsed.usage, parsed.model, piContextWindow(parsed.model))
}

type PaneAgent = { kind: "claude"; proc: Proc } | { kind: "pi"; candidates: Proc[] }

/** The shallowest agent process owns the pane; a claude spawned under a pi pane stays hidden. */
function paneAgent(pane: TmuxPane, table: Map<number, Proc>, index: ProcessIndex): PaneAgent | null {
  const root = table.get(pane.panePid)
  const all = index.descendantsOf(pane.panePid)
  if (root) all.push({ ...root, depth: 0 })
  const candidates: Proc[] = all.filter(isPiProcess)
  const claude = all.filter(isClaudeProcess).sort((a, b) => a.depth - b.depth)[0]
  const pi = candidates.length ? Math.min(...candidates.map((proc) => proc.depth)) : Infinity
  if (claude && claude.depth < pi) return { kind: "claude", proc: claude }
  return candidates.length ? { kind: "pi", candidates } : null
}

interface PiSelection {
  proc: Proc
  cwd: string
  file: string | null
}

function selectPiTranscript(pane: TmuxPane, candidates: Proc[]): PiSelection | null {
  candidates.sort((a, b) => a.depth - b.depth)
  const wanted = titleName(pane.title)
  let chosen: PiSelection | null = null
  for (const proc of candidates) {
    const cwd = readProcCwd(proc.pid) ?? pane.cwd
    if (!cwd) continue
    const file = resolveSessionFile(cwd, wanted, readProcStart(proc.pid).ms)
    if (!chosen || (file && !chosen.file)) chosen = { proc, cwd, file }
    if (file) break
  }
  return chosen
}

function resolvePiPane(pane: TmuxPane, chosen: PiSelection, usedNames: Set<string>, ambiguous: boolean): ResolvedAgent {
  const wanted = titleName(pane.title)
  const file = ambiguous ? null : chosen.file
  // A transcript can vanish or turn unreadable between the stat that found it and this read. One
  // agent's file is not the whole discovery: the pane is reported as unknown and the others serve
  // (XTRM-1109, PR #512 review).
  let parsed: ReturnType<typeof parseSessionFile> | null = null
  if (file) {
    try {
      parsed = timed("transcriptDelta", () => parseSessionFile(file))
    } catch (error) {
      console.warn(`[threads] transcript unreadable, agent left unknown: ${file}`, error instanceof Error ? error.message : error)
      parsed = null
    }
  }
  // An unreadable file is not a missing one (XTRM-1109 round 2): the operator needs the difference.
  const state: AgentState = parsed
    ? statusOf(parsed)
    : { status: "unknown", note: ambiguous ? "session file is ambiguous across tmux sockets" : file ? "session file unreadable" : "no session file" }
  const name = uniqueName(
    parsed?.sessionName || wanted || basename(chosen.cwd) || pane.windowName || pane.paneId,
    pane,
    usedNames,
  )

  const agent: ViewerAgent = {
    id: pane.paneId,
    paneId: pane.paneId,
    panePid: pane.panePid,
    provider: "pi",
    piPid: chosen.proc.pid,
    tmuxSession: pane.session,
    windowIndex: pane.windowIndex,
    windowId: pane.windowId,
    windowName: pane.windowName,
    paneIndex: pane.paneIndex,
    name,
    role: pane.role,
    worktree: pane.worktree,
    branch: pane.branch,
    parentPane: pane.parentPane,
    dispatcher: pane.dispatcher,
    holder: pane.holder,
    issue: pane.issue,
    title: pane.title,
    cwd: chosen.cwd,
    repo: repoNameOf(chosen.cwd),
    githubRepo: githubRepoOf(chosen.cwd),
    sessionFile: file,
    sessionId: file ? sessionIdFromFile(file) : null,
    sessionName: parsed?.sessionName ?? wanted,
    model: parsed?.model ?? null,
    thinkingLevel: parsed?.thinkingLevel ?? null,
    modifiedAt: parsed?.modifiedAt ?? 0,
    lastWriteAt: parsed ? lastWriteAt(parsed) : 0,
    eventCount: parsed?.events.length ?? 0,
    status: state.status,
    statusNote: state.note,
    statusDetail: state.detail ?? null,
    operatorRequest: state.operatorRequest ?? null,
    context: contextUsageOfParsed(parsed),
  }
  return { agent, parsed, sessionName: parsed?.sessionName ?? wanted }
}

export interface Discovery {
  sessions: ViewerSession[]
  /** Live panes that some agent names as its parent but that run no agent (XTRM-1181 §5.1). */
  parentPanes?: Record<string, ParentPane>
  error?: string
  /**
   * Sockets that could not be read this pass, keyed by socket, with the message tmux gave. A configured peer
   * whose server is down must not look like a peer with no agents (PR #551 review 7).
   */
  socketErrors?: Record<string, string>
  stale?: true
}

function serverIdentity(pane: TmuxPane): string {
  return `${pane.serverPid || "0"}:${pane.socketPath}`
}

/** Pure of subprocesses: tmux and ps output in, sessions out (reads transcripts, in one stat pass). */
function build(panes: TmuxPane[], table: Map<number, Proc>): Discovery {
  return withStatPass(() => buildSessions(panes, table))
}

function buildSessions(panes: TmuxPane[], table: Map<number, Proc>): Discovery {
  const processIndex = processIndexOf(table)
  const bySession = new Map<string, TmuxPane[]>()
  for (const pane of panes) {
    // Grouped by socket, not by pid: a restart must not split one session into two identities.
    const key = JSON.stringify([pane.socketPath, pane.session])
    const list = bySession.get(key) ?? []
    list.push(pane)
    bySession.set(key, list)
  }

  const sessions: ViewerSession[] = []
  // Claude transcripts are paired for all panes together: one claim set across tmux
  // sessions, in a deterministic pane order (see resolveClaudeTranscripts).
  const claudeQueries: ClaudePaneQuery[] = []
  const claudeOwners = new Map<TmuxPane, Proc>()
  const piSelections = new Map<TmuxPane, PiSelection>()
  const fileSocket = new Map<string, string>()
  const ambiguous = new Set<string>()
  for (const pane of panes) {
    const owner = paneAgent(pane, table, processIndex)
    if (owner?.kind === "claude") {
      claudeOwners.set(pane, owner.proc)
      claudeQueries.push(claudeQuery(pane, owner.proc))
    } else if (owner?.kind === "pi") {
      const selected = selectPiTranscript(pane, owner.candidates)
      if (!selected) continue
      piSelections.set(pane, selected)
      if (!selected.file) continue
      // The cwd/title heuristic can select one file for two sockets. Withhold it until attribution is unique.
      const prior = fileSocket.get(selected.file)
      if (prior === undefined) fileSocket.set(selected.file, pane.socketPath)
      else if (prior !== pane.socketPath) ambiguous.add(selected.file)
    }
  }
  const transcripts = resolveClaudeTranscripts(claudeQueries)
  for (const sessionPanes of bySession.values()) {
    const first = sessionPanes[0]
    const name = first.session
    const usedNames = new Set<string>()
    const agents: ViewerAgent[] = []
    for (const pane of sessionPanes) {
      const claude = claudeOwners.get(pane)
      const pi = piSelections.get(pane)
      const resolved = claude
        ? resolveClaudePane(pane, claude, usedNames, transcripts.get(claude.pid) ?? { file: null, rule: null, sessionId: null })
        : pi ? resolvePiPane(pane, pi, usedNames, pi.file !== null && ambiguous.has(pi.file)) : null
      if (resolved) {
        agents.push(withPaneAttention({
          ...resolved.agent,
          host: LOCAL_HOST_ID,
          tmuxServer: pane.socketPath,
          tmuxEpoch: pane.serverPid || "0",
          key: agentKey(LOCAL_HOST_ID, pane.socketPath, pane.paneId),
        }))
      }
    }
    if (!agents.length) continue
    agents.sort((a, b) => a.windowIndex - b.windowIndex || a.paneIndex - b.paneIndex)
    sessions.push({
      name, host: LOCAL_HOST_ID, tmuxServer: first.socketPath, defaultSocket: first.defaultSocket,
      serverId: first.socketPath, generation: serverIdentity(first), agents, capturedAt: Date.now(),
    })
  }
  sessions.sort((a, b) => a.name.localeCompare(b.name))
  // Specialist nests (XTRM-1062): the join reads the transcripts the agents already point at, so it
  // runs over the whole picture at once and costs a stat per settled activation (§6).
  const allAgents = sessions.flatMap((session) => session.agents)
  const specialists = timed("specialistsJoin", () => refreshSpecialists(allAgents))
  for (const agent of allAgents) {
    const rows = specialists.byPane.get(agentInstanceKey(agent))
    if (rows) agent.specialists = rows
  }
  const agentPanes = new Set(allAgents.map(agentInstanceKey))
  prunePaneReads(agentPanes)
  return { sessions, parentPanes: nonAgentParents(panes, agentPanes, LOCAL_HOST_ID) }
}

/**
 * The panes agents name as their parent that run no agent (an operator's shell), from the same
 * list-panes rows: no extra subprocess (lead ruling 4, XTRM-1181).
 */
export function nonAgentParents(
  panes: readonly TmuxPane[],
  agentPanes: ReadonlySet<string>,
  host?: string,
): Record<string, ParentPane> {
  const keyOf = (pane: TmuxPane, paneId: string) =>
    paneOnServer({ host, tmuxServer: pane.socketPath, tmuxEpoch: pane.serverPid || "0" }, paneId)
  const wanted = new Set(panes.flatMap((pane) => pane.parentPane ? [keyOf(pane, pane.parentPane)] : []))
  const found: Record<string, ParentPane> = {}
  for (const pane of panes) {
    const key = keyOf(pane, pane.paneId)
    if (!wanted.has(key) || agentPanes.has(key)) continue
    found[key] = { paneId: pane.paneId, session: pane.session, windowName: pane.windowName, command: pane.command }
  }
  return found
}

/** Blocking: waits for tmux and ps. Kept for callers that cannot await. */
export function discover(): Discovery {
  const { panes, error, socketErrors } = collectPanes(
    TMUX_SOCKETS.map((socket) => ({ socket, result: parseTmuxPanes(run("tmux", tmuxArgs(LIST_PANES, socket)), socket) })),
  )
  if (error) return { sessions: [], error, socketErrors }
  const found = build(panes, parseProcessTable(psTextFromProc() ?? run("ps", PS_ARGS)))
  if (socketErrors) found.socketErrors = socketErrors
  return found
}

type CollectedPanes = ReturnType<typeof parseTmuxPanes> & { socketErrors?: Record<string, string> }

/** One socket's read, so a failure is recorded against the socket that produced it. */
export interface SocketRead {
  socket: string
  result: ReturnType<typeof parseTmuxPanes>
}

export function collectPanes(reads: SocketRead[]): CollectedPanes {
  const failed: Record<string, string> = {}
  for (const { socket, result } of reads) {
    // Keyed by the configured socket, never by text in the message: the production message is
    // "tmux is not running on <socket> (...)", and a message-shaped key would silently miss it
    // (PR #551 review 8).
    if (result.error) failed[socket] = result.error
  }
  const socketErrors = Object.keys(failed).length ? failed : undefined
  const results = reads.map((read) => read.result)
  const available = results.filter((result) => !result.error)
  if (!available.length) {
    return { panes: [], error: results.map((result) => result.error).join(". "), socketErrors }
  }
  const seen = new Set<string>()
  const panes: TmuxPane[] = []
  for (const result of available) {
    const first = result.panes[0]
    if (!first) continue
    // tmux reports its own socket path, so aliases of one server still share an identity.
    const key = serverIdentity(first)
    if (seen.has(key)) continue
    seen.add(key)
    panes.push(...result.panes)
  }
  return { panes, socketErrors }
}

/** Last reported socket failures, so a peer that stays down logs once rather than once per pass. */
let lastSocketErrors: string | undefined

/** The same result without blocking the event loop on tmux or ps. */
export async function discoverAsync(): Promise<Discovery> {
  const [results, ps] = await Promise.all([
    Promise.all(
      TMUX_SOCKETS.map(async (socket) => ({
        socket,
        result: parseTmuxPanes(await runAsync("tmux", tmuxArgs(LIST_PANES, socket)), socket),
      })),
    ),
    Promise.resolve(psTextFromProc() ?? run("ps", PS_ARGS)),
  ])
  const { panes, error, socketErrors } = collectPanes(results)
  if (error) return { sessions: [], error, socketErrors }
  const found = build(panes, parseProcessTable(ps))
  if (socketErrors) {
    found.socketErrors = socketErrors
    // One line per socket per change of state, not per pass: a peer that stays down must not fill the log.
    const key = JSON.stringify(socketErrors)
    if (key !== lastSocketErrors) {
      lastSocketErrors = key
      for (const [socket, message] of Object.entries(socketErrors)) {
        console.warn(`[threads] socket ${socket} did not answer: ${message}`)
      }
    }
  } else if (lastSocketErrors !== undefined) {
    lastSocketErrors = undefined
    console.info("[threads] every configured socket answered again")
  }
  // The host's own answer beats the transcript reconstruction (docs/design/specialists.md §9.1).
  // A pane whose host stays silent keeps the transcript projection untouched.
  await applyHostStatus(found.sessions)
  for (const session of found.sessions) {
    for (const agent of session.agents) {
      if (agent.specialists) agent.specialists = finalizeHostStatus(agent.specialists).map(activation => ({
        ...activation, githubRepo: activation.worktree ? githubRepoOf(activation.worktree) : null,
      }))
    }
  }
  // What each pane holds or last journaled in Substrate (the sidebar's third line): last snapshot only.
  await applyIssuePresence(found.sessions).catch(() => undefined)
  return found
}

export function findAgent(session: string, paneId: string): ViewerAgent | null {
  const found = discover().sessions.find((entry) => entry.defaultSocket !== false && entry.name === session)
  return found?.agents.find((agent) => agent.paneId === paneId) ?? null
}

export function defaultSession(sessions: ViewerSession[]): string | null {
  const defaults = sessions.filter((session) => session.defaultSocket !== false)
  return (defaults.find((session) => session.name === "xx") ?? defaults[0])?.name ?? null
}


