// The close dialog (XTRM-1172; design note XTRM-1078 §5.4, shots F7, F8, F10).
//
// Loaded lazily from App: this module and Base UI's dialog are their own chunk, fetched when Close thread… is
// chosen. The frame is the console's DialogFrame anatomy (packages/xtrm-app/src/ui/dialog.tsx: one scrim,
// rounded-lg bg-raised shadow-float), 32rem wide, with the mockup's two-line header.
//
// The dialog reads git state from GET /api/worktree-status, never from release (CORE-2825). The agent's state
// comes live from the sessions poll, so the actions turn off as soon as the agent starts working (F10). After a
// stopped close the panel renders the tree because the READ says it was kept: Reopening Close thread… reopens
// the stopped state from the server's persisted record (XTRM-1179).
import { AlertDialog } from "@base-ui/react/alert-dialog"
import { Dialog } from "@base-ui/react/dialog"
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react"

import { StatusDot, statusWord } from "@/components/StatusDot"
import { fetchWorktreeStatus, RequestError, worktreeAction } from "@/lib/api"
import { copyText } from "@/lib/clipboard"
import { cn } from "@/lib/utils"
import { Icon } from "@/shell/icon"
import type { ViewerAgent } from "@/shared/types"
import {
  closeBlocked,
  closesPaneFlag,
  defaultCommitMessage,
  editsBlocked,
  isKeptStatus,
  NO_WORKTREE_CODE,
  NO_WORKTREE_NOTICE,
  notPushedText,
  stoppedPaneNote,
  type KeptWorktreeStatus,
  type ReleaseBlocker,
  type WorktreeAction,
  type WorktreeFile,
  type WorktreeStatus,
} from "@/shared/worktree"

const BUTTON = "inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-[0.8125rem] font-medium whitespace-nowrap outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-40"
const SECONDARY = `${BUTTON} text-ink-muted shadow-[inset_0_0_0_1px_var(--x-border)] enabled:hover:bg-hover enabled:hover:text-ink`
const PRIMARY = `${BUTTON} bg-github text-github-ink enabled:hover:bg-github-hover`
const DANGER_GHOST = `${BUTTON} text-danger shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--x-danger)_35%,transparent)] enabled:hover:bg-danger/10`
const DANGER = `${BUTTON} bg-danger text-white enabled:hover:opacity-90`
const SECTION = "border-t border-border-muted px-4 py-2"
const SECTION_TITLE = "mb-1 flex gap-2 text-xs text-ink-faint"

const GLYPH_CLASS: Record<WorktreeFile["glyph"], string> = {
  M: "text-accent-ink",
  A: "text-diff-add",
  "??": "text-diff-add",
  D: "text-diff-del",
  R: "text-accent-ink",
}

function FileRow({ file }: { file: WorktreeFile }) {
  return (
    <li className="flex h-6 min-w-0 items-center gap-2.5 text-xs" data-file={file.path}>
      <span className={cn("w-[1.125rem] shrink-0 font-mono font-semibold", GLYPH_CLASS[file.glyph])}>{file.glyph}</span>
      <span className="truncate font-mono text-ink" title={file.origPath ? `${file.origPath} → ${file.path}` : file.path}>
        {file.origPath ? `${file.origPath} → ${file.path}` : file.path}
      </span>
    </li>
  )
}

/** The path on one line, truncated from the left, with the whole path in the tooltip (§5.4). */
function LeftTruncated({ text }: { text: string }) {
  return (
    <span className="min-w-0 overflow-hidden text-left font-mono text-ellipsis whitespace-nowrap [direction:rtl]" title={text} data-close-path="">
      <bdi>{text}</bdi>
    </span>
  )
}

/**
 * The hand command release prints for a kept tree, with Copy: in the stopped block, and under a refusal that
 * carries the command beside its message (#535 review: the `finish` field used to be lost, XTRM-1179).
 */
function CommandLine({ command, onNotice }: { command: string; onNotice: (message: string) => void }) {
  return (
    <div className="flex items-start gap-2 rounded-md bg-control px-2.5 py-1.5">
      <code className="min-w-0 flex-1 font-mono text-xs break-all text-ink" data-close-finish-command="">
        {command}
      </code>
      <button type="button" className="shrink-0 text-ink-muted hover:text-ink" aria-label="Copy the command" onClick={() => void copyText(command, onNotice)}>
        <Icon name="copy" size="micro" />
      </button>
    </div>
  )
}

type Busy = WorktreeAction | null

export function CloseThreadDialog({
  paneId,
  agent,
  onDismiss,
  onNotice,
  onChanged,
}: {
  paneId: string
  /** The live agent from the sessions poll; null once its pane is gone. */
  agent: ViewerAgent | null
  onDismiss: () => void
  onNotice: (message: string) => void
  /** Something changed in tmux or git: the sidebar reloads. */
  onChanged: () => void
}) {
  const [status, setStatus] = useState<WorktreeStatus | null>(null)
  // The read says a stopped close kept this pane's tree (XTRM-1179): the dialog opens in the stopped state from
  // the server's persisted record, although the pane itself now names the main checkout.
  const [kept, setKept] = useState<KeptWorktreeStatus | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  // The pane runs in the main checkout: nothing to close, so this is a state and not a failed read.
  const [noWorktree, setNoWorktree] = useState(false)
  const [busy, setBusy] = useState<Busy>(null)
  const [error, setError] = useState<string | null>(null)
  const [blockers, setBlockers] = useState<{ detail: string; list: ReleaseBlocker[] } | null>(null)
  // Release stopped the agent and then could not remove the tree (stopped-not-removed, CORE-2841): the worktree
  // is kept and the pane stays. Retry close releases the tree by path (the server holds the path); the exact
  // non-forced command that finishes the removal by hand is the second way.
  const [stopped, setStopped] = useState(false)
  const [finish, setFinish] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const messageRef = useRef<HTMLTextAreaElement>(null)

  const load = useCallback(async () => {
    try {
      const answer = await fetchWorktreeStatus(paneId)
      if (isKeptStatus(answer)) {
        setKept(answer)
        setStatus(null)
        setStopped(true)
        setFinish(answer.stopped.finish)
        setBlockers({ detail: answer.stopped.detail, list: answer.stopped.blockers })
      } else {
        setKept(null)
        setStatus(answer)
      }
      setLoadError(null)
      setNoWorktree(false)
    } catch (caught) {
      if (caught instanceof RequestError && caught.code === NO_WORKTREE_CODE) {
        // Whatever an earlier read left is stale now: this pane has no linked worktree to act on.
        setNoWorktree(true)
        setLoadError(null)
        setStatus(null)
        setKept(null)
        setStopped(false)
        setFinish(null)
        setBlockers(null)
        return
      }
      setNoWorktree(false)
      setLoadError(caught instanceof Error ? caught.message : String(caught))
    }
  }, [paneId])

  useEffect(() => {
    void load()
  }, [load])

  // The message field takes focus when Commit and push opens it.
  const editing = message !== null
  useEffect(() => {
    if (editing) messageRef.current?.focus()
  }, [editing])

  // The live state wins over the state the status read saw.
  const agentStatus = agent?.status ?? kept?.agentStatus ?? status?.agentStatus ?? "unknown"
  const live = status && !noWorktree ? { ...status, agentStatus } : null
  const name = agent?.name ?? kept?.name ?? status?.name ?? paneId
  const editsOff = editsBlocked(agentStatus)
  const closeOff = live ? closeBlocked(live) : noWorktree ? "no worktree to close" : "reading git state"
  const nothingToPush = live ? live.files.length === 0 && live.ahead === 0 : true
  const gone = !agent && !kept

  async function run(action: WorktreeAction) {
    if (!live && action !== "retry-close") return
    setBusy(action)
    setError(null)
    if (action === "close") setBlockers(null)
    try {
      const body =
        action === "commit-push"
          ? { paneId, action, message: (message ?? "").trim() }
          : action === "discard"
            ? { paneId, action, files: live!.files.map((file) => file.path) }
            : { paneId, action }
      const answer = await worktreeAction(body as Parameters<typeof worktreeAction>[0])
      if (answer.status_after) setStatus(answer.status_after)
      if (action === "close" || action === "retry-close") {
        if (answer.status === "ok") {
          onNotice(`Closed ${name}: ${answer.summary.replace(/^released: /, "")}`)
          onChanged()
          onDismiss()
          return
        }
        // Release's blockers, verbatim (§5.4); the dialog stays open on them.
        setBlockers({ detail: answer.summary, list: answer.blockers ?? [] })
        if (answer.status === "stopped") {
          setStopped(true)
          setFinish(answer.finish ?? null)
          onNotice(`${name}: agent stopped; worktree kept`)
          onChanged()
        } else {
          // A refused retry leaves the stopped state: the tree is still kept and the command still applies.
          onNotice(action === "retry-close" ? `Retry close refused for ${name}` : `Close refused for ${name}`)
        }
        return
      }
      if (answer.status !== "ok") {
        setError(answer.summary)
        if (!answer.status_after) void load()
        return
      }
      // A commit, a push, a discard or a cleared flag answers the refusal that stood before it.
      setBlockers(null)
      onNotice(`${name}: ${answer.summary}`)
      if (action === "commit-push") setMessage(null)
      onChanged()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
      // A refusal carries the hand command beside its message: keep it next to the error or in the stopped block.
      if (caught instanceof RequestError && caught.finish) setFinish(caught.finish)
      // After a stop the pane names the main checkout, so a status read would only be refused.
      if (action !== "retry-close") void load()
    } finally {
      setBusy(null)
      setConfirmDiscard(false)
    }
  }

  function commitAndPush() {
    if (!live) return
    // A clean tree that is ahead only pushes; a dirty one opens the message field first (§5.4, F7).
    if (live.files.length && message === null) {
      setMessage(defaultCommitMessage({ issue: live.issue, name: live.name }))
      return
    }
    if (live.files.length && !(message ?? "").trim()) return
    void run("commit-push")
  }

  const files = live?.files ?? []
  const hidden = live?.hidden ?? []
  const spinner = (action: WorktreeAction) => (busy === action ? <Icon name="loader" size="xs" className="animate-spin" /> : null)

  return (
    <Dialog.Root open onOpenChange={(open) => !open && !busy && onDismiss()}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-40 bg-black/30 dark:bg-black/50" />
        <Dialog.Popup
          data-testid="close-dialog"
          data-agent-status={agentStatus}
          style={{ top: "11vh", width: "min(32rem, calc(100vw - 32px))", maxHeight: "80vh" }}
          className="fixed left-1/2 z-50 flex -translate-x-1/2 flex-col overflow-hidden rounded-[var(--thread-radius-popup)] bg-raised text-sm text-ink shadow-float outline-none"
        >
          <div className="shrink-0 px-4 pt-3.5 pb-2.5">
            <Dialog.Title className="text-sm font-medium text-ink">Close {name}</Dialog.Title>
            <Dialog.Description className="mt-0.5 flex min-w-0 gap-1.5 text-xs whitespace-nowrap text-ink-faint">
              {live?.branch ? <span className="shrink-0 font-mono">{live.branch}</span> : null}
              {live?.branch ? <span aria-hidden>·</span> : null}
              <LeftTruncated text={kept?.worktree ?? live?.worktree ?? agent?.worktree ?? ""} />
            </Dialog.Description>
          </div>

          <div className="thin-scrollbar min-h-0 flex-1 overflow-y-auto">
            <div className={cn(SECTION, "flex items-center gap-2")} data-close-agent="">
              <StatusDot status={agentStatus} decorative />
              <span className="text-xs">{gone ? "The pane is gone" : `Agent ${statusWord(agentStatus)}`}</span>
            </div>
            {editsOff && !stopped && !noWorktree ? (
              <div role="note" data-close-note="" className="flex items-center gap-2 bg-note/8 px-4 py-2 text-xs text-note">
                <Icon name="alert" size="micro" className="shrink-0" />
                {editsOff}
              </div>
            ) : null}

            {!kept && !noWorktree ? (
              <div className={SECTION} data-close-changes="">
                <div className={SECTION_TITLE}>
                  <span>Changes</span>
                  {live ? <span>{files.length ? `${files.length} file${files.length === 1 ? "" : "s"}` : "none"}</span> : null}
                </div>
                {!live && !loadError ? <div className="text-xs text-ink-faint">Reading git status…</div> : null}
                {live && !files.length ? <div className="text-xs text-ink-muted">The worktree is clean.</div> : null}
                {files.length ? <ul className="max-h-48 overflow-y-auto">{files.map((file) => <FileRow key={file.path} file={file} />)}</ul> : null}
                {message !== null && files.length ? (
                  <label className="mt-2.5 block">
                    <span className="text-xs font-medium text-ink-muted">Commit message</span>
                    <textarea
                      ref={messageRef}
                      data-close-message=""
                      rows={1}
                      value={message}
                      disabled={Boolean(busy) || Boolean(editsOff)}
                      onChange={(event) => setMessage(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" && !event.shiftKey) {
                          event.preventDefault()
                          commitAndPush()
                        }
                      }}
                      className="mt-1.5 block w-full resize-none rounded-md bg-control px-2.5 py-1.5 text-[0.8125rem] text-ink outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    />
                  </label>
                ) : null}
              </div>
            ) : null}

            {!kept && !noWorktree && hidden.length ? (
              <div className={SECTION} data-close-hidden="">
                <div className={SECTION_TITLE}>
                  <span>Hidden by git</span>
                  <span>{hidden.length} path{hidden.length === 1 ? "" : "s"}</span>
                </div>
                <div className="text-xs text-ink-muted">
                  An index flag keeps these out of Changes, so Close thread refuses the tree. Clear the flags first; the changes they hide then show here to commit or discard.
                </div>
                <ul className="mt-1 max-h-32 overflow-y-auto">
                  {hidden.map((entry) => (
                    <li key={`${entry.flag}:${entry.path}`} data-hidden={entry.path} data-hidden-flag={entry.flag} className="flex h-6 min-w-0 items-center gap-2.5 text-xs">
                      <span className="w-[1.125rem] shrink-0 font-mono font-semibold text-note" title={entry.flag}>
                        {entry.flag === "skip-worktree" ? "S" : "h"}
                      </span>
                      <span className="truncate font-mono text-ink" title={entry.path}>
                        {entry.path}
                      </span>
                    </li>
                  ))}
                </ul>
                <button
                  type="button"
                  data-close-unhide=""
                  className={`${SECONDARY} mt-2`}
                  disabled={Boolean(busy) || Boolean(editsOff) || gone}
                  onClick={() => void run("unhide")}
                >
                  {spinner("unhide")}
                  Clear hidden flags
                </button>
              </div>
            ) : null}

            {!kept && !noWorktree ? (
              <div className={SECTION} data-close-pushed="">
                <div className={SECTION_TITLE}>Not pushed</div>
                <div className="text-xs text-ink-muted">{live ? notPushedText(live) : "…"}</div>
              </div>
            ) : null}

            {noWorktree && !kept ? (
              <div className={SECTION} data-close-no-worktree="">
                <div className="text-xs text-ink-muted">{NO_WORKTREE_NOTICE}</div>
              </div>
            ) : null}

            {loadError && !kept ? (
              <div className={cn(SECTION, "text-xs text-danger")} data-close-error="">
                Could not read git state: {loadError}
              </div>
            ) : null}

            {blockers ? (
              <div className={SECTION} data-close-blockers="" data-close-stopped={stopped ? "" : undefined}>
                <div className={cn(SECTION_TITLE, "text-danger")}>{stopped ? "Agent stopped; worktree kept" : "Release refused"}</div>
                <div className="font-mono text-xs break-words text-ink">{blockers.detail}</div>
                {stopped && finish ? (
                  <div className="mt-2" data-close-finish="">
                    <div className="text-xs text-ink-muted" data-close-closes-pane={closesPaneFlag(kept?.stopped.closesPane !== false)} data-close-pane-gone={kept?.stopped.paneGone === true ? "" : undefined}>
                      {stoppedPaneNote(kept?.stopped.closesPane !== false, kept?.stopped.paneGone === true)}
                    </div>
                    <div className="mt-1">
                      <CommandLine command={finish} onNotice={onNotice} />
                    </div>
                  </div>
                ) : null}
                {blockers.list.length ? (
                  <ul className="mt-1 space-y-0.5">
                    {blockers.list.map((blocker, index) => (
                      <li key={index} className="font-mono text-xs break-words text-ink-muted" data-blocker={blocker.kind}>
                        {blocker.kind}: {blocker.detail}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            ) : null}

            {error ? (
              <div className={cn(SECTION, "font-mono text-xs break-words text-danger")} role="alert" data-close-error="">
                {error}
                {finish && !stopped ? (
                  <div className="mt-2 font-sans text-ink-muted" data-close-finish="">
                    Remove the kept worktree by hand when nothing holds it (never forced):
                    <div className="mt-1">
                      <CommandLine command={finish} onNotice={onNotice} />
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border-muted px-4 py-3">
            {noWorktree && !kept ? (
              // The pane runs in the main checkout: no worktree means no action, only leaving the dialog.
              <>
                <span className="flex-1" />
                <button type="button" data-close-done="" className={SECONDARY} disabled={Boolean(busy)} onClick={onDismiss}>
                  Done
                </button>
              </>
            ) : stopped ? (
              // Stopped, worktree kept: nothing to commit or discard any more; Done leaves the tree for later.
              <>
                <span className="flex-1" />
                <button type="button" data-close-done="" className={SECONDARY} disabled={Boolean(busy)} onClick={onDismiss}>
                  Done
                </button>
                <button type="button" data-close-retry="" className={PRIMARY} disabled={Boolean(busy)} onClick={() => void run("retry-close")}>
                  {spinner("retry-close")}
                  Retry close
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  data-close-discard=""
                  className={DANGER_GHOST}
                  disabled={Boolean(busy) || Boolean(editsOff) || gone || !files.length}
                  onClick={() => setConfirmDiscard(true)}
                >
                  {spinner("discard")}
                  Discard changes…
                </button>
                <span className="flex-1" />
                <button type="button" data-close-commit="" className={SECONDARY} disabled={Boolean(busy) || Boolean(editsOff) || gone || nothingToPush} onClick={commitAndPush}>
                  {spinner("commit-push")}
                  Commit and push
                </button>
                <button
                  type="button"
                  data-close-confirm=""
                  className={PRIMARY}
                  disabled={Boolean(busy) || Boolean(closeOff) || gone}
                  title={closeOff ? `Close thread · ${closeOff}` : undefined}
                  onClick={() => void run("close")}
                >
                  {spinner("close")}
                  Close thread
                </button>
              </>
            )}
          </div>
          {closeOff && live && !stopped ? (
            <div data-close-reason="" className="-mt-1.5 px-4 pb-3 text-right text-xs text-ink-faint">
              Close thread · {closeOff}
            </div>
          ) : null}
        </Dialog.Popup>
      </Dialog.Portal>

      <DiscardConfirm
        open={confirmDiscard}
        name={name}
        files={files}
        busy={busy === "discard"}
        onCancel={() => setConfirmDiscard(false)}
        onConfirm={() => void run("discard")}
      />
    </Dialog.Root>
  )
}

/** The second confirmation (§5.4, F8): every file listed, one explicit button, no type-to-confirm. */
function DiscardConfirm({
  open,
  name,
  files,
  busy,
  onCancel,
  onConfirm,
}: {
  open: boolean
  name: string
  files: WorktreeFile[]
  busy: boolean
  onCancel: () => void
  onConfirm: () => void
}): ReactNode {
  const n = files.length
  const untracked = files.some((file) => !file.tracked)
  return (
    <AlertDialog.Root open={open} onOpenChange={(next) => !next && !busy && onCancel()}>
      <AlertDialog.Portal>
        <AlertDialog.Backdrop className="fixed inset-0 z-[60] bg-black/30 dark:bg-black/50" />
        <AlertDialog.Popup
          data-testid="discard-confirm"
          style={{ top: "18vh", width: "min(27.5rem, calc(100vw - 32px))", maxHeight: "70vh" }}
          className="fixed left-1/2 z-[61] flex -translate-x-1/2 flex-col overflow-hidden rounded-[var(--thread-radius-popup)] bg-raised text-sm text-ink shadow-float outline-none"
        >
          <div className="shrink-0 px-4 pt-3.5 pb-2.5">
            <AlertDialog.Title className="text-sm font-medium">
              Discard {n} change{n === 1 ? "" : "s"} in {name}?
            </AlertDialog.Title>
            <AlertDialog.Description className="mt-1 text-xs text-ink-muted">
              These files go back to the last commit{untracked ? "; untracked ones are deleted" : ""}. This cannot be undone. Commits are kept.
            </AlertDialog.Description>
          </div>
          <ul className="thin-scrollbar min-h-0 flex-1 overflow-y-auto border-t border-border-muted px-4 py-2" data-discard-files="">
            {files.map((file) => (
              <FileRow key={file.path} file={file} />
            ))}
          </ul>
          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border-muted px-4 py-3">
            <AlertDialog.Close className={SECONDARY} disabled={busy}>
              Cancel
            </AlertDialog.Close>
            <button type="button" data-discard-confirm="" className={DANGER} disabled={busy} onClick={onConfirm}>
              {busy ? <Icon name="loader" size="xs" className="animate-spin" /> : null}
              Discard {n} file{n === 1 ? "" : "s"}
            </button>
          </div>
        </AlertDialog.Popup>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  )
}
