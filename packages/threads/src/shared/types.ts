import type { SpecialistActivation } from "./specialists.ts"
import type { SpecialistEventRow } from "./specialist-events.ts"
import type { AgentKey } from "./agent-key.ts"
import type { SystemEvent } from "./system-events.ts"
import type { OperatorRequest } from "./operator-request.ts"

/** Wire types shared by the Vite middleware and the browser app. */

/**
 * `attention`: the agent waits for the operator (a question, a plan, a permission prompt).
 * `quiet`: a turn is open but nothing was written for 15 minutes.
 */
export type AgentStatus = "working" | "attention" | "quiet" | "waiting" | "idle" | "error" | "unknown"

export type AgentProvider = "pi" | "claude"

/** What an agent holds or last touched in Substrate: a live claim first, else its last journal entry. */
export interface IssueNow {
  ref: string
  title: string
  state: "claim" | "journal"
  /**
   * The issue's primary linked PR (Substrate `primaryPr`), when one is linked. `state`/`draft`/`url` are
   * GitHub's actual state (`gh pr view`) when the server could read it; `verified` is false while the badge
   * still rests on Substrate's own record (created-time assumption, or an unread observed state).
   */
  pr?: {
    repository: string
    number: number
    state: "open" | "merged" | "closed"
    draft: boolean
    verified: boolean
    url: string | null
  } | null
}

export interface ViewerAgent {
  /** Legacy pane id used by single-server routes and event consumers. */
  id: string
  paneId: string
  panePid: number
  /** Which agent runtime owns the pane; selects the transcript parser. */
  provider: AgentProvider
  /** Pid of the agent process (pi or claude, per `provider`). */
  piPid: number | null
  tmuxSession: string
  windowIndex: number
  /** Stable tmux window id (@N); survives renumbering. */
  windowId: string
  windowName: string
  paneIndex: number
  name: string
  /** Role assigned by the launcher (@agent_role), e.g. lead, worker, debugger. */
  role: string | null
  /** @agent_worktree, the worktree the launcher bound to the pane (XTRM-1160); null when unset. */
  worktree?: string | null
  /** @agent_branch (XTRM-1160); null when unset. */
  branch?: string | null
  /** @agent_parent_pane: the pane that launched this one (XTRM-1181); null when unset. */
  parentPane?: string | null
  /** @agent_dispatcher: the launcher's holder name (XTRM-1181); null when unset. */
  dispatcher?: string | null
  /** @agent_holder: this pane's holder name, which children name as their dispatcher (XTRM-1181). */
  holder?: string | null
  /** @agent_issue: the issue the pane was launched for (XTRM-1181); null when unset. */
  issue?: string | null
  /** The Substrate issue this pane holds as a claim, or last journaled (the sidebar's third line). */
  issueNow?: IssueNow | null
  /** Verified external activity for this agent and its specialist activations. */
  systemEvents?: SystemEvent[]
  title: string
  cwd: string
  /** The repository the agent works in (the main checkout's name, so a worktree reports its repo); the cwd basename outside git. */
  repo?: string
  /** Verified GitHub origin, never inferred from the tmux or repository basename. */
  githubRepo?: string | null
  /** Absent in older snapshots. */
  host?: string | null
  tmuxServer?: string
  tmuxEpoch?: string
  key?: AgentKey
  sessionFile: string | null
  sessionId: string | null
  sessionName: string | null
  model: string | null
  thinkingLevel: string | null
  modifiedAt: number
  /** Write time of the newest record that moves a turn, from the record itself (0 when none). */
  lastWriteAt: number
  eventCount: number
  status: AgentStatus
  statusNote: string | null
  /** The pending request behind `attention` (question, plan or permission prompt), read-only text. */
  statusDetail?: string | null
  /** Structured native request, when the provider observation is sufficient. */
  operatorRequest?: OperatorRequest | null
  /** How much of the model's window the transcript fills; null when the model or usage is unknown. */
  context?: ContextUsage | null
  /** Specialist activations this pane dispatched, in the plugin's row order (XTRM-1062). */
  specialists?: SpecialistActivation[]
}

/** The prompt size of the newest assistant message and the model's context window, in tokens. */
export interface ContextUsage {
  used: number
  window: number
}

export interface ViewerSession {
  name: string
  host?: string
  tmuxServer?: string
  defaultSocket?: boolean
  /**
   * The server this session lives on, by socket. Stable across a tmux restart on purpose: an agent
   * that comes back on the same socket is the same instance to the operator, so links, history and
   * read state survive the restart (XTRM-1140).
   */
  serverId: string
  /** The live tmux generation (server pid + socket). A restart changes this and only this. */
  generation?: string
  agents: ViewerAgent[]
  capturedAt: number
}

export type EventKind =
  | "user"
  | "assistant"
  | "tool-result"
  | "bash"
  | "notice"
  | "compaction"
  | "intercom"
  | "meta"

/** What one transcript record does to its agent's turn; see src/lib/turn-state.ts. */
export type TurnEffect = "open" | "step" | "reply" | "abort" | "fail" | "compact" | "none"

export type IntercomDirection = "sent" | "received"

export interface IntercomMeta {
  direction: IntercomDirection
  /** Display name of the sender. */
  from: string
  /** Display name of the recipient. */
  to: string
  /** Raw sender address when it differs from the display name (socket, id). */
  fromId?: string
  /** Raw recipient address when it differs from the display name (socket, id). */
  toId?: string
  messageId?: string
  /** Tool call that produced this send, used to attach its delivery result. */
  toolCallId?: string
  expectsReply?: boolean
  summary?: string
  /** The complete message body. */
  body: string
  /** True when this card's body was shortened by the parser. */
  truncated?: boolean
  /** Server-computed body identity for the All-events paired marker. */
  pairKey?: string
  runtime?: "pi" | "claude"
  delivery?: string
  /** True when the send tool reported an error. */
  failed?: boolean
  /** Short error text from the failed delivery result. */
  error?: string
  legacy?: boolean
}

export interface ViewerPart {
  type: "text" | "thinking" | "tool-call" | "image"
  text?: string
  toolCallId?: string
  toolName?: string
  /** Compact, capped JSON of the tool arguments. */
  input?: string
  summary?: string
  truncated?: boolean
}

export interface ViewerEvent {
  id: string
  agentId: string
  agentName: string
  /** Monotonic index of the line in the session file. */
  seq: number
  /** Byte boundary needed to re-read a historical event. */
  chunkEnd?: number
  at: number
  kind: EventKind
  role: string | null
  summary: string
  text?: string
  parts?: ViewerPart[]
  toolName?: string
  toolCallId?: string
  isError?: boolean
  input?: string
  output?: string
  detail?: string
  /**
   * Extra detail for the expanded row: structured data the runtime wrote beside
   * the message (Claude `toolUseResult`, Pi `details`/`nestedCalls`/duration or
   * assistant metadata). Meta-like rows keep their body in `text` instead.
   * Written capped at RAW_CAP; not carried by the thread payload, read from
   * `/api/event` when a row expands.
   */
  detailText?: string
  truncated?: boolean
  stopReason?: string
  /** Present when this event is a peer message, not a chat turn or tool step. */
  intercom?: IntercomMeta
  /**
   * Several peer messages issued by one assistant entry. The Channel expands each into
   * its own card; `intercom` stays unset for these so a single event is never counted twice.
   */
  intercoms?: IntercomMeta[]
  /** What this record does to its agent's turn (src/lib/turn-state.ts). The server sets it on every event. */
  effect?: TurnEffect
  /** A failed assistant message whose error is a context overflow: a compaction resumes its turn. */
  overflow?: boolean
  /** Operator prompt typed into a busy pane, not yet delivered to the model. */
  queued?: boolean
  /** False for events that belong to an abandoned branch of the session tree. */
  onBranch: boolean
  /** Compact, capped JSON of the original line for inspection. */
  raw?: string
  /** True when the source line has aged out of the retained window, so `raw` cannot be shown. */
  rawMissing?: boolean
}

/** The server writes detailText capped at RAW_CAP (6,000) plus its truncation marker. */
export const DETAIL_TEXT_CAP = 6_000

const SERVER_TRUNCATION_MARKER = /\n… \[truncated \d+ chars\]$/

/**
 * What the expanded row shows for a detailText value. A server-capped value already
 * ends with the cap marker past the 6,000-char slice; re-slicing it would drop that
 * marker and misreport the omitted count (XTRM-1359 LOW). Only an uncapped value
 * longer than the cap is sliced here, with the true remainder.
 */
export function shownDetailText(text: string): string {
  if (SERVER_TRUNCATION_MARKER.test(text)) return text
  if (text.length <= DETAIL_TEXT_CAP) return text
  return `${text.slice(0, DETAIL_TEXT_CAP)}\n… truncated (${text.length - DETAIL_TEXT_CAP} more characters)`
}

export interface ThreadMeta {
  session: string
  host?: string
  tmuxServer?: string
  defaultSocket?: boolean
  /** The tmux server this thread lives on, by socket; scopes browser read-state keys. */
  serverId: string
  /** The live tmux generation (server pid + socket); a restart changes this, not `serverId`. */
  generation?: string
  version: string
  agents: ViewerAgent[]
  capturedAt: number
}

export interface ThreadPayload extends ThreadMeta {
  /** Parsed events in chronological order (a page, or the events since a cursor). */
  events: ViewerEvent[]
  /** Monotonic cursor of the newest cached event. */
  cursor: number
  /** Identity of the server cache generation; a change means reload, not merge. */
  revision: string
  /** True when older turns exist before the first returned turn. */
  hasEarlier: boolean
  /** Cursor of the first returned event; use as `before` to load older turns. */
  earlier: number | string | null
  /** Number of turns skipped before the returned window. */
  earlierTurns: number
  /**
   * The specialist lifecycle rows of this scope's dispatchers (docs/design/specialist-events.md).
   * Derived from the same parsed transcripts, so they cost no extra read; always sent whole,
   * because a row's live state is read at each poll.
   */
  specialists?: SpecialistEventRow[]
  /** Server cache changed; the client must replace its window. */
  reset?: boolean
  /** Incremental poll with no new events. */
  unchanged?: boolean
  /**
   * The history ends at a record larger than the server's scan cap, so nothing below it can be read.
   * `hasEarlier: false` alone would read as "the transcript begins here"; this field says which it
   * is, and is absent when the end is an ordinary one (XTRM-1225 review 6140806903, B2).
   */
  unreadableEarlier?: boolean
  /**
   * Records in scope that no window can hold: larger than `THREADS_TAIL_BYTES`, so the server steps
   * over them instead of stalling. Their content is not shown and the view must say so.
   */
  /**
   * Records the reader had to step over. `partial` means `records` is a lower bound: a gap whose
   * boundaries both lie beyond the scan cap is booked as one record.
   */
  skipped?: { records: number; bytes: number; partial?: boolean }
}

/** A live pane that some agent names as its parent but that runs no agent: an operator's shell. */
export interface ParentPane {
  paneId: string
  session: string
  windowName: string
  /** pane_current_command, e.g. zsh. */
  command: string
}

/**
 * One specialist activation as the sidebar shows it (XTRM-1062). The fields are the join's output:
 * identity and work ref from the dispatcher's own transcript, state from the activation's
 * transcript, words from the runtime (src/shared/specialists.ts).
 */
export interface ActivationPayload {
  /** The dispatcher pane the activation nests under. */
  paneId: string
  activation: SpecialistActivation
  /** The activation's own worktree origin; never borrowed from its dispatcher. */
  githubRepo?: string | null
  /** The dispatcher row the activation is nested under, as the tree already names it. */
  dispatcher: { name: string; provider: AgentProvider; sessionId: string | null; sessionFile: string | null }
  /** The activation's own transcript, normalized for the read-only view. */
  events: ViewerEvent[]
  capturedAt: number
}

export interface SessionsPayload {
  sessions: ViewerSession[]
  /** Identity of the server handling this request, including when it discovers no agents. */
  localHostId?: string
  /** Live non-agent panes that agents name as their parent, by pane id (XTRM-1181 §5.1). */
  parentPanes?: Record<string, ParentPane>
  capturedAt: number
  error?: string
}

// ---------------------------------------------------------------------------
// Chain runs (XTRM-1289, ADR-010 §4)
// ---------------------------------------------------------------------------

/**
 * One chain fact as the runtime wrote it: a line, verbatim. It is what XTRM knows and Pi does
 * not (a step ready/dispatched/settled, a verdict, a close), read from the durable store.
 * Nothing here is capped; a view that needs a shorter form truncates when it renders.
 */
export interface ChainFactLine {
  id: string
  /** Epoch ms of the fact's own `ts`; 0 when the runtime wrote none. */
  at: number
  kind: string
  /** The role or participant the runtime named, or "runtime". */
  actor: string
  stepId: string | null
  text: string
}

/** One step of a run, as the record's run state holds it. */
export interface ChainStepRow {
  stepId: string
  role: string
  status: string
  attempts: number
  remediationLoops: number
  /** The step has a recorded Pi session file to drill into. */
  hasTranscript: boolean
}

/** One run, from the durable store. `stateDir` + `chainRunId` is the address a read takes. */
export interface ChainRunSummary {
  stateDir: string
  chainRunId: string
  chainId: string
  status: string
  startedAt: string | null
  reviewerVerdict: string | null
  closeReason: string | null
  steps: ChainStepRow[]
  capturedAt: number
}

/** The run list the chain view opens on. */
export interface ChainRunsPayload {
  runs: ChainRunSummary[]
  capturedAt: number
  /** A run this read could not open; the list still answers with the rest. */
  error?: string
}

/** One run with its chain facts, oldest first. */
export interface ChainRunPayload extends ChainRunSummary {
  facts: ChainFactLine[]
}

/**
 * One step's drill-down: the attempt's own Pi transcript, normalized by the same parser and
 * normalizer every thread uses. `note` says why it is empty when it is.
 */
export interface ChainStepPayload {
  stateDir: string
  chainRunId: string
  step: string
  events: ViewerEvent[]
  sessionFile: string | null
  note?: string
  capturedAt: number
}

export interface SendPayload {
  paneId: string
  text: string
}

