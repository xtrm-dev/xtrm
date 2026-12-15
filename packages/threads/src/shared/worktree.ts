// Shared by the close dialog and the worktree routes (XTRM-1172; design note XTRM-1078 §3.5, §5.4, §6).
import type { AgentStatus } from "./types.ts"

/** The glyphs the Changes list shows (§5.4), from `git status --porcelain=v2`. */
export type ChangeGlyph = "M" | "A" | "D" | "R" | "??"

export interface WorktreeFile {
  path: string
  glyph: ChangeGlyph
  /** A rename's source path; a discard restores both. */
  origPath?: string
  /** False for an untracked file: discard removes it with `git clean -f`, never `git restore`. */
  tracked: boolean
}

/** A path git hides from `git status` by an index flag; release refuses a tree that has one. */
export interface HiddenPath {
  path: string
  /** `S` in `git ls-files -v` for skip-worktree; a lowercase flag for assume-unchanged. */
  flag: "skip-worktree" | "assume-unchanged"
}

/** GET /api/worktree-status: the pane's tree as git reads it now, plus the agent's state. */
export interface WorktreeStatus {
  paneId: string
  name: string
  worktree: string
  branch: string | null
  /** The upstream ref (`origin/xt/foo`), or null when the branch has none. */
  upstream: string | null
  /**
   * Commits not pushed: ahead of the upstream, or with no upstream, not on origin's default branch (the
   * rule `xt worktree release` applies).
   */
  ahead: number
  files: WorktreeFile[]
  /**
   * Paths an index flag hides from `git status` (skip-worktree, assume-unchanged). `xt worktree release` refuses
   * them, because the hidden change is invisible to every reader; the dialog lists them and clears the flag so the
   * change becomes an ordinary one to commit or discard.
   */
  hidden: HiddenPath[]
  agentStatus: AgentStatus
  /** @agent_issue, for the commit message's prefill; null when the pane has none. */
  issue: string | null
}

/** retry-close: release by path the tree a stopped close kept (CORE-2841); the server holds the path. */
export type WorktreeAction = "commit-push" | "discard" | "unhide" | "close" | "retry-close"

export type WorktreeActionRequest =
  | { paneId: string; action: "commit-push"; message: string }
  | { paneId: string; action: "discard"; files: string[] }
  | { paneId: string; action: "unhide" }
  | { paneId: string; action: "close" }
  | { paneId: string; action: "retry-close" }

/** One blocker as `xt worktree release` prints it. */
export interface ReleaseBlocker {
  kind: string
  detail: string
  paths: string[]
}

/**
 * GET /api/worktree-status on a pane whose close stopped with the worktree kept (stopped-not-removed,
 * CORE-2841; XTRM-1179). The pane itself now names the main checkout, so the server answers from its own
 * persisted record and the dialog opens in the stopped state, with Retry close and the hand command.
 */
export interface KeptWorktreeStatus {
  paneId: string
  /** The agent the pane runs now (release's respawn), or the pane id when it is not listed. */
  name: string
  agentStatus: AgentStatus
  /** The kept tree, not the pane's current one (the main checkout). */
  worktree: string
  stopped: {
    /** The tree a Retry close releases; the server holds this path, never the client. */
    worktree: string
    /** The main checkout Retry close and the hand command run from. */
    root: string
    /** The non-forced command that removes the kept tree by hand. */
    finish: string
    /** Release's reason for the stop, verbatim. */
    detail: string
    blockers: ReleaseBlocker[]
    /** False when the stop could not read the pane's process id: Retry close then releases the tree but leaves the pane open. */
    closesPane: boolean
    /** True when the pane no longer exists: Retry close removes only the tree, and there is no agent to close. */
    paneGone?: boolean
  }
}

/** The read's two answers: ordinary git state, or a tree a stopped close kept. */
export type WorktreeStatusAnswer = WorktreeStatus | KeptWorktreeStatus

/**
 * The stopped state's note above the hand command (#537 review). `closesPane` is what the kept record knows about the
 * pane's process: a record whose stop could not read it releases the tree but leaves the pane open, and the dialog
 * must say that rather than promise a close it will not do.
 */
export function stoppedPaneNote(closesPane: boolean, paneGone = false): string {
  if (paneGone) return "Retry close removes the tree; the pane is gone, so there is no agent to close. Or run this yourself (never forced):"
  return closesPane
    ? "When nothing holds the worktree any more, Retry close removes it; the pane's new agent will be closed too (never while it works). Or run this yourself (never forced):"
    : "When nothing holds the worktree any more, Retry close removes it; the pane stays open, because the stop could not read its process id. Or run this yourself (never forced):"
}

/** The note's `data-close-closes-pane` value, so the gate can see which branch rendered. */
export function closesPaneFlag(closesPane: boolean): "no" | "yes" {
  return closesPane ? "yes" : "no"
}

/** The kept-tree answer, narrowed. */
export function isKeptStatus(answer: WorktreeStatusAnswer): answer is KeptWorktreeStatus {
  return "stopped" in answer
}

export interface WorktreeActionAnswer {
  /**
   * ok: closed. stopped: release stopped the agent (its respawn) and then refused, so the worktree is kept and
   * the pane stays (CORE-2841). refused: nothing changed. failed: the action did not run to an outcome.
   */
  status: "ok" | "stopped" | "refused" | "failed"
  action: WorktreeAction
  summary: string
  /** Release's own blockers, verbatim, when it refused (§5.4). */
  blockers?: ReleaseBlocker[]
  /** Close only: release's action word (`released`, `refused`, …). */
  release?: string
  /** Close only: the pane was killed after release removed its tree. */
  killed?: boolean
  /**
   * Close or Retry close, when stopped: the non-forced command that removes the kept worktree by hand once
   * nothing holds it. Retry close is the first way (release by path, CORE-2841); this is the second.
   */
  finish?: string
  /** A fresh status after a commit, push or discard; absent after a close. */
  status_after?: WorktreeStatus | null
}

/** Why Commit and push and Discard are off, or null when they are on (§3.6, F10). */
export function editsBlocked(agentStatus: AgentStatus): string | null {
  return agentStatus === "working" ? "Commit and push and Discard are off while the agent works. Stop it with Esc in the composer." : null
}

/** Why Close thread is off, or null when it is on (§5.4, F7). */
export function closeBlocked(status: Pick<WorktreeStatus, "files" | "ahead" | "agentStatus" | "hidden">): string | null {
  if (status.agentStatus === "working") return "the agent is working"
  // A hidden change is not in the Changes list, so neither Commit and push nor Discard could clear it; clearing the
  // flag is the only step that makes it visible, and release refuses the tree until then.
  if (status.hidden.length) return "clear the paths git hides first"
  if (status.files.length || status.ahead > 0) return "commit and push first"
  return null
}

/**
 * The refusal code a status read answers for a pane that runs in the main checkout: there is no linked worktree to
 * close, so the dialog shows that as a plain state, not as a failed read.
 */
export const NO_WORKTREE_CODE = "no_worktree"

/** What the dialog says for such a pane. */
export const NO_WORKTREE_NOTICE = "This thread runs in the main checkout, so there is no worktree to close."

/** The Not pushed line (§5.4). */
export function notPushedText(status: Pick<WorktreeStatus, "ahead" | "upstream">): string {
  const n = status.ahead
  const commits = `${n} commit${n === 1 ? "" : "s"}`
  if (status.upstream) return n ? `${commits} ahead of ${status.upstream}` : `Up to date with ${status.upstream}`
  return n ? `${commits} not on origin · no upstream` : "No upstream; nothing to push"
}

/** The prefilled commit message (§5.4): `<issue>: <name>`, or the name alone. */
export function defaultCommitMessage(status: Pick<WorktreeStatus, "issue" | "name">): string {
  return status.issue ? `${status.issue}: ${status.name}` : status.name
}
