# Start, close and move agent sessions from the threads app (XTRM-1078)

Status: phase-1 draft 4, **design approved by the operator on 2026-11-28** with one change to the entry points (the "+" rule, §5.1), applied here. History: draft 3 (thread-lead reviews of #527 applied: round 1 rulings in §9, design fixes a-g, the socket test in §3.4; round 2 polish: draft dot, runtime/model rule, F6, F10, §8). For the operator after the lead. No application code changes in this phase.
Contract: Substrate `XTRM-1078` rev 2; journal seq 2-5 (operator note, lead inventory, the native-tmux correction, the operator direction).
Mockups: [`mockups/session-lifecycle.html`](mockups/session-lifecycle.html) (desktop 1440, `?w=390` for phone, `?theme=light|dark`). Screenshots: [`shots/XTRM-1078/`](shots/XTRM-1078/) (`xtrm-1078-<frame>-<theme>.png`, frames F1-F13 at 1440 and M1-M3 at 390).
Reference studied: `pingdotgg/t3code` at `17a44b5e5fb9548571a0e3016ec51f5d74b884c8` (2026-11-28), shallow clone, source read only. `T3/` means `apps/web/src/`.

Code citations name their package from the repo root (`packages/pi-viewer/…`, `packages/xtrm-app/…`); `T3/` is t3code's `apps/web/src/`. Every statement is marked when it matters: **verified** (read in source or observed in a command this session), **inferred** (derived, not observed), **proposal** (my design choice, open to the operator).

## 1. Summary

1. Starting a thread is a **draft thread** in the main pane, not a form or a modal. It uses the composer the operator already knows: the prompt box, with the pickers placed around it the same way as the existing target, model and effort under-row. Every entry point opens the same draft. They differ only in the placement prefilled into the placement picker. **Operator ruling of 2026-11-28:** every "+" adds a child to the row it sits on. There is an always-visible "+" on the Sessions header (new session), and a hover "+" on session rows (new window) and multi-pane window rows (add pane). Agent rows have no "+". The desktop top bar has no New-thread button; the no-context entry is `Ctrl+Alt+N` only (§5.1).
2. The composer shows **where** above the box (placement, repo, worktree) and **who** under it (runtime, role, model, issue). A quiet **Command** disclosure under the who-row expands to the exact, full `xt` argv that Enter will run, with Copy. It never shows a truncated argv. That preview is how "every action is visible" is met before the action runs.
3. **Close** is a dialog on the pane row. It shows the worktree's git state and has three actions: Commit and push, Discard (behind its own confirmation, which lists the files), and Close, which is enabled only when the tree is clean and pushed. Close ends the agent's pane and runs `xt worktree release --pane`.
4. **Move** is a submenu on the pane and window rows. It uses native `tmux join-pane`, `break-pane` and `move-window`, all with `-S`. Moves are reversible, so they get an **Undo** toast and no confirmation, as t3code does for archive.
5. Phase 2 needs eight viewer host routes (§6): three writes (`POST /api/launch`, `/api/worktree-action`, `/api/move`) plus five reads (`GET /api/worktree-status`, `/api/repo`, `/api/projects`, `/api/issues`, `/api/topology`), and one audit log. `/api/repo` was added in P2 by the #529 review. It needs **core-cli changes** that the contract allows only when an existing flag cannot express the need. The private-socket test in §3.4 found more gaps than draft 1 expected: the `--json` launch path ignores `--pane`, refuses `--window`, and a failed placement leaves orphan panes. §4 states each gap with evidence.

## 2. What t3code does, and what we take

Findings from the read of t3code. Each one names the file it came from.

| t3code behaviour | Source | We take it as |
|---|---|---|
| Menus are data (`ContextMenuItem {label, detail, destructive, disabled, separatorBefore, children}`), and one builder feeds the native menu, the DOM fallback and the tests. A separator is inserted before the first destructive item automatically. | `packages/contracts/src/ipc.ts:25`, `apps/desktop/src/electron/ElectronMenu.ts:160-215`, `T3/contextMenuFallback.ts` | One pure `menus.ts` builder per row kind, unit-tested, rendered by one Base UI menu. The destructive group is always last and always separated. |
| Shift+F10 and the ContextMenu key open the row menu at the row's bottom-left. | `T3/contextMenuSource.ts` | The same keys on our `role="tree"` rows. The tree already has roving focus. |
| Operate actions are disabled with a reason, not hidden. | `T3/components/threadActionMenu.logic.ts:318-330`, `GitActionsControl.logic.ts:213-242` | A disabled item states its reason as a `detail` ("agent is working", "tree is dirty"). |
| New thread opens a **draft** at once. An empty draft per project is reused. It is promoted to a thread on first send, and a failed send restores the draft. | `T3/hooks/useHandleNewThread.ts:233-300`, `composerDraftStore.ts:4849`, `useComposerSend.ts:306-311` | One draft per placement key. Enter launches it. On failure the draft keeps every field and the prompt text. |
| The draft hero heading carries a searchable project combobox: "What should we build in {project}?" | `T3/components/chat/DraftHeroHeadline.tsx:142-372` | The heading names the placement in plain words: "New thread in **xx › workers**". The repo is a picker, not part of the heading, because one tmux window holds several repos. |
| Workspace: "Current checkout", "New worktree", "Previous worktree" (with its branch). It is locked after the first send. | `T3/components/BranchToolbarEnvModeSelector.tsx` | A worktree picker: **New worktree** (default, from `origin/<default>`), **New worktree from…** (`--base`), **Existing worktree** (`xt attach <slug> --fresh`). |
| Shortcuts: `mod+n` / `mod+shift+o` new thread, `mod+k` palette, `mod+shift+m` model picker, and one per composer picker, each shown in its tooltip. | `packages/shared/src/keybindings.ts:116-128` | `Ctrl+Alt+N` / `⌃⌥N` for new thread (§5.1 states the browser check; `mod+n` and `mod+shift+o` belong to the browser). Pickers show their shortcut in their tooltips. There is no command palette in phase 2 (§3.6). |
| Model picker: searchable combobox, check on the selected row, jump keys, `max-h` frozen while searching so it does not jump. | `T3/components/chat/ModelPickerContent.tsx:955-1060`, `ModelListRow.tsx` | Our pickers are searchable lists with a check, grouped, with height frozen while filtering. One column, no provider rail: runtime is its own picker. |
| Chips are emphasized only when they differ from the default. | `T3/components/chat/ComposerControlsBar.tsx:135-180` | A picker reads muted at its default value and turns `--x-ink` when changed, so the operator sees at a glance what they set. |
| Worktree setup shows an inline card in the timeline with stages ("Setting up worktree…", "Worktree ready", "Worktree setup failed") and ghost actions. | `T3/components/chat/WorktreeSetupCard.tsx:113-125,340-405` | A **launch card** in the draft timeline: Starting… with elapsed time, then the outcome. On failure it shows `reason_code` and summary, Retry and Copy command. |
| Archive: no confirmation, a 5 s undo (`mod+z`). Delete: confirm. "Last thread on this worktree, delete the worktree too?" is asked once. | `T3/hooks/useThreadActions.ts:418-470,585-610` | Move: no confirmation, Undo toast. Close and Discard: confirmation. Close always asks once, because a pane owns at most one worktree here. |
| Git split button whose quick action follows repo state (Commit, Commit & push, Push). The commit dialog accepts a blank message and generates one. | `T3/components/GitActionsControl.tsx:286,1640-1720` | "Commit and push" with a message field, prefilled from the issue ref and title. We do not generate a message with a model in phase 2. |

What we do **not** take: glass and backdrop blur (no new visual language; our popovers are `bg-raised shadow-float`), the provider icon rail, multi-model send, favourites, and native Electron menus (the viewer is a web page).

## 3. Scope critique: what the contract misses, gets wrong or over-builds

Each point ends with a **proposal**.

### 3.1 The window header does not exist for most windows (verified)

The sidebar omits a window row when the window holds one agent pane (`packages/pi-viewer/README.md` "Sidebar"; `packages/pi-viewer/src/lib/tree.ts:190`). Entry point (a), "right-click a window header", is therefore unreachable for every single-pane window. Windows and sessions that hold **no** agent are omitted as well.
**Proposal:** the pane row menu also carries "Add pane beside" (a pane in the same window). The placement picker lists targets from tmux itself (`list-windows -a`), not from the agent tree, so the operator can also target windows that are not shown.

### 3.2 The host launch endpoint cannot carry this launch (verified)

The XTRM-557.9 / XTRM-601 launch path takes `command: "pi" | "xt pi"` only, with options `name, role, bead, model, thinking, prompt` (`packages/xtrm-app/src/adapters/agent/protocol.ts:221-229`, `packages/xtrm-app/server/agent-host-ssh.ts` `launchRequestError`). It has no claude, no codex and no placement option. It is also the console's bridge to the agent host, not a viewer route: the viewer server today has only `/api/health`, `/api/sessions`, `/api/thread`, `/api/event`, `/api/send` and `/api/stop` (`packages/pi-viewer/server/api.ts:509-660`).
**Proposal:** phase 2 adds a viewer route `POST /api/launch` that runs `xt <runtime> [name] --no-attach --json <placement flags>` through `execFile` (argv, no shell). It ports the endpoint's validation rules unchanged: absolute cwd, known options only, no value starting with `-`, no control characters, no Anthropic model on pi. It uses the same `xtrm.command-outcome.v1` result. The agent-host launch request can adopt the same option set when the multi-host design lands (a non-goal now). **Lead decision needed:** a viewer-local route, or extending the core agent host first.

### 3.3 `xt codex` cannot be placed (verified)

`xt codex --help` offers `--window` but no `--pane`, `--session`, `--layout`, `--workers` or `--new-session`; `xt pi` and `xt claude` have all of them. Codex can therefore start only as a new session or as a window in the caller's session.
**Proposal:** this is the case the contract allows for core cli: give `xt codex` the same placement flags as `xt pi` (core issue, owner 9hym; filed as **CORE-2829**). Until it lands, Codex is limited to a new session: without `--session`, a window placement has no session either (CORE-2826's `window_requires_session`). **Shipped in P2b (XTRM-1165):** the Runtime picker disables Codex for a window or pane placement, and the Placement picker disables the window and pane rows while Codex is selected, each with the reason "Codex starts only as a new session until CORE-2829" (`CODEX_PLACEMENT_REASON`, `packages/pi-viewer/src/shared/launch.ts`). The route refuses the same combination with 409.

### 3.4 Socket and placement: the private-socket test (verified, 2026-11-28)

Ruling to test: does `xt` honour a child `TMUX="<sock>,<pid>,0"` with an explicit placement flag? Method: `unset TMUX TMUX_PANE; export TMUX_TMPDIR=$(mktemp -d)`, a private server on `-S $TMUX_TMPDIR/<x>.sock` holding one `sleep` pane in session `probe`, a scratch git repo with a local bare `origin`, then `xt pi --no-attach ...`. After every run, the default server still had its 5 windows, and each private server was stopped with `tmux -S <sock> kill-server`.

| Child env | Placement | Result |
|---|---|---|
| `TMUX=<sock>,<pid>,0` | `--new-session --json` | ok: a session on the private server. `@agent_parent_session` is set from the fake `TMUX` (`$0`, then `$1`) and is wrong for a UI launch |
| `TMUX=<sock>,<pid>,0` | `--pane probe:base` / `--workers --session probe` | `✗ tmux placement failed: no current client`. The pane is **still created** and left running, without `@agent_worktree`/`@agent_branch`. The worktree and branch remain |
| `XTRM_SESSION_SOCKET=<sock>`, `env -i` | `--new-session --json` | ok: on the private server, `@agent_parent_session ''`. `xt` already honours this variable |
| `XTRM_SESSION_SOCKET=<sock>`, `env -i` | `--pane probe:base --json` | **`status: ok`, but the pane is in a new session `pi-2l0q`, not in `probe:base`**: the JSON path ignores `--pane` |
| `XTRM_SESSION_SOCKET=<sock>`, `env -i` | `--workers --session probe --json` | `no current client`, orphan pane left |
| any | `--window --session probe [--window-name w2]` with `--json` | `✗ --window cannot combine with --json` |
| `XTRM_SESSION_SOCKET=<sock>`, `env -i` | `--window --session probe --window-name w2` (no `--json`) | worktree created, then `no current client`, orphan window left |
| `XTRM_SESSION_SOCKET=<sock>`, `env -i` | `xt codex 8137 --no-attach --json` / `xt pi 8137 …` with `xt/8137` taken | plain text, **no outcome object**: `✗ Worktree branch already exists: xt/8137` / `✗ Worktree path already exists. Refusing to reuse stale directory.`, exit status non-zero |

Also observed: launched from this agent's pane, the child inherited `XTMUX_AGENT_ISSUE`, `XTMUX_AGENT_ROLE` and others, and the new panes carried `@agent_issue XTRM-1078`, `@agent_role worker` and `@agent_dispatcher sessiondesign`. With `env -i`, `@agent_dispatcher sessiondesign` still appeared, so `xt` reads the dispatcher from a source other than the child env (**inferred**: an ancestor process). No claim or journal entry was written on XTRM-1078 (checked with `sb issue show` and `sb journal show`).

**Conclusions.**
1. The socket is solved without a fake `TMUX`. The viewer runs `xt` with `XTRM_SESSION_SOCKET=<its socket>` and **no** `TMUX`. A fake `TMUX` corrupts `@agent_parent_session`. The variable the lead proposed (`XTMUX_SOCKET`) is not needed; C2 as a socket change is dropped.
2. Placement is the real gap. Only `--new-session` works from a process with no tmux client. With `--json`, `--pane` is silently ignored (a wrong placement reported as `ok`) and `--window` is refused. Filed by the lead as **CORE-2826**.
3. A failed placement leaves a running orphan pane, a worktree and a branch. Filed by the lead as **CORE-2827**.
4. The viewer builds the child env from an allowlist (`HOME`, `PATH`, `USER`, `LANG`, `TMUX_TMPDIR`, `XTRM_SESSION_SOCKET`) and passes identity only as flags. Inheriting the env of the shell that started the viewer would stamp every launch with that shell's issue and role. The dispatcher leak is reported to core with C4.
5. The viewer's own tmux calls take `-S <socket>` everywhere. Today they carry none (`packages/pi-viewer/server/api.ts:619-620,649`, `packages/pi-viewer/server/discover.ts:91`); P1 fixes that.
6. Under `--json`, launch failures print plain text and no `xtrm.command-outcome.v1` object, so there is no `reason_code` to show. The viewer maps them to `{status: "failed", reason_code: null}`, plus the exit status and the last `✗` line from xt's output. Filed by the lead as **CORE-2828** (C5): `--json` emits an outcome on every exit.

### 3.5 Close and the release command (partly verified, partly open)

- **Dry-run side effect (verified).** `xt worktree release --pane %16 --dry-run`, run in this session, returned `action: nudged` and **typed the nudge into the agent's pane**. The lead read the source: the nudge branch runs before the `dryRun` check. The lead filed this as **CORE-2825**. The UI never uses release to read state. The viewer reads git state itself with `git -C <@agent_worktree> status --porcelain=v2 --branch` plus `git log @{u}..` (read-only).
- **Own agent exempt (inferred).** The blockers in that run were two pids, the shell running my own probe. The pane's agent process (`claude`, cwd inside the tree) was not listed. Release therefore appears to exempt the pane's own agent. Phase 2 verifies this on a private socket.
- **Confirmation path (verified by the lead in core `cli/src/core/worktree-release-pane.ts`).** Without `--client`, release returns `action: 'checked'` with "needs confirmation: press prefix+X ... (or pass --client)" and removes nothing. It also refuses when `process.env.TMUX` is unset. The host has no client and, by §3.4, no `TMUX`. **C3 is needed:** a host-confirmed, non-interactive path, `--confirmed-by <actor>`, that names who confirmed (the viewer passes `pi-viewer:<operator>`), writes that actor into release's log, and takes the server from `XTRM_SESSION_SOCKET`. It is not a bare `--yes`.
- **Discard.** Per journal seq 4: Discard runs `git restore --staged --worktree -- <files>` and `git clean -f -- <untracked files>` on exactly the listed files. Release gets no force flag. Commits that are not pushed are not "discarded" by this. The dialog offers Push for them, and the branch is kept by release anyway.

### 3.6 Over-built or premature

- **A command palette.** The viewer has none, and the console's `cmdk` palette is a separate surface. **Proposal:** phase 2 ships the shortcut `Ctrl+Alt+N` / `⌃⌥N` (as New session until CORE-2826, §8) and the menus. A palette waits for the shared shell work (XTRM-1098).
- **"Commit and push" while the agent works.** Committing under a working agent races its edits. **Proposal:** Commit and push and Discard are disabled while the pane's status is `working`, with that reason. The operator asks the agent to stop first. Stopping is the existing Esc control, and the close flow does not add an interrupt (non-goal).
- **Role list as a flat dropdown.** `specialists list --json` returns 36 roles (verified), including `manager`, `board-helper` and `transcriber`. **Proposal:** a searchable list grouped by `category`, the description as line 2, and the role's default model shown as the model picker's placeholder, because `--model` overrides `specialist.execution.model`.

### 3.7 Missing from the contract

- **Thread name.** `xt <runtime> [name]` names the branch `xt/<name>` (verified, `xt claude --help`). The draft needs an optional name field. Empty means the random name xt picks.
- **First prompt.** The prompt box text is `--prompt`. With `--role` and `--issue`, xt renders the issue as the prompt and refuses `--prompt` (verified, `--issue` help text). The box then says "The issue is the prompt" and locks.
- **Base ref.** `--base origin/stable` for hotfixes (verified flag). It belongs in the worktree picker.
- **Window name.** `--window-name` for a new window (verified flag). It belongs in the placement picker's "New window" row.
- **Audit.** The viewer has no audit today (verified: no audit sink in `server/`). See §7.
- **Identity after a move.** All `@agent_*` options are pane-scoped and travel with the pane (journal seq 4). `@agent_parent_session` keeps the **launch** session, and the launch ledger keeps the launch `sessionName`. After a cross-session move, `xt attach` restores into the old session (journal seq 4, a known limit). The UI shows nothing wrong. The phase-2 gate asserts the options are unchanged, not that they are "updated".
- **Identity doc.** `docs/agent-identity.md` lives in the core repo, outside this worktree (`packages/substrate/src/domain/pane-issue-sync.ts:18`). The field list here comes from journal seq 4 and `xt topology --json` (`agent.role, task, bead_id, worktree, branch, parent_session_id, parent_pane_id, instance_id`). The phase-2 gate needs the doc's exact list.

## 4. Core-cli changes the design needs

| # | Change | Why no existing flag works | Evidence |
|---|---|---|---|
| C1 | `xt codex`: `--pane`, `--session`, `--layout`, `--workers`, `--new-session` with `xt pi` semantics | Codex has `--window` only | `xt codex --help` |
| C2 = **CORE-2826** | Launcher placement from a process with no tmux client: `--pane`, `--workers` and `--window [--window-name] --session` must work under `XTRM_SESSION_SOCKET` and with `--json`. An unsupported combination must fail, never report `ok` for a different placement | `--json` ignores `--pane` and refuses `--window`; without `--json`, placement fails with "no current client" | §3.4 table |
| C3 | `xt worktree release --pane <id> --confirmed-by <actor>`, logged, server from `XTRM_SESSION_SOCKET` | Without `--client` release only checks; it refuses without `TMUX` | §3.5, core `worktree-release-pane.ts` |
| C4 = **CORE-2827** | Bug: a failed placement rolls back its pane, worktree and branch. Identity comes from flags, not from inherited `XTMUX_AGENT_*` env or ancestors | Orphan panes and worktrees after "no current client"; `@agent_issue`/`@agent_role`/`@agent_dispatcher` leaked | §3.4 |
| C5 = **CORE-2828** | `--json` emits an `xtrm.command-outcome.v1` object on every exit, failures included | Branch and path collisions print plain text only | §3.4 |
| — | CORE-2825: release `--dry-run` nudges (filed by the lead) | | §3.5 |

Filed: CORE-2825, CORE-2826, CORE-2827, CORE-2828. C1 and C3 are filed after operator approval (lead ruling).

P2 (#529) shipped two entry points, both as New session: (c), the Sessions header `+`, and (d), `Ctrl+Alt+N`, and kept the window and pane placements disabled with "needs CORE-2826" (contract XTRM-1163, lead ruling 2026-11-28). **CORE-2826 merged** (core `9e45dd52`): `xt pi` and `xt claude` place `--pane <s>:<w>`, `--window --session <s>` and `--new-session` with no tmux client and under `--json`, and refuse a target they cannot place with a reason code (`pane_target_requires_session`, `window_requires_session`, `workers_requires_session`) and no side effect. P2b (XTRM-1165) enables a, a', b and the window default of d for claude and pi. Codex stays limited to a new session until C1 (**CORE-2829**).

No new verb for move or close (non-goal, journal seq 4).

## 5. Interaction model

### 5.1 Entry points

**Operator ruling, 2026-11-28 (the "+" rule).** Every "+" adds a child to the row it sits on and opens the same New-thread draft, prefilled with that placement. Right-click menus are unchanged and remain the keyboard path (Shift+F10, ContextMenu key). The hover "+" is a pointer affordance only: `tabindex="-1"`, with an `aria-label` that also feeds its tooltip.

| # | Where | Pointer | Keyboard | Menu item | Prefilled placement |
|---|---|---|---|---|---|
| c | Fixed "Sessions" header | always-visible `+` at the far right, tooltip "New thread in new session" | Shift+F10 on the header | New session | New session (`--new-session`) |
| b | Session row | hover `+` in the count slot, tooltip "New thread in new window" | Shift+F10 on the row | New window in `<s>` | New window in that session (`--window --session <s>`) |
| a | Window row (multi-pane windows only) | hover `+` in the count slot, tooltip "New thread in this window" | Shift+F10 on the row | Add pane to this window | Pane in `session:window` (`--pane <session>:<window> --layout tiled`) |
| a' | Agent (pane) row | **no `+`** | Shift+F10 on the row | Add pane beside | Pane in that pane's window |
| d | Anywhere (desktop) | — (the top-bar button is removed) | `Ctrl+Alt+N` (Linux, Windows) / `⌃⌥N` (macOS) | — | Default (§5.3): the selected scope's window, else a new session |

**Hover "+" geometry.** On a session or window row the `+` takes the place of the agent count while the row is hovered or holds keyboard focus. It uses the count's slot (the same right edge, a 20px hit box inside the 28px row), so there is no layout shift and no extra width (F11). The count returns when the pointer leaves. A keyboard user who focuses the row sees the `+` as a hint but reaches the action through Shift+F10, because the `+` is not in the tab order.

**Shortcut check.** Google's Chrome shortcut page (support.google.com/chrome/answer/157179, Windows & Linux and Mac tabs, read 2026-11-28) assigns `Ctrl+Shift+O` (Bookmarks Manager), `Shift+Alt+N` and `⌘+Option+N` (split view), and `Shift+Alt+T` and `Shift+Alt+I`. It does not list `Ctrl+Alt+N` or `⌃⌥N`. Firefox's shortcut page could not be read (a challenge page was served), so Firefox is **unverified**. The P2 browser gate presses the key in Chrome and Firefox and asserts the draft opens. One known risk: on Windows, `Ctrl+Alt` acts as AltGr in Polish and other layouts (`AltGr+N` types `ń`). The handler matches `event.code === "KeyN"` with `ctrlKey && altKey` and never fires inside a text field. The fallback is a single `N` outside editable fields. The hint renders as text ("Ctrl Alt N") in the sans face, so no glyph reads as a digit.

Mobile has no hover and no right-click. A long press (500 ms) on a row opens the same menu as a bottom sheet (M1). The top-bar `+` **stays on phone**, icon only, because the sidebar is a drawer there (M2). It opens the draft with the default placement.

### 5.2 Menus (one builder, Base UI menu, console anatomy)

Anatomy is the console's `OptionsMenu` (`packages/xtrm-app/src/ui/menu.tsx`): `min-w-48 rounded-lg bg-raised p-1 shadow-float`, items `h-8 rounded-md px-2 text-sm text-ink-muted`, highlighted `bg-hover text-ink`, 16px muted icon. Added: a right-aligned `detail` in `text-xs text-ink-faint` (shortcut or reason), the submenu chevron, and a danger item (`text-danger`, `hover:bg-danger/10`) that always sits last after a separator. The viewer has `radix-ui`, not Base UI (verified, `package.json`). Phase 2 adds `@base-ui/react` to share the console's primitive, or ports the classes onto Radix's ContextMenu. **Proposal:** Base UI, one primitive family with the console.

**Lazy chunk (lead-sanctioned deviation, 2026-11-28, XTRM-1160).** Base UI and floating-ui added 39.26 kB gzip to the app chunk (73.57 to 112.83 kB). The menu code therefore ships as its own chunk (`RowMenu-*.js`, 37.90 kB gzip), loaded through `React.lazy`. The import starts on idle after first paint (`requestIdleCallback`, with a `setTimeout` fallback), on the first pointer or focus inside the sidebar, or on the first menu gesture, whichever comes first. A right-click, Shift+F10, ContextMenu key or long press that arrives before the chunk is recorded and replayed at the same anchor once the chunk lands; it is never dropped. A keyboard user's focus is moved to the replaced row first, so the menu returns focus there. The cold-load app chunk stays at 75.90 kB gzip. P2's draft pickers reuse this chunk.

Menu items name the structure they create (operator ruling, 2026-11-28).

- **Sessions header:** New session · ── · Collapse all, Expand all.
- **Session row:** New window in `<s>` · ── · Move window here ▸ (lists windows of other sessions) · ── · Copy session name.
- **Window row:** Add pane to this window · Move window to ▸ (sessions, "New session") · ── · Copy target (`xx:2`).
- **Pane row:** Add pane beside · Move to ▸ (windows grouped by session; "New window in xx"; "New session") · ── · Copy ▸ (pane id, worktree path, branch) · ── · **Close thread…** (danger).

Disabled items stay visible with their reason, for example "Close thread… · agent is working".

### 5.3 The new-thread draft (one component)

The main pane switches to a **draft** scope. The sidebar shows a draft row at the target placement: a dashed row border and a static hollow dot, the size of the status dots. **Shipped for every placement in XTRM-1168** (P2 had it for New session only; deferred on the #530 review). The row's place comes from `draftSlot` (`packages/pi-viewer/src/lib/draft-row.ts`):
- a new session: the top of the tree;
- a new window: the last child of its session;
- a pane: after the last pane of its window, or, when the window has no row (one agent), right after that agent;
- a collapsed group: right under its row;
- a session the tree does not show: the top.
The dot spins from Enter until discovery lists the launched pane (at most 30 s), and then the real row replaces it. A failed launch leaves the row idle; closing the draft removes it. Every dashed or dotted ring tried at 7-10px read as a loader, so the dashes are on the row border, not on the dot. The dot becomes a spinner only after Enter, while the launch runs (F5). The draft has three parts, from top to bottom:

1. **Hero:** "New thread" (`text-base font-semibold`) and one plain sentence for the placement: "Adds a pane to **workers** in **xx**." The sentence updates as the pickers change.
2. **Where row** (above the box, left-aligned, the same 13px muted step as the existing under-row): `Placement ▾` (for example "Add pane to xx › workers") · `Repo ▾ path` · `Worktree ▾`.
3. **The composer box**, which is the existing `xtrm-composer-box` (same fill, shadow, 56px one-line height, 32px send button). The placeholder is "Describe the task, or leave empty to start idle". The send glyph is the same `CornerDownLeft`. Enter launches and Shift+Enter adds a newline.
4. **Who row** (under the box): `Runtime ▾` · `Role ▾` · `Model ▾` · `Issue ▾`.
5. **Command** disclosure on its own full-width line under the who-row, on desktop and phone alike. It is closed by default and shows only the word "Command". Every argv keeps `--json`, because the viewer needs the outcome object; a window or pane always names its session, because the viewer has no tmux client from which xt could infer one. Until CORE-2826 merged, a window or pane placement carried a quiet tag **needs CORE-2826** here; P2b (XTRM-1165) removed it. The mockup frames that show the tag (F3, F4, F6, F12, F13, M2) predate that. Open, it shows the full argv, wrapped and never truncated, with Copy: `xt claude --no-attach --json --pane xx:2 --layout tiled --role worker --issue XTRM-1078`.

Hero, where-row, box, who-row and Command form **one block, centred vertically** in the main pane, as in t3code's draft. There is no void between the heading and the box at any width (F3, F4, M2). The launch card sits directly under the block.

Pickers (all popovers that open upward from their trigger, like the current agent menu, `max-h-72`, searchable when they hold more than 8 rows):

- **Placement:** a list of `New session`, then each session with `New window in <s>` (optional window name), then its windows as `Add pane to <window>`. The UI never says "split". A check marks the selection. Windows without agents are listed too (§3.1). **No session-name field** (lead-approved, 2026-11-28): xt has no flag that names a new session (`--session` is the placement target), so the thread name (`xt/<name>`) names the session through xt.
- **Repo:** recent repos first (distinct repo roots of live panes plus the last 5 launched, stored in localStorage `xtrm.viewer.launch.v1`), then "Other path…", an absolute-path input that the server validates as a directory in a git repo. Line 2 shows the path in mono.
- **Worktree:** New worktree from `origin/<default>` (default) · New worktree from… (ref input, `--base`) · Existing worktree ▸ (unattached worktrees of this repo from `xt topology --json` `orphans.worktrees`, launched with `xt attach <slug> --fresh`). **P2 shows "Existing worktree" disabled with the reason "needs xt attach --json"** (lead-approved, 2026-11-28): `xt attach` has no `--no-attach`/`--json`, so the viewer would get no outcome object. Filed as **CORE-2833**.
- **Runtime:** Claude · Pi · Codex, one line each, with a reason when disabled (§3.3).
- **Role:** none (plain session) · grouped list from `specialists list --json` (`name`, `description`, `category`, `model`). Line 2 is the description, truncated.
- **Model:** a free-text field with the role's default (else "<Runtime> default") as the placeholder, plus a short suggestion list (lead-approved, 2026-11-28; the viewer has no model registry): the role defaults from `specialists list --json` and the last 5 models launched (`xtrm.viewer.launch.v1`). Suggestions follow the runtime rule: no Anthropic model on Pi (`ANTHROPIC_MODEL`). The reset rule and the Pi rule run on the client; the route refuses an Anthropic model on Pi.
  **Runtime change rule:** when the runtime changes, the model resets to the role's default for that runtime, else to the runtime's own default (shown as "<Runtime> default", which sends no `--model`). The list then shows only the models that runtime can run. A free-text model that the new runtime cannot run is cleared. The same reset applies when the role changes (F6: Codex with "Codex default").
- **Issue:** a searchable combobox over the repo's Substrate project, built from the console's own mechanism (operator review, 2026-11-28). See "Issue picker" below.

**Issue picker** (F12, F13). It reuses the console's code. It invents no new mapping, ranking or paging. Sources, verified in `packages/xtrm-app`:

- *Project mapping.* Substrate projects carry `gitRoots` from the project-repo links (`packages/xtrm-app/src/adapters/substrate/live.ts:122-129` `mapProjects`; the bridge runs `sb project links`, `packages/xtrm-app/server/substrate-cli.ts:129-130`). `projectForRepo` (`packages/xtrm-app/src/app/queries.ts:255`) matches a git-root basename, then the project name.
- *Issues.* `listIssues` walks the projection, `sb issue query --project <id> --limit 500 [--cursor <c>]` (`packages/xtrm-app/server/substrate-cli.ts:133-140`), 500 rows a page (`BOARD_PAGE_LIMIT`, `packages/xtrm-app/src/adapters/substrate/live.ts:442`) until `hasMore` is false (same file, `:467-481`). Readiness comes from the row and is never reconstructed. `useIssues` caches it for 30 s (`packages/xtrm-app/src/app/queries.ts:282-291`).
- *Search.* `issueKeyFromQuery` and `rankSearch` (`packages/xtrm-app/src/shell/search-rank.ts:4,20`). A typed key such as `XTRM-1078` is detected. The ranking is: exact key, key prefix, title prefix, words, any match. The cap applies **after** filtering, so a board of 500+ issues never hides a match. The call site to copy is `packages/xtrm-app/src/shell/GlobalSearch.tsx:58-64`.
- *Status.* `issueStatusId` (`packages/xtrm-app/src/issues/issue-table.ts:46`) derives the status that line 2 shows: a settled lifecycle, then deferred, then claimed = in progress, then blocked, then ready, else open.

Behaviour:

1. **Project resolution follows the Repo picker.** The viewer has real paths. It resolves a worktree to its main checkout (`git rev-parse --git-common-dir`; `packages/pi-viewer/server/repo.ts` already does this), matches that path **exactly** against `gitRoots`, and falls back to `projectForRepo`'s basename-then-name rule. The resolved project is the picker's header ("xtrm · prj_xtrm"). When the repo changes, the issue resets.
2. **Combobox.** Typing title words or a key ranks with `rankSearch`. On an empty query, the list shows the project's **ready** and **in-progress** issues first (readiness from the row), not the whole board, then "Type to search N issues". Line 1 holds the key (mono) and the title. Line 2 holds the status glyph and word from `issueStatusId`, the readiness, and the parent key when there is one. The cap is 50 rows after ranking; the list's height stays fixed while typing (t3code's frozen height).
3. **A key from another project** (a different prefix) resolves through `sb issue show <ref> --json` and gets a quiet note: "belongs to prj_core, not this repo's project". It is allowed, because xt warns but launches.
4. **A repo with no bound project:** the picker says "No Substrate project for this repo" and accepts only a typed key, which is validated the same way (F13).
5. **Code reuse.** The viewer copies the four pure functions (`projectForRepo`, `issueKeyFromQuery`, `rankSearch`, `issueStatusId`) into `packages/pi-viewer/src/lib/issue-search.ts`. Each copy carries a source pointer, the way `packages/pi-viewer/src/components/sidebar/geometry.ts` copies the console today. This duplication is a **later extraction candidate** (a shared package); none is created now.

**Default placement (d, `Ctrl+Alt+N`, and the phone top-bar `+`):** the window of the currently selected scope when one is selected, else a new session. The last-used repo, runtime, role and model persist in localStorage. As in t3code, a picker that is not at its default reads in `--x-ink`.

**Launch states**, in the draft timeline:

- *Starting:* a launch card "Starting claude in a new worktree…" with shimmer (the existing `xtrm-shimmer`) and elapsed seconds. The send button shows a spinner. The fields are locked.
- *Ready:* the outcome `ok` arrives with `session_name:pane_id`. The viewer selects the new pane's scope. The draft row becomes the real pane row once discovery sees it (one poll). An audit toast reads "Started worker-a3 in xx › workers".
- *Failed:* the card turns `--x-danger`. It shows the outcome `reason_code` and `summary` when xt returned an outcome; otherwise it shows the exit status and xt's own `✗` line (§3.4 item 6). A placement xt refused (CORE-2826 codes `pane_target_requires_session`, `window_requires_session`, `workers_requires_session`) reads **Launch refused**, with plain words first and the code after them. A window or pane target that is gone when Enter is pressed is refused by the route (409, "window xx:3 is gone; choose another placement") before xt runs. Actions: Retry, Copy command, and "Use existing worktree" when the failure is a taken branch or path (`xt attach <slug> --fresh`). The fields unlock and keep their values. Nothing is lost. F6 shows a failure the UI cannot prevent: the branch `xt/8137` already exists. A placement the runtime cannot do is never offered (§3.3), so it cannot fail here.

**Empty states:** with no tmux server, the sidebar says "No tmux server. Start one with New session" and the `+` stays. With no agent, the main pane shows "No agent" with the hint "Press Ctrl+Alt+N or use + on Sessions to start a thread".

### 5.4 Close

Pane row ▸ **Close thread…** opens a console `DialogFrame` (`packages/xtrm-app/src/ui/dialog.tsx`, `rounded-lg bg-raised shadow-float`, width 32rem):

- Header: "Close worker-a3" plus the branch and worktree path in mono.
- **Agent:** status dot plus word ("Agent idle", "Agent working"). Only while `working`, a note row under it reads "Commit and push and Discard are off while the agent works. Stop it with Esc in the composer.", and Commit and push, Discard and Close thread are disabled (F10). While idle, the note row is absent (F7).
- **Changes:** one row per file from porcelain v2, with an `M / A / D / R / ??` glyph in diff colours, and counts in the section title.
- **Not pushed:** n commits ahead of upstream, or "no upstream".
- The header shows the branch, then the worktree path in mono, truncated **from the left** on one line with the full path in a tooltip.
- Actions, left to right: `Discard changes…` (danger ghost) · ── · `Commit and push` (opens a labelled "Commit message" field prefilled `XTRM-1078: <title>`, then runs `git add -A`, `git commit -m`, `git push -u origin <branch>` as separate argv calls; repo hooks run) · `Close thread` (primary). Close thread is always visible. While the tree is dirty or ahead it is disabled, and a line under the buttons gives the reason: "Close thread · commit and push first" (F7).
- **Discard confirmation** (a second, AlertDialog-style frame): "Discard 4 changes in worker-a3?" It lists every file and says "This cannot be undone. Commits are kept." It has Cancel and a red `Discard 4 files`. There is no type-to-confirm. It is one explicit confirmation, as the contract asks.
- **Close** runs, in order: (1) re-read git state (it must still be clean and pushed); (2) `xt worktree release --pane <id>` (§3.5); (3) when release removed the tree, `tmux -S <sock> kill-pane -t <id>` only if the pane still exists. The result is a toast plus an audit line. A release refusal shows its blockers in the dialog verbatim.

**As shipped in P3 (XTRM-1172; lead rulings 2026-11-28).**
- **Routes.** `GET /api/worktree-status?paneId=` and `POST /api/worktree-action` with `action: "commit-push" | "discard" | "close" | "retry-close"` (`close` is the contract's name; §6's table said `release`; `retry-close` is XTRM-1177, below). The pane must be a listed agent of a fresh discovery with `@agent_worktree` set (404, 409). Every action is refused (409) while the agent is `working`, on the server as well as in the dialog. Code: `server/worktree.ts`, shared types and rules `src/shared/worktree.ts`, dialog `src/components/CloseThreadDialog.tsx` (its own lazy chunk with Base UI's dialog).
- **Git reads.** `git status --porcelain=v2 --branch -z --untracked-files=all`, so every untracked file is listed by name and a discard can name it. "Not pushed" is the `# branch.ab` count with an upstream; without one it is the commits not on `origin/HEAD`, `origin/main` or `origin/master` (whichever exist), the rule release applies, else the commits on no remote ref. `@agent_issue` (read with `show-options -p`) prefills the commit message as `<issue>: <name>`.
- **Git writes.** Every git call has `--literal-pathspecs`, so a file name with `*` or `:(` is never a pattern. Discard re-reads the status and refuses (409) any file not in it; a rename restores its source too. Commit and push is `add -A`, `commit -m`, `push -u origin <branch>`, three calls that stop at the first failure; a clean tree that is ahead only pushes. Git runs with the launch env allowlist plus `SSH_AUTH_SOCK` and `GIT_TERMINAL_PROMPT=0`, so a push that needs credentials fails instead of hanging. The audit line stores the commit message as its length and hash (§7).
- **Release.** `xt worktree release --pane <id> --confirmed-by pi-viewer:<operator>` through the constant `xt` launcher, from the main checkout of the worktree (lead, XTRM-1173), with the env allowlist plus `XTRM_SESSION_SOCKET`. The kill-pane runs only when release answers `released` and the path is gone from disk. Release's `respawn-pane -k` re-runs the pane's start command in the main checkout, so before the kill-pane the pane holds a new agent there, not a shell.
- **Stopped, worktree kept, and Retry close (XTRM-1177, core CORE-2841 at 43940b90).** Release now runs every refusing check before its respawn, stops the agent's own process tree (TERM, a bounded wait, then KILL) instead of waiting a fixed 5 s, and names the remaining case: `stopped-not-removed`, with its blockers, when the tree still cannot be removed after the stop (a process outside the agent's tree, or work written after the respawn). The route maps release's `--json` action and nothing else: `released` → kill-pane as above; `stopped-not-removed` → `status: "stopped"`; `refused`, `not-a-worktree`, `nudged` and any other action → the refusal with its blockers verbatim. Release exits non-zero for every action but `released` and `checked`; a printed outcome is a result, not an error. The XTRM-1172 pane-pid signal and the refusal-text fallback are removed. In the stopped state the dialog reads "Agent stopped; worktree kept" with release's reason and blockers verbatim, and offers **Retry close** (primary) and Done; the exact non-forced `git -C <main checkout> worktree remove <tree>` with Copy stays as the second way. Retry close is `action: "retry-close"` with the pane id only: the server records the kept tree for the pane when it answers stopped, in `~/.xtrm/state/pi-viewer/kept-trees.json` (`PI_VIEWER_KEPT_TREES_FILE` moves it for tests and private gates), and runs `xt worktree release --worktree <tree> --confirmed-by pi-viewer:<operator>` from the main checkout. The client never supplies the path, because after the respawn the pane names the main checkout. Before a retry the server re-checks, in order (#535 review): the pane still exists and runs the same process id the stop left (else the record is dropped); a fresh discovery shows the pane's new agent is not `working` (else 409, and the record stays); the tree still exists and git still reports it as a linked worktree (else the record is dropped). A tmux or git error is `unknown`, not absence: the retry answers 503 and the record stays (#535 review). A released retry kills the pane only while that new agent is still not working ("the pane's new agent will be closed too", the dialog says), and spends the record; a retry that stops again keeps it. Every refusal that names a kept tree carries the exact hand command (`finish`), and the dialog now renders it with Copy beside the error (#535 review); without a record (another pane, or a tree already released) the 409 gives the generic `git -C <main checkout> worktree remove <tree>` form instead. At most 64 trees are kept, oldest dropped first (#535 review, tested). The pane is never killed while the tree is kept. Each attempt writes one audit line. Core now refuses a release called from inside the pane or the tree; the viewer calls it from its own process in the main checkout, outside both. Measured after CORE-2841: 0 of 8 natural closes over 4 gate runs stopped (with the gate's clean `HOME`; before CORE-2841 the stops seen were all with the operator's pi settings, 3 of 12); the provoked stop closed with one Retry close in each run.
- **A kept tree outlives the viewer, and reopening the dialog shows it (XTRM-1179).** The record lives on disk, not in memory, so a viewer restart no longer loses Retry close (the earlier "server restart" 409 admitted that gap). Each record holds the tree, the main checkout, the pane process id the stop left, release's detail and blockers, and its time; a record whose tree is gone is not loaded, the oldest of more than 64 is evicted, and an unreadable file starts empty with one log line (a viewer must not fail to start on it). `GET /api/worktree-status` consults the record before the main-checkout guard: a pane that still matches its record answers `{paneId, name, agentStatus, worktree, stopped: {worktree, root, finish, detail, blockers}}`, so **Done** then reopening Close thread… on that pane shows the stopped state with Retry close and the hand command, and the Changes and Not pushed sections stay absent (there is no live tree to read). The same checks as a retry decide whether the record still holds; a tmux or git error answers the kept state, not a refusal. The dialog tells the answers apart with `isKeptStatus` (`src/shared/worktree.ts`), and `RequestError` (`src/lib/api.ts`) now carries `finish`, so a refusal's command is not lost (#535 review). The gate closes a provoked stop by Done → reopen → Retry, and asserts the record on disk and its removal after the release.
- **Main checkout guard.** The routes refuse (409) a pane whose `@agent_worktree` is its repository's main checkout, for the read and every action, before any other git, tmux or xt call. Git decides: `rev-parse --git-dir --git-common-dir` answers one directory for a main checkout and two for a linked worktree, so a symlinked or bind-mounted spelling of the path cannot pass (#534 review). Without it the dialog would read, commit or discard in the main checkout of a pane that a release respawned.
- **Close thread… in the menu** is disabled with "agent is working" while the agent works, and with "no worktree" when `@agent_worktree` is unset (mockup, agent row menu). The dialog follows the live agent state, so an agent that starts working while it is open turns the actions off (F10).

### 5.5 Move

| Action | Menu | tmux (all with `-S <sock>`) | Undo |
|---|---|---|---|
| Pane to another window | Pane ▸ Move to ▸ `<window>` | `join-pane -d -s %P -t <session>:<window>` then `select-layout -t … tiled` | `join-pane` back to the source window, or `break-pane` if the source window is gone |
| Pane to a new window | Pane ▸ Move to ▸ New window in `<s>` | `break-pane -d -s %P -t <s>:` (same session) or `break-pane` then `move-window` (other session) | `join-pane` back |
| Window to another session | Window ▸ Move window to ▸ `<s>` | `move-window -s <s0>:<w> -t <s>:` | `move-window` back |

**As shipped in P4 (XTRM-1166; lead rulings 2026-11-28).**
- Every window is addressed by its tmux id (`@N`), which stays stable across moves and undos; an index does not. Each target kind maps to one tmux verb:
  - `window` → `join-pane -d -s %P -t @W`, then `select-layout -t @W tiled`;
  - `new-window` → `break-pane -d -s %P -t =<s>: [-n <name>]`;
  - `session` → `move-window -d -s @W -t =<s>:`;
  - `new-session` (pane or window) → see the next item.
- **New session.** tmux has no single verb for it. The route runs `new-session -d -P -F '#{session_id}\t#{window_id}' [-s <name>] sleep 600`, which creates the session with a placeholder window. It then runs `break-pane` or `move-window` with `-t $N:`, then `kill-window -t $N:@M` on the placeholder. **Hard conditions** (lead): the placeholder and any cleanup are targeted only by the `$N` (and `@M`) ids that this request's `new-session` printed, never by a name. A cleanup (`kill-session -t $N`, after a step that failed) runs only on a session this request created. Unit tests cover both on argv (`test/move.test.ts`). The new session gets the env allowlist only (`HOME PATH USER LANG TMUX_TMPDIR`).
- **Undo** is an ordinary move request, built from the source as it was before the move:
  - the pane rejoins its window when that window keeps other panes;
  - otherwise it gets a window of its own in its session, with the old window name;
  - otherwise, when its session ended with it, a new session with the old session name.
  A window moves back to its session, or to a new session with the old name when that session ended.
- **Destinations.** The Move submenus list tmux's own windows from `/api/topology`, the source the Placement picker uses, so windows without an agent are destinations too. A window without an agent is not offered as a window to move (Session ▸ Move window here), because the route moves only windows that hold an agent.
- **#531 review fixes (XTRM-1169).**
  - A failed step stops the move, and no later step runs.
  - When this request created a session and a step failed, the runner reads that session again by `$N`. If the session holds nothing but the placeholder, the runner removes the session. If the moved pane or window is in it, the runner removes only the placeholder (`$N:@M`). **It never removes a session that holds the moved pane or window.** If the read itself fails, it removes nothing.
  - A move that landed despite a non-zero exit is a success; tmux's message is returned as `warnings` and kept in the audit summary.
  - An existing destination session is targeted by its `$id` from the fresh read, never by its name.
  - Session and window names refuse a leading `=`, `+`, `%`, `@`, `$` or `-`, as #530 does for a launch. An undo never carries such a name; the session is then recreated unnamed.
  - The new session's references are typed fields in the step, not string sentinels, so no user-supplied name can be read as one.
  - **Delta review.** `break-pane` relinks the same window (the same `@N`) when the pane is alone in it (tmux `cmd-break-pane.c`). A sole pane moved to a new window in another session therefore keeps its window id. It has landed when it is in the target session and its window id **or** its session changed; the move gate covers this case. The Undo toast shows any tmux warning ("Moved …, but tmux reported: …").
- **After a move,** the route reads where the pane or window really is. Hooks in the operator's `tmux.conf` can make tmux exit non-zero after a command that did run. A move that did not land is a 502. The route then waits for a fresh discovery before it answers, so the next menu is built from the new state.

- Moves are reversible, so there is no confirmation. A toast reads "Moved worker-a3 to xx › workers · Undo" (5 s, `mod+z` while it shows).
- After a move, the selection follows the pane. The sidebar scrolls to it and its row fades in once (150 ms `bg-pressed`, none under reduced motion). A source window left empty by tmux disappears from the tree.
- Drag and drop of rows is phase 3. Menus are keyboard-accessible and testable first.
- The server re-reads the pane against a fresh discovery before every move, as `/api/send` does, so a stale id cannot move a reused pane.

## 6. Host endpoints (phase 2)

Every route passes `hostVerdict` (`packages/pi-viewer/server/guard.ts:86`), as every `/api/` request does today. The three **POST** routes (`/api/launch`, `/api/worktree-action`, `/api/move`) also pass `requireWrite` (`packages/pi-viewer/server/api.ts:56`) and write one audit line (§7). `/api/worktree-action` and `/api/move` re-check their pane against a fresh discovery. `/api/launch` has no pane before the launch; it validates its placement target (session, window) against a fresh read of the tmux topology instead. The five **GET** routes (`/api/worktree-status`, `/api/repo`, `/api/projects`, `/api/issues`, `/api/topology`) are reads: no `requireWrite`, no audit line. All routes use `execFile` with argv only and `-S <sock>` on every tmux call.

| Route | Body | Runs | Returns |
|---|---|---|---|
| `/api/launch` | `{runtime, cwd, name?, prompt?, role?, issue?, model?, base?, attach?: slug, placement: {kind: "session"\|"window"\|"pane", session?, window?, windowName?, layout?}}` | `xt <runtime> [name] --no-attach --json …` or `xt attach <slug> --fresh …`, env from an allowlist plus `XTRM_SESSION_SOCKET`, no `TMUX` (§3.4); xt runs in the `cwd`'s main checkout, because xt refuses to nest a worktree under a linked one (XTRM-1173) | the `xtrm.command-outcome.v1` object plus `{session, paneId}` |
| `/api/worktree-status` (GET) | `?paneId=` | `git -C <@agent_worktree> status --porcelain=v2 --branch`, `git log --oneline @{u}..`; a pane whose close stopped with its tree kept answers from the persisted record instead (XTRM-1179) | `{worktree, branch, files[], ahead, upstream, agentStatus}`, or the kept-tree answer `{paneId, name, agentStatus, worktree, stopped: {worktree, root, finish, detail, blockers[]}}` |
| `/api/worktree-action` | `{paneId, action: "commit-push"\|"discard"\|"close"\|"retry-close", message?, files?}` (shipped as `close`, §5.4) | commit plus push / restore plus clean on `files` (each must be in the last status) / `xt worktree release --pane` (close) or `--worktree` from the recorded kept tree (retry-close) | outcome plus a fresh status; a refusal that names a kept tree also carries `finish`, the hand command |
| `/api/move` | `{paneId \| windowId, to}`, with `to` one of `{kind: "window", windowId}`, `{kind: "new-window", session, name?}`, `{kind: "session", session}` or `{kind: "new-session", name?}` (shipped shape, lead-approved 2026-11-28; was `{paneId?, windowTarget?, to: {kind, session, window?}}`) | `join-pane` / `break-pane` / `move-window`; a new session as §5.5 states; then a fresh `list-panes -a` and discovery | `{status, paneId, windowId, session, window, windowName, undo}`; 404 for a pane that is not a listed agent, 409 for a gone or no-op target, 502 when the move did not land |
| `/api/repo` (GET, added in P2 by the #529 review) | `?path=` (absolute, no control characters) | `git -C <path> rev-parse --path-format=absolute --git-common-dir`, cached 10 min per path; `hostVerdict` only, a read: no `requireWrite`, no audit line | `{root}`, the main checkout (a worktree or subdirectory resolves to its repository); 400 for a bad path, 404 for a non-directory or a path outside any git repo. Feeds the Repo picker's "Other path…" check and the Issue picker's project (§5.3 item 1); `/api/launch` applies the same rule to its `cwd` |
| `/api/projects` (GET) | — | `sb project list` and `sb project links` (the bridge's argv, `packages/xtrm-app/server/substrate-cli.ts:127-130`; cached 60 s) | `[{id, prefix, name, gitRoots}]` |
| `/api/issues` (GET) | `?project=` (or `?ref=` for one key) | `sb issue query --project <id> --limit 500 [--cursor]`, walked until `hasMore` is false, cached 30 s; `?ref=` runs `sb issue show <ref> --json` | projection rows as `sb issue query --json` emits them (`humanRef, title, lifecycleState, readinessState, dispatchable, claimState, blockedBy, parentRef`, verified 2026-11-28) |
| `/api/topology` (GET) | — | `tmux -S list-windows -a`, `xt topology --json --no-github`, `specialists list --json` (cached 60 s) | picker data |

## 7. Audit and visibility

- Every mutating route appends one JSONL line to `~/.xtrm/state/pi-viewer/actions.jsonl` (proposal): `{at, route, argv, cwd, requestedCwd?, paneId, outcome, ms}`. `cwd` is the directory the command ran in; for `/api/launch` that is the main checkout of the requested cwd, and `requestedCwd` is the path the request named (XTRM-1173). Message text is not stored; only its length and hash are kept for send.
- The UI shows each action three times: before (the command preview or the dialog), during (the launch card or the button spinner), and after (a toast with Undo where an undo exists, and the result in the dialog).
- **Open (lead):** whether launch also writes a Substrate journal line on `--issue`. I propose no; the xt launcher already records the issue binding.

## 8. Phased build plan (after operator approval)

| PR | Content | Gate |
|---|---|---|
| P1 | Socket resolution and `-S` on all existing viewer tmux calls; `menus.ts` builder plus the Base UI context menu on all four row kinds (copy items only); Shift+F10 and long press; the "+" affordances (always-visible on the Sessions header, hover in the count slot on session and multi-pane window rows, `tabindex=-1`, `aria-label` tooltips; they open the draft once P2 lands); the gzipped bundle delta for Base UI in the PR; Base UI in a lazy chunk preloaded on idle, sidebar pointer or focus, or the first gesture, which is replayed (lead ruling 2026-11-28, §5.2) | unit tests for the builder; browser gate: menus on each row kind, keyboard open, `+` visible on hover/focus with no layout shift (row width and count position measured before and after), no `+` on agent rows; the first right-click, Shift+F10 and long press open their menu while the chunk is held back and then released |
| P2 (#529, XTRM-1163) | `/api/topology`, `/api/launch` (child env from an allowlist, `XTRM_SESSION_SOCKET`, identity only as flags), `/api/repo`, `/api/projects`, `/api/issues`, `packages/pi-viewer/src/lib/issue-search.ts` (the four copied pure functions, with unit tests copied from the console's), the draft scope, pickers, Command disclosure, launch card, `Ctrl+Alt+N`. Shipped entry point (c) New session, and (d) `Ctrl+Alt+N` opening New session; the window and pane placements were disabled with "needs CORE-2826". The draft is its own lazy chunk (fetched when a draft first opens); its pickers use the composer's menu anatomy, not Base UI | gate on a private socket: (c) starts a session, `@agent_*` match the identity doc with no inherited issue or role; failure card on a taken branch |
| P2b (XTRM-1165, after CORE-2826) | Enables a (window-row `+`, Add pane to this window), a' (Add pane beside), b (session-row `+`, New window in `<s>`) and the window default of d for claude and pi; codex stays a new session only, disabled with its reason (CORE-2829). `/api/launch` accepts `{kind: "window", session, windowName?}` and `{kind: "pane", session, window, layout?}`, checks the target against a fresh `tmux list-windows`, and refuses a gone target (409). The launch card reads xt's refusal codes in plain words. The Command tag "needs CORE-2826" is removed | `scripts/launch-gate.sh` on a private socket: b (claude), a' and a (pi) and (d) with a window selected launch in the right session and window; `@agent_worktree`/`@agent_branch` set, no inherited issue or role, `@agent_parent_session` empty or the id of the session the pane landed in; codex disabled with its reason; a target removed before Enter is refused with its reason and starts nothing; an xt refusal code (a stubbed answer) reads in plain words |
| P3 (XTRM-1172) | `/api/worktree-status`, `/api/worktree-action`, close dialog, discard confirmation; the stopped-kept state for CORE-2841. Shipped decisions are in §5.4 | `scripts/close-gate.sh` on a private socket: dirty → commit and push → close; dirty → discard → close; a working agent (a turn opened in its own transcript) disables the actions and the menu item; a release refusal shows its blockers; a refusal after the respawn reads "Agent stopped; worktree kept" with the exact non-forced command; agents and preview run with HOME under the gate's scratch; 1440 and 390, both themes. XTRM-1177 (core CORE-2841): the typed `stopped-not-removed`, provoked by a write after the respawn, offers Retry close, and one Retry close removes the tree and kills the pane; natural closes are counted. XTRM-1179: Done, then reopening Close thread… reads the stopped state from the persisted record, and the record is on disk while it is open and gone after the release |
| P4 (XTRM-1166) | `/api/move` (`server/move.ts`, shared types `src/shared/move.ts`), Move submenus on agent, window and session rows built from `/api/topology`, the Undo toast (5 s, Undo button or mod+z), selection follows, row fade-in. Shipped decisions are in §5.5 | `scripts/move-gate.sh` on a private socket: move-window, join-pane (the source session ends; mod+z recreates it), break-pane and new session, each undone; every pane's `@agent_*` options compared after each step (`@agent_state` and `@agent_last_transition` left out: the runtime's status and its clock); a window without an agent is offered; 8 audit lines |
| core | C1, C2, C3, C4 (owner 9hym); CORE-2825 | core CI |

The socket needs no core change (`XTRM_SESSION_SOCKET`, §3.4). Placements other than New session depended on C2 (CORE-2826, merged; P2b), Codex placement depends on C1 (CORE-2829), and Close on C3.

## 9. Rulings (thread lead, round 1, 2026-11-28) and open items

1. Viewer-local `POST /api/launch`: **approved**.
2. Socket: tested (§3.4). `XTRM_SESSION_SOCKET` already works; a fake `TMUX` corrupts identity. The placement gap is C2.
3. C3 **needed**, as `--confirmed-by <actor>`. The dry-run nudge is CORE-2825.
4. Base UI in the viewer: **approved**, on the condition that P1 measures the gzipped bundle delta and reports it in its PR. After the measurement (+39.26 kB gzip), the lead ruled on 2026-11-28 to load it lazily (§5.2); the cold-load app chunk stays near its old size.
5. Audit at `~/.xtrm/state/pi-viewer/actions.jsonl`, no Substrate journal line on launch: **approved**.

Open: the core issues for C1, C2, C3 and C4 (owner 9hym; the lead opens them). Operator: approval of the draft-thread model (§5.3) and of Undo instead of confirm for moves (§5.5).
