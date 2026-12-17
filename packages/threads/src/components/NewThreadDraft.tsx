import { CheckIcon, ChevronDownIcon, CopyIcon, CornerDownLeftIcon, LoaderCircleIcon, XIcon } from "lucide-react"
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react"

import { fetchIssue, fetchIssues, fetchProjects, fetchRepo, fetchTopology, launchThread, type LaunchAnswer, type TopologyPayload } from "@/lib/api"
import { copyText } from "@/lib/clipboard"
import {
  argvOf,
  launchBlocked,
  modelAllowed,
  modelPlaceholder,
  modelSuggestions,
  placementBlocked,
  placementLabel,
  placementSentence,
  promptLocked,
  requestOf,
  RUNTIME_LABEL,
  atMainCheckout,
  mainCheckouts,
  withIssue,
  withRepo,
  withRole,
  withRuntime,
  type Draft,
  type DraftPrefs,
} from "@/lib/draft"
import { issueKeyFromQuery, issueStatusId, keyPrefix, pickIssues, projectForRoot, STATUS_LABEL, type IssueProject, type IssueRow } from "@/lib/issue-search"
import { cn } from "@/lib/utils"
import { placementRefusal, refusalText, RUNTIMES, shellLine, type LaunchPlacement } from "@/shared/launch"

// The new-thread draft (XTRM-1163; design note XTRM-1078 §5.3): hero, where-row, the composer box,
// who-row, Command disclosure, then the launch card, as one block centred in the main pane. It launches in a
// new session, a new window or a pane (XTRM-1165, after CORE-2826); codex takes a new session only, and a
// choice it cannot take is listed disabled with the reason (§3.3, CORE-2829).

/** xt attach cannot return an outcome object yet (lead ruling 2026-11-28, CORE-2833). */
const ATTACH_REASON = "needs xt attach --json (CORE-2833)"
const PICKER_SEARCH_AT = 8

interface Row {
  id: string
  label: string
  detail?: string
  mono?: boolean
  disabled?: boolean
  heading?: string
  selected?: boolean
  onSelect?: () => void
}

/** A picker trigger plus its upward popover (the composer's agent-menu anatomy, Composer.tsx). */
function Picker({
  name,
  value,
  changed,
  rows,
  footer,
  search,
  open,
  onOpen,
  disabled,
  wide,
}: {
  name: string
  value: string
  changed: boolean
  rows: Row[]
  footer?: ReactNode
  search?: { query: string; onQuery: (q: string) => void; placeholder: string }
  open: boolean
  onOpen: (open: boolean) => void
  disabled?: boolean
  wide?: boolean
}) {
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const away = (event: PointerEvent) => {
      if (!box.current?.contains(event.target as Node)) onOpen(false)
    }
    document.addEventListener("pointerdown", away)
    return () => document.removeEventListener("pointerdown", away)
  }, [open, onOpen])
  const showSearch = search && (rows.length > PICKER_SEARCH_AT || search.query)
  return (
    <div ref={box} className="relative min-w-0" data-picker={name}>
      <button
        type="button"
        disabled={disabled}
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={`${name}: ${value}`}
        onClick={() => onOpen(!open)}
        onKeyDown={(event) => {
          if (event.key === "Escape" && open) {
            event.stopPropagation()
            onOpen(false)
          }
        }}
        className={cn(
          "flex min-w-0 items-center gap-1 rounded-md text-base transition-colors hover:text-ink disabled:opacity-50",
          changed ? "text-ink" : "text-ink-muted",
        )}
      >
        <span className="max-w-56 truncate">{value}</span>
        <ChevronDownIcon className="size-[0.8125rem] shrink-0" />
      </button>
      {open ? (
        <div
          role="listbox"
          aria-label={name}
          data-picker-menu={name}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.stopPropagation()
              onOpen(false)
            }
          }}
          className={cn(
            "absolute bottom-full left-0 z-30 mb-2 flex max-h-72 w-max min-w-56 flex-col rounded-[var(--thread-radius-popup)] bg-raised p-1 shadow-float",
            wide ? "max-w-[min(30rem,calc(100vw-2rem))]" : "max-w-[min(22rem,calc(100vw-2rem))]",
          )}
        >
          {showSearch ? (
            <input
              autoFocus
              value={search.query}
              onChange={(event) => search.onQuery(event.target.value)}
              placeholder={search.placeholder}
              className="mx-1 mt-1 mb-1 h-8 shrink-0 rounded-md bg-control px-2 text-sm text-ink placeholder:text-ink-faint focus:outline-none"
            />
          ) : null}
          <div className="scrollbar-thin min-h-0 overflow-y-auto">
            {rows.map((row) =>
              row.heading ? (
                <div key={row.id} className="px-2.5 pt-2 pb-1 text-xs text-ink-faint">
                  {row.heading}
                </div>
              ) : (
                <button
                  key={row.id}
                  type="button"
                  role="option"
                  aria-selected={row.selected ?? false}
                  aria-disabled={row.disabled || undefined}
                  data-row={row.id}
                  onClick={() => {
                    if (row.disabled) return
                    row.onSelect?.()
                    onOpen(false)
                  }}
                  className={cn(
                    "flex w-full items-start gap-2 rounded-md px-2.5 py-1.5 text-left",
                    row.disabled ? "cursor-default opacity-50" : "hover:bg-hover",
                  )}
                >
                  <span className="mt-0.5 flex size-3.5 shrink-0 items-center justify-center text-ink">
                    {row.selected ? <CheckIcon className="size-3.5" /> : null}
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-sm text-ink">{row.label}</span>
                    {row.detail ? (
                      <span className={cn("truncate text-xs text-ink-faint", row.mono && "font-mono")}>{row.detail}</span>
                    ) : null}
                  </span>
                </button>
              ),
            )}
          </div>
          {footer}
        </div>
      ) : null}
    </div>
  )
}

/** A text field inside a popover footer: Enter applies it. */
function FieldFooter({ label, placeholder, initial, onApply, mono }: { label: string; placeholder: string; initial: string; onApply: (value: string) => void; mono?: boolean }) {
  const [value, setValue] = useState(initial)
  return (
    <label className="mt-1 flex flex-col gap-1 border-t border-border-muted px-2.5 pt-2 pb-1.5">
      <span className="text-xs text-ink-faint">{label}</span>
      <input
        value={value}
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault()
            onApply(value.trim())
          }
        }}
        placeholder={placeholder}
        className={cn("h-8 rounded-md bg-control px-2 text-sm text-ink placeholder:text-ink-faint focus:outline-none", mono && "font-mono")}
      />
    </label>
  )
}

type Phase = { kind: "idle" } | { kind: "starting"; at: number } | { kind: "failed"; answer: LaunchAnswer | null; error: string | null }

/**
 * The launch card's reason for a failure that is not a placement refusal: xt's outcome code and summary;
 * without an outcome object (CORE-2828), the exit status and xt's own line; else the request error.
 */
function failureText(failure: { answer: LaunchAnswer | null; error: string | null }): string {
  const answer = failure.answer
  if (!answer) return failure.error ?? "launch failed"
  if (answer.reason_code) return `${answer.reason_code}: ${answer.summary}`
  return `exit ${answer.exit}, no outcome: ${answer.summary}`
}

export function NewThreadDraft({
  draft,
  onChange,
  prefs,
  onClose,
  onLaunched,
  onNotice,
  onStarting,
}: {
  draft: Draft
  /** A draft, or an update of the current one (the repo read lands after the operator may have typed). */
  onChange: (next: Draft | ((current: Draft) => Draft)) => void
  prefs: DraftPrefs
  onClose: () => void
  onLaunched: (answer: LaunchAnswer, draft: Draft) => void
  /** Short results for the user: a copy that worked or failed (the XTRM-1162 copy path). */
  onNotice?: (message: string) => void
  /** The launch is running (true) or has failed and the draft is editable again (false): the draft row's spinner. */
  onStarting?: (starting: boolean) => void
}) {
  const [open, setOpen] = useState<string | null>(null)
  const [topology, setTopology] = useState<TopologyPayload | null>(null)
  const [projects, setProjects] = useState<IssueProject[] | null>(null)
  const [projectsError, setProjectsError] = useState<string | null>(null)
  const [issues, setIssues] = useState<IssueRow[] | null>(null)
  // A failed board read is an error with Retry, never an empty board (#529 review finding 2).
  const [issuesError, setIssuesError] = useState<string | null>(null)
  const [issuesTick, setIssuesTick] = useState(0)
  // The repo the cwd belongs to: its main checkout, so a worktree finds its project (§5.3 Issue picker 1).
  const [repo, setRepo] = useState<{ cwd: string; root: string | null; error: string | null } | null>(null)
  // Every path the picker may list, read to its main checkout (null: not in git). XTRM-1173: the picker offers
  // main checkouts only, and remembered repos from before the fix may be linked worktrees.
  const [roots, setRoots] = useState<Record<string, string | null>>({})
  // Why a path's read failed, shown on its row; and one read per path, shared by the cwd and the remembered
  // repos, so the current cwd is read once on mount (#533 review).
  const [rootErrors, setRootErrors] = useState<Record<string, string>>({})
  const rootReads = useRef(new Map<string, Promise<{ root: string }>>())
  const readRoot = (path: string) => {
    let read = rootReads.current.get(path)
    if (!read) {
      read = fetchRepo(path)
      rootReads.current.set(path, read)
    }
    return read
  }
  const [issueQuery, setIssueQuery] = useState("")
  const [typedIssue, setTypedIssue] = useState<{ ref: string; row: IssueRow | null; error: string | null } | null>(null)
  const [query, setQuery] = useState("")
  const [phase, setPhase] = useState<Phase>({ kind: "idle" })
  const [now, setNow] = useState(Date.now())
  const [showCommand, setShowCommand] = useState(false)
  const [copied, setCopied] = useState(false)
  const box = useRef<HTMLTextAreaElement>(null)
  const locked = phase.kind === "starting"

  useEffect(() => {
    void fetchTopology().then(setTopology, () => setTopology({ windows: [], roles: [], repos: [], errors: ["topology unavailable"] }))
    void fetchProjects().then(
      (answer) => setProjects(answer.projects),
      (error: unknown) => setProjectsError(error instanceof Error ? error.message : String(error)),
    )
    box.current?.focus()
  }, [])

  useEffect(() => {
    if (phase.kind !== "starting") return
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [phase.kind])

  useEffect(() => {
    if (!draft.cwd) {
      setRepo(null)
      return
    }
    let live = true
    const asked = draft.cwd
    void readRoot(asked).then(
      (answer) => {
        setRoots((known) => ({ ...known, [asked]: answer.root }))
        if (!live) return
        setRepo({ cwd: asked, root: answer.root, error: null })
        // A linked worktree becomes its main checkout: xt runs there (XTRM-1173), and the draft says so.
        if (answer.root !== asked) onChange((current) => atMainCheckout(current, asked, answer.root))
      },
      (error: unknown) => {
        const reason = error instanceof Error ? error.message : String(error)
        setRoots((known) => ({ ...known, [asked]: null }))
        setRootErrors((known) => ({ ...known, [asked]: reason }))
        if (live) setRepo({ cwd: asked, root: null, error: reason })
      },
    )
    return () => {
      live = false
    }
    // The read depends on the cwd only; onChange applies to the draft as it is when the answer lands.
  }, [draft.cwd])

  // The remembered repos, read to their main checkouts once each.
  useEffect(() => {
    let live = true
    for (const path of prefs.repos) {
      if (path in roots) continue
      void readRoot(path).then(
        (answer) => live && setRoots((known) => ({ ...known, [path]: answer.root })),
        (error: unknown) => {
          if (!live) return
          setRoots((known) => ({ ...known, [path]: null }))
          setRootErrors((known) => ({ ...known, [path]: error instanceof Error ? error.message : String(error) }))
        },
      )
    }
    return () => {
      live = false
    }
  }, [prefs.repos])

  const root = repo?.cwd === draft.cwd ? repo.root : null
  const repoError = repo?.cwd === draft.cwd ? repo.error : null
  const repoName = (root ?? draft.cwd).split("/").filter(Boolean).pop() ?? ""
  const project = useMemo(() => (root ? projectForRoot(projects ?? undefined, root) : null), [projects, root])

  useEffect(() => {
    setIssues(null)
    setIssuesError(null)
    if (!project) return
    let live = true
    void fetchIssues(project.id).then(
      (answer) => live && setIssues(answer.issues),
      (error: unknown) => live && setIssuesError(error instanceof Error ? error.message : String(error)),
    )
    return () => {
      live = false
    }
  }, [project, issuesTick])

  // A typed key from another project, or with no project, resolves through `sb issue show` (§5.3 items 3, 4).
  const typedKey = issueKeyFromQuery(issueQuery)
  useEffect(() => {
    if (!typedKey || issues?.some((row) => row.ref === typedKey)) {
      setTypedIssue(null)
      return
    }
    let live = true
    setTypedIssue({ ref: typedKey, row: null, error: null })
    const id = window.setTimeout(() => {
      void fetchIssue(typedKey).then(
        (answer) => live && setTypedIssue({ ref: typedKey, row: answer.issue, error: null }),
        (error: unknown) => live && setTypedIssue({ ref: typedKey, row: null, error: error instanceof Error ? error.message : String(error) }),
      )
    }, 250)
    return () => {
      live = false
      window.clearTimeout(id)
    }
  }, [typedKey, issues])

  const roles = topology?.roles ?? []
  const set = (next: Draft) => {
    if (!locked) onChange(next)
  }
  const blocked = launchBlocked(draft) ?? (repoError ? `Not a git repository: ${draft.cwd}` : null)
  const argv = argvOf(draft)
  const windowName = (session: string, index: number) => topology?.windows.find((w) => w.session === session && w.index === index)?.name
  const currentWindowName = draft.placement.kind === "pane" ? windowName(draft.placement.session, draft.placement.window) : undefined

  async function launch() {
    if (blocked || locked) return
    setOpen(null)
    setPhase({ kind: "starting", at: Date.now() })
    setNow(Date.now())
    onStarting?.(true)
    try {
      const answer = await launchThread(requestOf(draft))
      if (answer.status === "ok") onLaunched(answer, draft)
      else {
        setPhase({ kind: "failed", answer, error: null })
        onStarting?.(false)
      }
    } catch (error) {
      setPhase({ kind: "failed", answer: null, error: error instanceof Error ? error.message : String(error) })
      onStarting?.(false)
    }
  }
  // --- Picker rows ------------------------------------------------------------------------------

  /** A failed source is said in the picker it feeds (#529 review finding 2). */
  const sourceErrors: Row[] = (topology?.errors ?? []).map((error, i) => ({ id: `err:${i}`, label: "", heading: `Unavailable: ${error}` }))

  const placementRows: Row[] = (() => {
    const rows: Row[] = [
      ...sourceErrors,
      {
        id: "session",
        label: "New session",
        detail: "Thread name names the session",
        selected: draft.placement.kind === "session",
        onSelect: () => set({ ...draft, placement: { kind: "session" } }),
      },
    ]
    // Windows come from tmux itself, so windows without an agent are listed too (§3.1).
    // Each row asks the same rule the route applies (placementRefusal), so the picker and the route agree.
    const choose = (placement: LaunchPlacement) => () => set({ ...draft, placement })
    const sessions = [...new Set((topology?.windows ?? []).map((w) => w.session))]
    for (const session of sessions) {
      rows.push({ id: `h:${session}`, label: "", heading: session })
      const window: LaunchPlacement = { kind: "window", session }
      const windowRefusal = placementRefusal(draft.runtime, window)
      rows.push({
        id: `w:${session}`,
        label: `New window in ${session}`,
        detail: windowRefusal ?? undefined,
        disabled: Boolean(windowRefusal),
        selected: draft.placement.kind === "window" && draft.placement.session === session,
        onSelect: choose(window),
      })
      for (const w of topology!.windows.filter((x) => x.session === session)) {
        const pane: LaunchPlacement = { kind: "pane", session, window: w.index }
        const paneRefusal = placementRefusal(draft.runtime, pane)
        rows.push({
          id: `p:${session}:${w.index}`,
          label: `Add pane to ${w.name || `window ${w.index}`}`,
          detail: paneRefusal ?? `${session}:${w.index} · ${w.panes} ${w.panes === 1 ? "pane" : "panes"}`,
          mono: !paneRefusal,
          disabled: Boolean(paneRefusal),
          selected: draft.placement.kind === "pane" && draft.placement.session === session && draft.placement.window === w.index,
          onSelect: choose(pane),
        })
      }
    }
    return rows
  })()

  // topology.repos are main checkouts already (the server reads them with mainRootOf).
  const repos = mainCheckouts([...(draft.cwd ? [draft.cwd] : []), ...prefs.repos, ...(topology?.repos ?? [])], (path) =>
    topology?.repos.includes(path) ? path : roots[path],
  )
  const repoRows: Row[] = repos.map((path) => ({
    id: path,
    label: path.split("/").filter(Boolean).pop() ?? path,
    // A remembered path that is no longer a git repository keeps its row, with the reason (#533 review).
    detail: rootErrors[path] ? `${path}: ${rootErrors[path]}` : path,
    mono: true,
    selected: path === draft.cwd,
    onSelect: () => set(withRepo(draft, path)),
  }))

  const worktreeRows: Row[] = [
    { id: "default", label: "New worktree from the default branch", selected: !draft.base, onSelect: () => set({ ...draft, base: "" }) },
    { id: "existing", label: "Existing worktree", detail: ATTACH_REASON, disabled: true },
  ]

  const runtimeRows: Row[] = RUNTIMES.map((runtime) => {
    const reason = placementBlocked(draft.placement, runtime)
    return {
      id: runtime,
      label: RUNTIME_LABEL[runtime],
      detail: reason ?? undefined,
      disabled: Boolean(reason) && runtime !== draft.runtime,
      selected: runtime === draft.runtime,
      onSelect: () => set(withRuntime(draft, runtime)),
    }
  })

  const roleRows: Row[] = (() => {
    const q = query.trim().toLowerCase()
    const match = (r: { name: string; description: string }) => !q || r.name.toLowerCase().includes(q) || r.description.toLowerCase().includes(q)
    const rows: Row[] = [...sourceErrors, { id: "none", label: "None", detail: "A plain session", selected: !draft.role, onSelect: () => set(withRole(draft, "")) }]
    const byCategory = new Map<string, typeof roles>()
    for (const role of roles.filter(match)) byCategory.set(role.category, [...(byCategory.get(role.category) ?? []), role])
    for (const [category, list] of [...byCategory].sort(([a], [b]) => a.localeCompare(b))) {
      rows.push({ id: `h:${category}`, label: "", heading: category })
      for (const role of list) rows.push({ id: role.name, label: role.name, detail: role.description, selected: role.name === draft.role, onSelect: () => set(withRole(draft, role.name)) })
    }
    return rows
  })()

  const modelRows: Row[] = [
    { id: "default", label: modelPlaceholder(draft, roles), selected: !draft.model, onSelect: () => set({ ...draft, model: "" }) },
    ...modelSuggestions(draft.runtime, roles, prefs.models).map((model) => ({
      id: model,
      label: model,
      mono: true,
      selected: model === draft.model,
      onSelect: () => set({ ...draft, model }),
    })),
  ]

  const issueRows: Row[] = (() => {
    const rows: Row[] = [{ id: "none", label: "No issue", selected: !draft.issue, onSelect: () => set(withIssue(draft, "")) }]
    if (issuesError) rows.push({ id: "retry", label: "Retry reading the board", detail: issuesError, onSelect: () => setIssuesTick((n) => n + 1) })
    const line2 = (row: IssueRow) => [STATUS_LABEL[issueStatusId(row)], row.parentRef ? `in ${row.parentRef}` : null].filter(Boolean).join(" · ")
    if (typedIssue) {
      const other = project && keyPrefix(typedIssue.ref) !== project.prefix ? `belongs to ${keyPrefix(typedIssue.ref)}, not this repo's project` : null
      rows.push({
        id: `typed:${typedIssue.ref}`,
        label: typedIssue.row ? `${typedIssue.ref}  ${typedIssue.row.title}` : typedIssue.ref,
        detail: typedIssue.error ?? (typedIssue.row ? [line2(typedIssue.row), other].filter(Boolean).join(" · ") : "Looking up…"),
        disabled: !typedIssue.row,
        selected: draft.issue === typedIssue.ref,
        onSelect: () => set(withIssue(draft, typedIssue.ref)),
      })
    }
    for (const row of pickIssues(issues ?? [], issueQuery)) {
      rows.push({ id: row.ref, label: `${row.ref}  ${row.title}`, detail: line2(row), selected: row.ref === draft.issue, onSelect: () => set(withIssue(draft, row.ref)) })
    }
    return rows
  })()

  const issueHeader = project
    ? `${project.name} · ${project.id}${issuesError ? ` · the board could not be read: ${issuesError}` : issues ? ` · type to search ${issues.length} issues` : " · loading…"}`
    : repoError
      ? "Not a git repository: type a key"
      : projects
      ? "No Substrate project for this repo: type a key"
      : projectsError
        ? `Projects unavailable: ${projectsError}`
        : "Loading projects…"

  const picker = (name: string) => ({
    open: open === name,
    onOpen: (next: boolean) => {
      setQuery("")
      setOpen(next ? name : null)
    },
    disabled: locked,
  })

  const elapsed = phase.kind === "starting" ? Math.max(0, Math.round((now - phase.at) / 1000)) : 0
  const failure = phase.kind === "failed" ? phase : null
  // A placement xt refused (CORE-2826) reads in plain words; the code follows, for the record.
  const refusal = refusalText(failure?.answer?.reason_code)

  return (
    <div data-testid="new-thread-draft" className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div className="xtrm-lane-padded mx-auto my-auto flex w-full flex-col gap-3 px-3 py-8 sm:px-12">
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <h1 className="text-base font-semibold text-ink">New thread</h1>
            <p data-draft-sentence="" className="text-sm text-ink-muted">
              {placementSentence(draft.placement, currentWindowName)}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={locked}
            aria-label="Close the draft"
            className="rounded-md p-1 text-ink-muted hover:bg-hover hover:text-ink disabled:opacity-40"
          >
            <XIcon className="size-4" />
          </button>
        </div>

        <div data-draft-where="" className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3">
          <Picker
            name="Placement"
            value={placementLabel(draft.placement, currentWindowName)}
            changed={draft.placement.kind !== "session"}
            rows={placementRows}
            wide
            footer={
              draft.placement.kind === "window" ? (
                <FieldFooter
                  key={draft.placement.session}
                  label="Window name (--window-name)"
                  placeholder="xt names it"
                  initial={draft.placement.windowName ?? ""}
                  onApply={(value) => draft.placement.kind === "window" && (set({ ...draft, placement: { ...draft.placement, windowName: value || undefined } }), setOpen(null))}
                />
              ) : undefined
            }
            {...picker("placement")}
          />
          <Picker
            name="Repo"
            value={repoError ? `${repoName}: not a git repository` : repoName || "Choose a repository"}
            changed={Boolean(repoError)}
            rows={repoRows}
            wide
            footer={<FieldFooter label="Other path…" placeholder="/absolute/path/in/a/git/repo" initial="" mono onApply={(value) => value.startsWith("/") && (set(withRepo(draft, value)), setOpen(null))} />}
            {...picker("repo")}
          />
          <Picker
            name="Worktree"
            value={draft.base ? `New worktree from ${draft.base}` : "New worktree"}
            changed={Boolean(draft.base)}
            rows={worktreeRows}
            footer={<FieldFooter label="New worktree from… (--base)" placeholder="origin/stable" initial={draft.base} mono onApply={(value) => (set({ ...draft, base: value }), setOpen(null))} />}
            {...picker("worktree")}
          />
          <Picker
            name="Name"
            value={draft.name || "Random name"}
            changed={Boolean(draft.name)}
            rows={[{ id: "random", label: "Random name", detail: "xt picks one", selected: !draft.name, onSelect: () => set({ ...draft, name: "" }) }]}
            footer={<FieldFooter label="Thread name (branch xt/<name>)" placeholder="fix-login" initial={draft.name} mono onApply={(value) => (set({ ...draft, name: value }), setOpen(null))} />}
            {...picker("name")}
          />
        </div>

        <div className={cn("xtrm-composer-box relative flex flex-col rounded-[var(--thread-radius-composer)]", locked && "opacity-70")}>
          <div className="flex items-end gap-2 p-3">
            <textarea
              ref={box}
              data-draft-input=""
              rows={1}
              value={promptLocked(draft) ? "" : draft.prompt}
              disabled={locked || promptLocked(draft)}
              placeholder={promptLocked(draft) ? "The issue is the prompt" : "Describe the task, or leave empty to start idle"}
              onChange={(event) => set({ ...draft, prompt: event.target.value })}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault()
                  void launch()
                }
                if (event.key === "Escape" && !draft.prompt) {
                  event.preventDefault()
                  onClose()
                }
              }}
              className="scrollbar-thin block max-h-52 min-h-[calc(1lh+0.5rem)] min-w-0 flex-1 resize-none bg-transparent px-0 pt-[3.25px] pb-[4.75px] text-[1rem] leading-6 text-ink placeholder:text-ink-muted focus:outline-none"
            />
            <button
              type="button"
              data-draft-launch=""
              onClick={() => void launch()}
              disabled={Boolean(blocked) || locked}
              aria-label={blocked ? `Launch: ${blocked}` : "Launch"}
              title={blocked ?? "Launch (Enter)"}
              className="flex size-8 shrink-0 items-center justify-center rounded-md text-github transition-[color,opacity] outline-none hover:text-github-hover focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-30"
            >
              {locked ? <LoaderCircleIcon className="size-4 animate-spin" /> : <CornerDownLeftIcon className="size-4" />}
            </button>
          </div>
        </div>
        {blocked && placementBlocked(draft.placement, draft.runtime) ? (
          <p data-draft-blocked="" className="px-3 text-xs text-ink-muted">
            {placementLabel(draft.placement, currentWindowName)} is disabled: {blocked}. Choose New session or another runtime.
          </p>
        ) : null}

        <div data-draft-who="" className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3">
          <Picker name="Runtime" value={RUNTIME_LABEL[draft.runtime]} changed={draft.runtime !== "claude"} rows={runtimeRows} {...picker("runtime")} />
          <Picker
            name="Role"
            value={draft.role || "No role"}
            changed={Boolean(draft.role)}
            rows={roleRows}
            wide
            search={{ query, onQuery: setQuery, placeholder: "Search roles" }}
            {...picker("role")}
          />
          <Picker
            name="Model"
            value={draft.model || modelPlaceholder(draft, roles)}
            changed={Boolean(draft.model)}
            rows={modelRows}
            wide
            footer={<FieldFooter label="Model (free text)" placeholder={modelPlaceholder(draft, roles)} initial={draft.model} mono onApply={(value) => (set({ ...draft, model: modelAllowed(draft.runtime, value) ? value : "" }), setOpen(null))} />}
            {...picker("model")}
          />
          <Picker
            name="Issue"
            value={draft.issue || "No issue"}
            changed={Boolean(draft.issue)}
            rows={[{ id: "h:project", label: "", heading: issueHeader }, ...issueRows]}
            wide
            search={{ query: issueQuery, onQuery: setIssueQuery, placeholder: "Search by title or key" }}
            {...picker("issue")}
          />
        </div>

        <div data-draft-command="" className="px-3">
          <button
            type="button"
            aria-expanded={showCommand}
            onClick={() => setShowCommand((value) => !value)}
            className="flex items-center gap-1.5 text-xs text-ink-muted hover:text-ink"
          >
            <ChevronDownIcon className={cn("size-3 transition-transform", !showCommand && "-rotate-90")} />
            Command
          </button>
          {showCommand ? (
            <div className="mt-1.5 flex items-start gap-2 rounded-md bg-control px-2.5 py-2">
              <code data-draft-argv="" className="min-w-0 flex-1 font-mono text-xs break-all whitespace-pre-wrap text-ink">
                {shellLine(argv)}
              </code>
              <button
                type="button"
                aria-label="Copy command"
                onClick={() => void copyText(shellLine(argv), onNotice).then((ok) => ok && (setCopied(true), window.setTimeout(() => setCopied(false), 1500)))}
                className="shrink-0 rounded-sm p-0.5 text-ink-muted hover:bg-hover hover:text-ink"
              >
                {copied ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
              </button>
            </div>
          ) : null}
        </div>

        {phase.kind === "starting" ? (
          <div data-launch-card="starting" className="mx-3 rounded-lg bg-raised px-3 py-2.5 shadow-float">
            <div className="xtrm-shimmer text-sm text-ink">
              Starting {RUNTIME_LABEL[draft.runtime].toLowerCase()} in a new worktree… <span className="tabular text-ink-muted">{elapsed}s</span>
            </div>
          </div>
        ) : null}
        {failure ? (
          <div data-launch-card="failed" role="alert" className="mx-3 flex flex-col gap-1.5 rounded-lg bg-danger/5 px-3 py-2.5">
            <div className="text-sm font-medium text-danger">{refusal ? "Launch refused" : "Launch failed"}</div>
            <div data-launch-reason="" className="text-xs text-ink">
              {refusal ? (
                <>
                  {refusal} <span className="font-mono text-ink-muted">{failure.answer!.reason_code}</span>
                </>
              ) : (
                failureText(failure)
              )}
            </div>
            <div className="flex items-center gap-3 text-xs">
              <button type="button" onClick={() => void launch()} className="text-ink-muted underline-offset-2 hover:text-ink hover:underline">
                Retry
              </button>
              <button type="button" onClick={() => void copyText(shellLine(argv), onNotice)} className="text-ink-muted underline-offset-2 hover:text-ink hover:underline">
                Copy command
              </button>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  )
}
