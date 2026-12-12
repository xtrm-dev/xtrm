// GET /api/worktree-status and POST /api/worktree-action as pure functions (XTRM-1172; design note XTRM-1078
// §3.5, §5.4, §6).
//
// The viewer reads git state itself, read-only: `git status --porcelain=v2 --branch`, and a commit count for
// "not pushed". It never runs `xt worktree release --dry-run` to read state: that path types a nudge into the
// agent's pane (CORE-2825).
//
// The actions are argv only, every git call with `--literal-pathspecs` so a file name is never read as a glob
// or a pathspec magic word:
//   commit-push: `git add -A`, `git commit -m <message>`, `git push -u origin <branch>`, three calls; the
//                repo's hooks run;
//   discard:     `git restore --staged --worktree -- <tracked files>` and `git clean -f -- <untracked files>`,
//                on exactly the listed files, each of which must be in a fresh status. Never a pathless
//                restore and never `git clean -d`;
//   unhide:      `git update-index --no-skip-worktree -- <paths>` and `--no-assume-unchanged -- <paths>`, one
//                call per flag, on the paths the fresh `ls-files -v -z` read found hidden. Release refuses such a
//                tree, and the hidden change is not in the status, so only clearing the flag can expose it;
//   close:       `xt worktree release --pane <id> --confirmed-by pi-viewer:<operator>` (CORE-2830), then
//                `kill-pane` only when release removed the tree and the pane still exists.
import { lstatSync } from "node:fs"
import { join } from "node:path"

import type { HiddenPath, ReleaseBlocker, WorktreeAction, WorktreeActionRequest, WorktreeFile } from "../src/shared/worktree.ts"

export type { HiddenPath, ReleaseBlocker, WorktreeAction, WorktreeActionRequest, WorktreeFile }

/** What `git status --porcelain=v2 --branch -z` says. */
export interface GitStatus {
  branch: string | null
  upstream: string | null
  /** Ahead of the upstream, from `# branch.ab`; null without an upstream. */
  aheadOfUpstream: number | null
  files: WorktreeFile[]
}

/** The status read: untracked files one by one, so a discard can name each (never a directory). */
export const STATUS_ARGV = ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"] as const

/**
 * The index-flag read: paths git hides from its status (XTRM-1179 follow-up). `-z` keeps a path with a newline or a
 * quote out of git's own quoting, the same reason the status read uses it.
 */
export const HIDDEN_ARGV = ["ls-files", "-v", "-z"] as const

/** The prefix of every git call: the worktree, and pathspecs read literally. */
export function gitArgv(worktree: string, args: readonly string[]): string[] {
  return ["--literal-pathspecs", "-C", worktree, ...args]
}

function glyphOf(xy: string): WorktreeFile["glyph"] {
  if (xy.includes("D")) return "D"
  if (xy.includes("R") || xy.includes("C")) return "R"
  if (xy.includes("A")) return "A"
  return "M"
}

/** The rest of a record after `n` space-separated fields: the path, which may itself hold spaces. */
function after(record: string, n: number): string {
  let at = 0
  for (let i = 0; i < n; i += 1) {
    at = record.indexOf(" ", at)
    if (at < 0) return ""
    at += 1
  }
  return record.slice(at)
}

/** Parses porcelain v2 with -z. Ignored entries (`!`) are not changes and are left out. */
export function parseStatus(text: string): GitStatus {
  const out: GitStatus = { branch: null, upstream: null, aheadOfUpstream: null, files: [] }
  const records = text.split("\0")
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i]!
    if (!record) continue
    if (record.startsWith("# branch.head ")) {
      const head = record.slice("# branch.head ".length)
      out.branch = head === "(detached)" ? null : head
    } else if (record.startsWith("# branch.upstream ")) {
      out.upstream = record.slice("# branch.upstream ".length)
    } else if (record.startsWith("# branch.ab ")) {
      const ahead = /^\+(\d+)/.exec(record.slice("# branch.ab ".length))
      if (ahead) out.aheadOfUpstream = Number(ahead[1])
    } else if (record.startsWith("1 ")) {
      out.files.push({ path: after(record, 8), glyph: glyphOf(record.slice(2, 4)), tracked: true })
    } else if (record.startsWith("2 ")) {
      // A rename or copy: the source path is the next NUL-separated record.
      const origPath = records[i + 1] ?? ""
      i += 1
      out.files.push({ path: after(record, 9), glyph: "R", origPath, tracked: true })
    } else if (record.startsWith("u ")) {
      out.files.push({ path: after(record, 10), glyph: "M", tracked: true })
    } else if (record.startsWith("? ")) {
      out.files.push({ path: record.slice(2), glyph: "??", tracked: false })
    }
  }
  return out
}

/**
 * The paths an index flag hides from `git status`, from `git ls-files -v -z`. `S` is skip-worktree, a lowercase
 * flag is assume-unchanged; every other flag (uppercase, or `M` for an unmerged entry) is an ordinary entry.
 *
 * `xt worktree release` refuses a tree that has one (`skip-worktree` blocker): the hidden difference is invisible
 * to every reader, so a removal would destroy it unannounced. The launcher sets the flag on `.specialists` links
 * it creates, and release exempts those while the link is still there; a worktree whose link went missing keeps
 * the flag and stays uncloseable until the flag is cleared.
 */
export function parseHidden(text: string): HiddenPath[] {
  const out: HiddenPath[] = []
  for (const record of text.split("\0")) {
    if (record.length < 3) continue
    const flag = record[0] ?? ""
    const path = record.slice(2)
    if (flag === "S") out.push({ path, flag: "skip-worktree" })
    else if (flag >= "a" && flag <= "z") out.push({ path, flag: "assume-unchanged" })
  }
  return out
}

/** Release's exemption for its own scaffolding (core `worktree-release.ts`): its runtime state, and the repo docs. */
const SCAFFOLD_PREFIXES = [".beads/", ".xtrm/", ".claude/", ".pi/"]
const SCAFFOLD_FILES = new Set(["AGENTS.md", "CLAUDE.md"])
const SPECIALISTS_ENTRY = /^\.specialists\/([^/]+)/

/**
 * Whether `xt worktree release` exempts a path hidden by an index flag, so Close thread must not refuse a tree it
 * would remove. Release exempts its own scaffolding: `.beads/`, `.xtrm/`, `.claude/`, `.pi/`, `AGENTS.md`,
 * `CLAUDE.md`, and a `.specialists/<sub>` file while the worktree's `.specialists/<sub>` is the launcher's link.
 * The link test here is the looser one, "a symlink at all": where the two disagree, release refuses a close the
 * dialog offered and the refusal is shown verbatim, while the reverse would leave the dialog with no way forward.
 * A `.specialists/<sub>` that is a real directory, or missing, is not exempt — the case this remediation exists for.
 */
export function releaseExemptsHidden(worktree: string, path: string): boolean {
  if (SCAFFOLD_FILES.has(path)) return true
  if (SCAFFOLD_PREFIXES.some((prefix) => path.startsWith(prefix))) return true
  const entry = SPECIALISTS_ENTRY.exec(path)
  if (!entry) return false
  try {
    return lstatSync(join(worktree, ".specialists", entry[1] ?? "")).isSymbolicLink()
  } catch {
    return false
  }
}

/**
 * The "not pushed" count without an upstream. `xt worktree release` passes a branch with no upstream when HEAD
 * is an ancestor of origin/HEAD, origin/main or origin/master, so the count is the commits not on those refs
 * (the ones that exist). With none of them, the commits on no remote ref at all.
 */
export function noUpstreamArgv(defaults: readonly string[]): string[] {
  return defaults.length ? ["rev-list", "--count", "HEAD", "--not", ...defaults] : ["rev-list", "--count", "HEAD", "--not", "--remotes"]
}
export const DEFAULT_REFS_ARGV = ["for-each-ref", "--format=%(refname)", "refs/remotes/origin/HEAD", "refs/remotes/origin/main", "refs/remotes/origin/master"] as const

const PANE = /^%\d+$/
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/
const MAX_MESSAGE = 10_000
const MAX_FILES = 2_000

/** An action body, or why it is invalid. Only the keys of each action are accepted. */
export function parseAction(body: unknown): WorktreeActionRequest | string {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return "invalid body"
  const b = body as Record<string, unknown>
  if (typeof b.paneId !== "string" || !PANE.test(b.paneId)) return "invalid pane id"
  const only = (keys: string[]) => Object.keys(b).every((key) => key === "paneId" || key === "action" || keys.includes(key))
  if (b.action === "commit-push") {
    if (!only(["message"])) return "commit-push takes paneId and message only"
    if (typeof b.message !== "string") return "message must be a string"
    const message = b.message.trim()
    if (!message) return "the commit message is empty"
    if (message.length > MAX_MESSAGE) return "the commit message is too long"
    if (CONTROL.test(message)) return "the commit message must not contain control characters"
    return { paneId: b.paneId, action: "commit-push", message }
  }
  if (b.action === "discard") {
    if (!only(["files"])) return "discard takes paneId and files only"
    if (!Array.isArray(b.files) || !b.files.length) return "files must list at least one file"
    if (b.files.length > MAX_FILES) return "too many files"
    const files: string[] = []
    for (const file of b.files) {
      if (typeof file !== "string" || !file || file.length > 4096 || file.includes("\0")) return "every file must be a path"
      if (files.includes(file)) return `${file} is listed twice`
      files.push(file)
    }
    return { paneId: b.paneId, action: "discard", files }
  }
  if (b.action === "close" || b.action === "retry-close") {
    if (!only([])) return `${b.action} takes paneId only`
    return { paneId: b.paneId, action: b.action }
  }
  if (b.action === "unhide") {
    if (!only([])) return "unhide takes paneId only"
    return { paneId: b.paneId, action: "unhide" }
  }
  return "action must be commit-push, discard, unhide, close or retry-close"
}

export type StepsPlan = { ok: true; steps: string[][] } | { ok: false; code: number; reason: string }

/** A branch name git would accept as a push target, and that no argv could read as a flag. */
const BRANCH = /^[A-Za-z0-9._/][A-Za-z0-9._/+-]{0,254}$/

/** Commit and push as three argv calls (§5.4). With a clean tree only the push runs. */
export function commitPushSteps(status: Pick<GitStatus, "branch" | "files">, message: string): StepsPlan {
  if (!status.branch) return { ok: false, code: 409, reason: "HEAD is detached; there is no branch to push" }
  if (!BRANCH.test(status.branch) || status.branch.includes("..")) return { ok: false, code: 409, reason: `branch ${status.branch} cannot be pushed from here` }
  const steps: string[][] = []
  if (status.files.length) steps.push(["add", "-A"], ["commit", "-m", message])
  steps.push(["push", "-u", "origin", status.branch])
  return { ok: true, steps }
}

/**
 * Discard on exactly the listed files (§3.5, journal seq 4). Every file must be a change in the fresh status;
 * a rename restores its source too. Tracked files go to `git restore --staged --worktree`, untracked ones to
 * `git clean -f`; there is never a call without paths.
 */
export function discardSteps(status: Pick<GitStatus, "files">, files: readonly string[]): StepsPlan {
  const byPath = new Map(status.files.map((file) => [file.path, file]))
  const tracked: string[] = []
  const untracked: string[] = []
  for (const path of files) {
    const file = byPath.get(path)
    if (!file) return { ok: false, code: 409, reason: `${path} is not a change in the worktree now; reopen the dialog` }
    if (!file.tracked) untracked.push(path)
    else {
      tracked.push(path)
      if (file.origPath && !tracked.includes(file.origPath)) tracked.push(file.origPath)
    }
  }
  const steps: string[][] = []
  if (tracked.length) steps.push(["restore", "--staged", "--worktree", "--", ...tracked])
  if (untracked.length) steps.push(["clean", "-f", "--", ...untracked])
  return { ok: true, steps }
}

/**
 * Clearing the index flags on exactly the listed paths, one argv call per flag. `update-index` keeps only the last
 * mode flag it is given, so one call carrying both `--no-skip-worktree` and `--no-assume-unchanged` clears one of
 * them and silently leaves the other (checked against git 2.47). Every path must still be hidden in the fresh read,
 * as a discard's must still be a change.
 */
export function unhideSteps(hidden: readonly HiddenPath[], files: readonly string[]): StepsPlan {
  const flags = new Map(hidden.map((entry) => [entry.path, entry.flag]))
  const skip: string[] = []
  const assume: string[] = []
  for (const path of files) {
    const flag = flags.get(path)
    if (!flag) return { ok: false, code: 409, reason: `${path} is not hidden in the worktree now; reopen the dialog` }
    if (flag === "skip-worktree") skip.push(path)
    else assume.push(path)
  }
  const steps: string[][] = []
  if (skip.length) steps.push(["update-index", "--no-skip-worktree", "--", ...skip])
  if (assume.length) steps.push(["update-index", "--no-assume-unchanged", "--", ...assume])
  return { ok: true, steps }
}

/**
 * The unhide plan for a fresh status (XTRM-1179 follow-up): clear every flag the read found. The paths are the
 * server's own, never the client's, exactly as Retry close takes its path from the record. A tree with nothing
 * hidden has nothing to clear, and that is a refusal rather than an empty success.
 */
export function unhidePlan(status: { hidden: readonly HiddenPath[] }): StepsPlan {
  if (!status.hidden.length) return { ok: false, code: 409, reason: "the worktree has no path hidden by skip-worktree or assume-unchanged; reopen the dialog" }
  return unhideSteps(status.hidden, status.hidden.map((entry) => entry.path))
}

/**
 * The actor release records: `pi-viewer:<operator>`, in the characters release accepts. The prefix keeps
 * the pre-rename name (XTRM-1219): release history and audit lines already record this actor, and a change
 * would make the same operator appear as two actors.
 */
export function releaseActor(operator: string): string {
  const name = operator.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 64)
  return `pi-viewer:${name || "operator"}`
}

/** The release argv (CORE-2830). The launcher is the constant `xt`; nothing in it comes from the body but the pane id. */
export function releaseArgv(paneId: string, actor: string): string[] {
  return ["xt", "worktree", "release", "--pane", paneId, "--confirmed-by", actor]
}

/** `list-panes -a -F` format and reader for the pane ids and their process ids. */
export const PANE_PIDS_FORMAT = "#{pane_id}\t#{pane_pid}"
export function panePids(text: string): Map<string, number> {
  const pids = new Map<string, number>()
  for (const line of text.split("\n")) {
    const [id, pid] = line.split("\t")
    if (id && /^%\d+$/.test(id) && /^\d+$/.test(pid ?? "")) pids.set(id, Number(pid))
  }
  return pids
}

/**
 * The Retry close argv (CORE-2841): release by path, the retry core names for a tree a failed release kept. The
 * path is never the client's: it is the tree this server's own close recorded for the pane (server/kept-trees.ts).
 */
export function retryArgv(worktree: string, actor: string): string[] {
  return ["xt", "worktree", "release", "--worktree", worktree, "--confirmed-by", actor]
}

export interface ReleaseOutcome {
  action: string
  detail: string
  worktree: string | null
  blockers: ReleaseBlocker[]
}

/**
 * Reads release's stdout: one JSON object (pretty-printed) with action, detail, worktree, branch and
 * blockers. Without one, release failed before it decided; its last line stands in.
 */
export function readRelease(stdout: string, stderr: string, exit: number | null): ReleaseOutcome {
  const start = stdout.indexOf("{")
  const end = stdout.lastIndexOf("}")
  if (start >= 0 && end > start) {
    try {
      const o = JSON.parse(stdout.slice(start, end + 1)) as Record<string, unknown>
      if (typeof o.action === "string") {
        const blockers = Array.isArray(o.blockers)
          ? o.blockers
              .filter((b): b is Record<string, unknown> => typeof b === "object" && b !== null)
              .map((b) => ({
                kind: String(b.kind ?? ""),
                detail: String(b.detail ?? "").slice(0, 600),
                paths: Array.isArray(b.paths) ? b.paths.filter((p): p is string => typeof p === "string").slice(0, 50) : [],
              }))
          : []
        return { action: o.action, detail: String(o.detail ?? "").slice(0, 600), worktree: typeof o.worktree === "string" ? o.worktree : null, blockers }
      }
    } catch {
      // fall through to the text
    }
  }
  const text = `${stdout}\n${stderr}`.split("\n").map((line) => line.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").trim()).filter(Boolean)
  return { action: "failed", detail: (text.at(-1) ?? `xt exited ${exit ?? -1} and printed nothing`).slice(0, 600), worktree: null, blockers: [] }
}

/**
 * What a close did, from release's typed action (§5.4, core CORE-2841). Release exits non-zero for every action
 * but released and checked; an outcome it printed is a result whatever the exit code.
 *   released:     the tree is gone (the pane is then killed if it still exists);
 *   stopped-kept: `stopped-not-removed`: release stopped the agent (its respawn and the stop of the agent's
 *                 process tree) and then could not remove the tree. The pane is never killed in this state; the
 *                 dialog offers Retry close (release by path) and the copyable command;
 *   refused:      `refused`, `not-a-worktree`, `nudged` or any other action: nothing was removed; the refusal and
 *                 its blockers are shown verbatim;
 *   failed:       release printed no outcome.
 */
export type CloseState = "released" | "stopped-kept" | "refused" | "failed"

/** A path as one shell word: single-quoted when it holds anything but safe characters. */
function shellWord(text: string): string {
  return /^[A-Za-z0-9_./@%+=:,-]+$/.test(text) ? text : `'${text.replace(/'/g, "'\\''")}'`
}

/**
 * The command that finishes a stopped-kept close by hand (lead ruling, CORE-2841): the same non-forced
 * removal release runs, from the main checkout. It fails safely while anything still holds the tree.
 */
export function finishCommand(mainCheckout: string, worktree: string): string {
  return `git -C ${shellWord(mainCheckout)} worktree remove ${shellWord(worktree)}`
}

/**
 * The pane-pid signal and the refusal-text fallback of XTRM-1172 are gone: release names this state itself since
 * CORE-2841 (core 43940b90). A release older than that reports its post-respawn refusals as `refused`.
 */
export function closeState(outcome: Pick<ReleaseOutcome, "action">): CloseState {
  if (outcome.action === "released") return "released"
  if (outcome.action === "stopped-not-removed") return "stopped-kept"
  if (outcome.action === "failed") return "failed"
  return "refused"
}

/**
 * The main-checkout guard (#534 review): a linked worktree's git dir differs from the common dir; a main
 * checkout has them equal. Git answers for the directory itself, so a symlinked or bind-mounted spelling of the
 * path cannot pass for a linked worktree. Input: `rev-parse --path-format=absolute --git-dir --git-common-dir`.
 */
export const GIT_DIRS_ARGV = ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"] as const
/** The two paths that argv prints: the directory's git dir, then its common dir ('' when git printed one line). */
function gitDirs(revParse: string): [string, string] {
  const [gitDir = "", commonDir = ""] = revParse.trim().split("\n").map((line) => line.trim().replace(/\/+$/, ""))
  return [gitDir, commonDir]
}
export function isLinkedWorktree(revParse: string): boolean {
  const [gitDir, commonDir] = gitDirs(revParse)
  return !!gitDir && !!commonDir && gitDir !== commonDir
}

/**
 * The common git dir a worktree belongs to, from the same argv (#537 review): a kept record's main checkout is
 * re-derived from its tree with it, so a record whose root moved or was tampered with cannot release elsewhere.
 */
export function commonDirOf(revParse: string): string | null {
  const [, commonDir] = gitDirs(revParse)
  return commonDir || null
}

/**
 * The third step of a close (§5.4): kill the pane only when release removed the tree (its action is
 * `released` and the path is gone from disk) and the pane still exists. Release respawns the pane into the
 * main checkout first, so a released pane is a shell that would otherwise stay behind.
 */
export function shouldKillPane(outcome: ReleaseOutcome, treeExists: boolean, paneExists: boolean): boolean {
  return outcome.action === "released" && !treeExists && paneExists
}

/** The audit form of a commit: the message is stored as its length and hash, never its text (§7). */
export function auditGitArgv(worktree: string, steps: readonly string[][], hash: (text: string) => string): string[] {
  return steps.flatMap((step, i) => {
    const args = step[0] === "commit" ? ["commit", "-m", `<message len=${step[2]!.length} sha256=${hash(step[2]!)}>`] : step
    return [...(i ? [";"] : []), "git", ...gitArgv(worktree, args)]
  })
}
