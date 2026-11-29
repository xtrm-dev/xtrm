// The new-thread draft as data (XTRM-1163; design note XTRM-1078 §5.1, §5.3). One draft, prefilled by its
// entry point; the pickers change it through these pure functions, and the tests read them directly.
import type { Scope } from "@/lib/scope"
// A relative value import, so node --test can load this module without the @ alias.
import { ANTHROPIC_MODEL, launchArgv, placementRefusal, type LaunchPlacement, type LaunchRequest, type Runtime } from "../shared/launch.ts"

export interface DraftRole {
  name: string
  description: string
  category: string
  model: string | null
}

export interface Draft {
  placement: LaunchPlacement
  /** The repository (main checkout or any directory in it) the worktree is made from. */
  cwd: string
  /** Empty: a new worktree from the default branch; else a ref for --base. */
  base: string
  /** Thread name: the branch xt/<name> and, through xt, the session name (lead ruling 2026-11-28). */
  name: string
  runtime: Runtime
  role: string
  model: string
  issue: string
  prompt: string
}

export const RUNTIME_LABEL: Record<Runtime, string> = { claude: "Claude", pi: "Pi", codex: "Codex" }

/**
 * Why a runtime cannot launch at a placement, or null when it can. Since CORE-2826 only codex is limited, to
 * a new session (CORE-2829); a limited choice is shown disabled with this reason, never hidden.
 */
export function placementBlocked(placement: LaunchPlacement, runtime: Runtime): string | null {
  return placementRefusal(runtime, placement)
}

/** The placement picker's label: "New session", "New window in xx", "Add pane to xx › workers". */
export function placementLabel(placement: LaunchPlacement, windowName?: string): string {
  if (placement.kind === "session") return "New session"
  if (placement.kind === "window") return `New window in ${placement.session}`
  return `Add pane to ${placement.session} › ${windowName || `window ${placement.window}`}`
}

/** The hero's plain sentence (§5.3 item 1). */
export function placementSentence(placement: LaunchPlacement, windowName?: string): string {
  if (placement.kind === "session") return "Starts a new tmux session."
  if (placement.kind === "window") return `Adds a window to ${placement.session}.`
  return `Adds a pane to ${windowName || `window ${placement.window}`} in ${placement.session}.`
}

/**
 * The placement an entry point opens with. (c) and the menu's New session: a new session. (d) Ctrl+Alt+N and
 * the phone "+": the selected scope's window, else a new session (§5.3 "Default placement").
 */
export function defaultPlacement(scope: Scope | null): LaunchPlacement {
  if (scope && scope.kind !== "session" && scope.window !== null) return { kind: "pane", session: scope.session, window: scope.window }
  return { kind: "session" }
}

/** The model a runtime can run: an Anthropic model is never launched with pi. */
export function modelAllowed(runtime: Runtime, model: string): boolean {
  return !(runtime === "pi" && ANTHROPIC_MODEL.test(model))
}

/** The runtime change rule (§5.3): the model resets to the default (empty), so no --model is sent. */
export function withRuntime(draft: Draft, runtime: Runtime): Draft {
  return { ...draft, runtime, model: "" }
}

/** The role change rule: the same reset. With a role and an issue, the issue is the prompt (§3.7). */
export function withRole(draft: Draft, role: string): Draft {
  return { ...draft, role, model: "", prompt: role && draft.issue ? "" : draft.prompt }
}

export function withIssue(draft: Draft, issue: string): Draft {
  return { ...draft, issue, prompt: draft.role && issue ? "" : draft.prompt }
}

/** The repo change rule (§5.3 Issue picker 1): the issue resets. */
export function withRepo(draft: Draft, cwd: string): Draft {
  return { ...draft, cwd, issue: "" }
}

/**
 * The draft moved to its repository's main checkout (XTRM-1173): xt refuses to create a worktree from inside a
 * linked one, and the picker offers main checkouts only. `asked` is the cwd the root was read for; a draft
 * whose cwd changed since is left as it is. The issue is kept: a worktree and its main checkout are one repo.
 */
export function atMainCheckout(draft: Draft, asked: string, root: string | null): Draft {
  return root && draft.cwd === asked && root !== asked ? { ...draft, cwd: root } : draft
}

/**
 * The repo picker's rows: main checkouts, each once, in the order given (XTRM-1173). `rootOf` answers a path's
 * main checkout, null when the read failed (not a git repository, gone), undefined while it is not read yet.
 * A path is shown as its root. A path whose read failed stays listed as itself, so choosing it refuses
 * visibly on the Repo picker (#533 review); a path not read yet is left out until it is.
 */
export function mainCheckouts(paths: readonly string[], rootOf: (path: string) => string | null | undefined): string[] {
  const out: string[] = []
  for (const path of paths) {
    const root = rootOf(path)
    const shown = root === null ? path : root
    if (shown && !out.includes(shown)) out.push(shown)
  }
  return out
}

/** The prompt box locks when xt renders the issue as the prompt. */
export function promptLocked(draft: Draft): boolean {
  return Boolean(draft.role && draft.issue)
}

/** The model field's placeholder: the role's default, else the runtime's own default. */
export function modelPlaceholder(draft: Draft, roles: readonly DraftRole[]): string {
  const role = roles.find((r) => r.name === draft.role)
  if (role) return role.model ? `${role.name} default (${role.model})` : `${role.name} default`
  return `${RUNTIME_LABEL[draft.runtime]} default`
}

/**
 * The model suggestions (lead ruling 2026-11-28, no registry): the roles' default models and the last five
 * launched, without duplicates, filtered by the runtime rule.
 */
export function modelSuggestions(runtime: Runtime, roles: readonly DraftRole[], recent: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const model of [...recent, ...roles.map((r) => r.model ?? "")]) {
    if (!model || seen.has(model) || !modelAllowed(runtime, model)) continue
    seen.add(model)
    out.push(model)
  }
  return out
}

/** The body POST /api/launch takes; empty fields are left out. */
export function requestOf(draft: Draft): LaunchRequest {
  const out: LaunchRequest = { runtime: draft.runtime, cwd: draft.cwd, placement: draft.placement }
  if (draft.name.trim()) out.name = draft.name.trim()
  if (draft.role) out.role = draft.role
  if (draft.issue) out.issue = draft.issue
  if (draft.model.trim() && modelAllowed(draft.runtime, draft.model.trim())) out.model = draft.model.trim()
  if (draft.base.trim()) out.base = draft.base.trim()
  if (!promptLocked(draft) && draft.prompt.trim()) out.prompt = draft.prompt.trim()
  return out
}

export function argvOf(draft: Draft): string[] {
  return launchArgv(requestOf(draft))
}

/** Why Enter cannot launch yet, or null. */
export function launchBlocked(draft: Draft): string | null {
  const placement = placementBlocked(draft.placement, draft.runtime)
  if (placement) return placement
  if (!draft.cwd.startsWith("/")) return "Choose a repository"
  if (draft.name.trim() && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(draft.name.trim())) return "The name takes letters, digits, dot, dash or underscore"
  return null
}

// --- What persists (§5.3: last repo, runtime, role and model; the last five repos and models) ----------

export const PREFS_KEY = "xtrm.viewer.launch.v1"

export interface DraftPrefs {
  repos: string[]
  models: string[]
  runtime: Runtime
  role: string
  model: string
}

export const EMPTY_PREFS: DraftPrefs = { repos: [], models: [], runtime: "claude", role: "", model: "" }

export function readPrefs(raw: string | null): DraftPrefs {
  try {
    const value = JSON.parse(raw ?? "") as Partial<DraftPrefs>
    const strings = (list: unknown) => (Array.isArray(list) ? list.filter((x): x is string => typeof x === "string").slice(0, 5) : [])
    return {
      repos: strings(value.repos),
      models: strings(value.models),
      runtime: value.runtime === "pi" || value.runtime === "codex" || value.runtime === "claude" ? value.runtime : "claude",
      role: typeof value.role === "string" ? value.role : "",
      model: typeof value.model === "string" ? value.model : "",
    }
  } catch {
    return EMPTY_PREFS
  }
}

const front = (list: readonly string[], value: string) => (value ? [value, ...list.filter((x) => x !== value)].slice(0, 5) : [...list])

/** After a successful launch: the draft's choices become the defaults of the next one. */
export function rememberLaunch(prefs: DraftPrefs, draft: Draft): DraftPrefs {
  return {
    repos: front(prefs.repos, draft.cwd),
    models: front(prefs.models, draft.model.trim()),
    runtime: draft.runtime,
    role: draft.role,
    model: draft.model.trim(),
  }
}

export function newDraft(placement: LaunchPlacement, prefs: DraftPrefs, fallbackRepo: string): Draft {
  return {
    placement,
    cwd: prefs.repos[0] ?? fallbackRepo,
    base: "",
    name: "",
    runtime: prefs.runtime,
    role: prefs.role,
    model: modelAllowed(prefs.runtime, prefs.model) ? prefs.model : "",
    issue: "",
    prompt: "",
  }
}
