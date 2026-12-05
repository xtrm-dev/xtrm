# threads

A small, read-only web viewer for pi agent sessions that run inside tmux.
One tmux session is one channel. Agents are the pi and Claude Code panes in that tmux session.

The viewer reads session JSONL files and injects prompts with `tmux send-keys`.
It never attaches to a pane, never proxies the agent, and never takes process
ownership.

## Renamed from pi-viewer

This package was `@xtrm/pi-viewer` until XTRM-1219. Preferences now use `threads-` keys:
`threads-theme`, `threads-palette`, `threads-colours`, `threads-chat-width`, `threads-sidebar` and
`threads-graph-unlinked`. A value stored under its pre-rename `pi-viewer-` key is read once, copied
to the new key and left in place, so an existing user keeps theme, palette, colours, chat width,
sidebar folds and the graph toggle, and the console's settings migration still finds the old keys.

Operator state keeps its pre-rename names on purpose, so existing history stays readable: the audit
file `~/.xtrm/state/pi-viewer/actions.jsonl`, the kept-trees file
`~/.xtrm/state/pi-viewer/kept-trees.json`, the `PI_VIEWER_*` environment variables, and the
`pi-viewer:<operator>` release actor.

## Run

```bash
npm install
npm run dev        # http://127.0.0.1:5199
```

Production build:

```bash
npm run build
npm run preview    # http://127.0.0.1:5199
```

**Pull, rebuild and restart in one step:** `npm run refresh` (`scripts/refresh.sh`). It fetches
`origin/main`, pulls when behind, reinstalls only when `package-lock.json` moved, builds while the old
server still serves, then stops and starts the preview and proves that the asset `index.html` names is
the file the build just wrote. It stops instead of acting when the repo reports drift — a
service-knowledge drift marker or uncommitted changes under this package — and `--force` (or `y` at the
prompt on a TTY) overrides that. `--no-pull` rebuilds the current checkout, `--open` opens the browser,
`--port` moves the serve.

`npm run serve` is the production serve: `server/serve.ts` serves `dist/` from disk and mounts
`handleApi` directly, so the process holds neither Vite's module graph nor its transform pipeline
(XTRM-1142). Measure the service's memory here, not under Vite: the same 15-pane fixture boots at
96 MiB behind `node server/serve.ts` and at 307 MiB behind `vite preview`. `PORT` and `HOST` move it;
`PORT=0` prints the bound origin.

`npm run preview` keeps the bundler in the loop. Its `/api` middleware comes from `server/plugin.ts`
(`threadsApi()` in `vite.config.ts`), so the dev server, the preview and the node entry all answer from
the same handler.

To take cold-load numbers for a serve, point the measurement script at it. It opens an empty cache,
navigates once, and reports the request count, the encoded bytes, and the time to the first message
bubble:

```bash
node scripts/load-check.mjs http://127.0.0.1:5199/ preview
```

Measured on 2026-11-26, 1440x900, real sessions, one cold load each:

| serve | requests | encoded bytes | JS | fonts | first message bubble |
|---|---|---|---|---|---|
| `npm run dev` | 75 | 15,505,647 | unbundled modules | 43,884 | 4,539 ms |
| `npm run preview` | 10 | 669,909 | 188,943 | 43,884 | 2,060 ms |

The remaining bytes in the preview row are the thread JSON (two `/api/thread` calls, 422 kB in that
session). That payload, not the bundle, is now the largest single cost of a cold load.

The build splits into a `react` chunk, a `markdown` chunk and the app chunk, and loads `AllEventsView`
on demand, so no chunk exceeds 500 kB. The shell's resize no longer pulls in motion-panels: it is
`src/shell/resizable.tsx`, 80 lines of pointer and keyboard code with the console's values. Fonts are
the two latin faces only (XTRM-1067).

Requirements: Linux (`/proc`), tmux, and pi sessions under `~/.pi/agent/sessions`.
The server binds to `127.0.0.1` only and has no authentication.
Discovery identifies this host by its machine hostname. Set `PI_VIEWER_HOST_ID` before starting
Threads to use a stable name such as the host's tailnet DNS name. Each discovered agent includes
that host ID, its tmux socket path, and the pane ID. The tmux server PID identifies its current
generation.
To display additional sockets from this machine, set `PI_VIEWER_TMUX_SOCKETS` to a JSON array
of absolute socket paths, for example `["/run/user/1000/threads-secondary.sock"]`. The default
socket is always included. Additional sockets provide read-only sessions. Existing actions use
the default socket.

The browser checks `GET /api/host` for stream support. A compatible server sends inventory and
changes over one `GET /api/stream` connection per browser tab. Selecting a thread adds its window
or pane scope to that connection. Reconnects resume the last thread revision and cursor, and the
viewer keeps the last snapshot read-only while it reconnects. Requests for old history and event
details use `/api/thread` and `/api/event`. The polling client path remains available for earlier
servers. `/api/health` reports the number of open streams.

## Sidebar

The left sidebar is a tree of tmux session > window > pane. Only panes that hold a pi or claude agent are
listed; windows and sessions without an agent are omitted. Session and window rows are one 28px line: the name, a small chevron right after it, and the agent count.
A window that holds a single pane has no row of its own: its pane sits directly under the session, and the
window name is in the pane's tooltip. Every row that speaks for a window carries a small host glyph before the
name: `monitor` when all its agents run on this machine, `server` when they run on another host, in the row's
chrome ink (XTRM-1155, for XTRM-1139; an absent host reads as this machine, and a window that mixes
hosts defers the glyph to its pane rows). A pane row is two lines (48px): the agent name, then the role, the runtime (`Claude` or `Pi`) and the repo. The role is plain text at the line's size; only Lead and Manager are bold and coloured (the thread view's role colours), with one
small static status dot on the right (idle, running, error; the server's `waiting` is a finished turn, so it
reads as idle, and no state is proven to "need attention"). The dark sidebar plane is `#181818`, a quiet step from the `#0d0d0d` viewport. Every level is a selectable scope (see Scope and URL below). The sidebar sits in the console's shell
(XTRM-1044, `src/shell`, `docs/design/console-shell-spike.md`): the Work / Agent switcher and the collapse button in a 44px header,
a drag-resizable plane (264px, 220 to 360, saved in localStorage `xtrm.console.layout.v1`), collapse to width 0 with the reopen
button in the top bar, and Ctrl/Cmd+B. On a narrow screen the sidebar is an overlay, closed by default, that closes on Escape,
on a click outside, or when a row is chosen; only the desktop open/width choice is persisted.

It is built from the console's primitives, not ReUI or shadcn Sidebar. The values (28px row, type ladder,
`--x-hover` selected fill, no accent marker) are
copied from `packages/xtrm-app` (`docs/design/console-ui-system.md` §3, §4.2, §4.3, §6, §11 and
`src/agent/AgentSidebar.tsx`, `src/ui/sidebar.tsx`, `src/ui/nav-rail.tsx`), except one deliberate narrowing: the
indent step is 0.75rem (the console's `INDENT_REM` is 1.25). `src/components/sidebar/geometry.ts`
names the source of each. The tree is keyboard operable (`role="tree"`, `aria-expanded`, roving focus; arrows,
Home, End, Enter, Space).

### Row menus and the "+" affordances (XTRM-1160)

Every sidebar row has a context menu: right-click, Shift+F10 or the ContextMenu key on a focused row, and a
500 ms long press on a phone, where it opens as a bottom sheet. The menus are data (`src/lib/menus.ts`,
unit-tested) rendered by one Base UI context menu (`src/components/sidebar/RowMenu.tsx`) in the console's
menu anatomy. That menu and Base UI are a lazy chunk (`MenuRow.tsx`): preloaded on idle, on the first pointer
or focus in the sidebar, or on the first gesture, which is replayed at its anchor once the chunk lands. In P1 they carry copy items (session name, `session:index` target, pane id, worktree path or
cwd, branch) and the Sessions header's Collapse all / Expand all; each row's create item is shown disabled
with "coming with launch (P2)". The Sessions header has an always-visible `+`; session rows and multi-pane
window rows show a `+` in the count slot on hover or focus (no layout shift); agent rows have none. Each `+`
is out of the tab order and disabled in P1. Design: `docs/design/xtrm-1078-session-lifecycle.md` §5.1-5.2.
Gate: `PI_VIEWER_URL=http://127.0.0.1:<own port>/ node scripts/row-menu-gate.mjs [screenshot-dir]`.

The server names its tmux server on every call (`-S`): `PI_VIEWER_TMUX_SOCKET` when set, else
`$TMUX_TMPDIR/tmux-<uid>/default` (or `/tmp`), never an inherited `$TMUX` (`server/tmux.ts`).

### New thread (XTRM-1163, XTRM-1165)

The Sessions header `+` and the header menu's New session (a new session), a session row's `+` and New window
(a new window in that session), a window row's `+` and Add pane to this window, an agent row's Add pane beside
(a pane in that window), `Ctrl+Alt+N` (or `N` outside a text field; the selected window, else a new session)
and the phone top-bar `+` open the New-thread draft (`src/components/NewThreadDraft.tsx`, state in
`src/lib/draft.ts`). Enter runs `POST /api/launch` (`server/launch.ts`): `xt <runtime> [name] --no-attach
--json` plus `--new-session`, `--window --session <s> [--window-name <n>]` or `--pane <s>:<w> --layout tiled`,
through execFile, with a child env built from an allowlist (`HOME PATH USER LANG TMUX_TMPDIR`, npm's
`node_modules/.bin` dropped from PATH) plus `XTRM_SESSION_SOCKET`, and never `TMUX`. A window or pane target
is checked against a fresh `tmux list-windows` first; a target that is gone is refused (409) and nothing
starts. Codex takes a new session only (CORE-2829) and is shown disabled with that reason. xt's placement
refusal codes (`pane_target_requires_session`, `window_requires_session`, `workers_requires_session`) read in
plain words on the launch card (`REFUSAL_TEXT`, `src/shared/launch.ts`). Each launch appends one line to
`~/.xtrm/state/pi-viewer/actions.jsonl` (`PI_VIEWER_AUDIT_FILE` overrides; the prompt is stored as length and
hash). The pickers read `GET /api/topology`, `/api/projects` and `/api/issues` (`server/pickers.ts`), and
`GET /api/repo?path=` (a read behind `hostVerdict` only: no write check, no audit line), which returns the
path's main checkout `{root}`, or 404 outside a git repo, for the Repo picker and the issue picker's project.
`/api/launch` refuses a `cwd` outside a git repo the same way, and runs xt in the `cwd`'s main checkout: xt
refuses to create a worktree from inside a linked one (XTRM-1173). The audit line's `cwd` is where xt ran and
`requestedCwd` the path the request named. The Repo picker lists and defaults to main checkouts only; a
remembered or typed linked worktree reads as its main checkout. The issue search copies the console's
functions (`src/lib/issue-search.ts`).
Gate, on a private tmux server only: `scripts/launch-gate.sh <own port> [screenshot-dir]`.
The sidebar draft row sits at the draft's placement (`src/lib/draft-row.ts`, XTRM-1168) and spins while the
launch runs; gate: `GATE_SCRIPT=scripts/draft-row-gate.mjs scripts/launch-gate.sh <own port> [screenshot-dir]`.
A launch from a linked worktree (XTRM-1173); gate: `GATE_SCRIPT=scripts/launch-cwd-gate.mjs scripts/launch-gate.sh <own port> [screenshot-dir]`.

### Close a thread (XTRM-1172)

Agent row ▸ Close thread… opens the close dialog (design note XTRM-1078 §5.4). `GET /api/worktree-status`
reads git state itself (`git status --porcelain=v2 --branch -z`), never through `xt worktree release
--dry-run`, which nudges the agent (CORE-2825). `POST /api/worktree-action` takes `commit-push`, `discard`,
`close` and `retry-close`. Commit and push is `add -A`, `commit -m`, `push -u origin <branch>`. Discard is
`restore --staged --worktree` and `clean -f` on exactly the listed files, every call with
`--literal-pathspecs`. Close is `xt worktree release --pane <id> --confirmed-by pi-viewer:<operator>` from
the main checkout, then `kill-pane` only after a release that removed the tree. Every action is refused while
the agent works. The close maps release's `--json` action (core CORE-2841; a non-zero exit with an outcome is
a result): `released` closes; `stopped-not-removed` reads "Agent stopped; worktree kept"; every other action
is a refusal shown verbatim. In the stopped state, Retry close (XTRM-1177) runs `xt worktree release
--worktree <tree> --confirmed-by pi-viewer:<operator>` on the tree the server recorded, never a client path.
It is refused while the pane's new agent works, and closes that agent after a removing retry. Every refused
retry returns the exact non-forced `git -C <main> worktree remove <tree>`. A pane whose worktree is a main
checkout is refused. One audit line per action.
Gate, on a private tmux server only: `scripts/close-gate.sh <own port> [screenshot-dir]`.

### Move (XTRM-1166)

Agent, window and session rows carry Move submenus (`src/lib/menus.ts`): Move to (a window, a new window in a
session, a new session), Move window to (a session, a new session) and Move window here. The destinations are
tmux's own windows from `/api/topology`. `POST /api/move` (`server/move.ts`) takes `{paneId | windowId, to}`,
re-reads tmux and the agents first, and runs `join-pane`, `break-pane` or `move-window`, each with `-S`. A new
session uses a placeholder window, which is addressed by `$id:@id` only. The route checks where the pane or
window landed, writes one audit line and answers with an undo body. The Undo toast shows for 5 s; Undo or
mod+z (outside text fields) moves it back. Gate, on a private tmux server only: `scripts/move-gate.sh <own port> [screenshot-dir]`.

### Agent graph (XTRM-1181)

The button left of the Sessions "+" (or `Ctrl+Alt+G` / `⌃⌥G`) opens the agent graph in the main pane:
who dispatched whom, read-only (design note `docs/design/xtrm-1181-agent-graph.md`). The URL carries
`view=graph`; Esc, the close button or Back returns to the thread. Discovery reads four more pane options in
its existing `list-panes` call (`@agent_parent_pane`, `@agent_dispatcher`, `@agent_holder`, `@agent_issue`),
and `/api/sessions` adds `parentPanes`: the live panes an agent names as its parent that run no agent, from the
same rows. `src/lib/agent-graph.ts` builds the forest: a solid edge when the parent pane is a live agent and the
child's dispatcher equals its holder, dashed when only the pane matches (a "dispatcher differs" badge when the
names disagree) or the parent is a shell or gone (a dashed ghost card), dotted and "inferred" when only the
dispatcher name matches exactly one live pane. Several or no name matches draw no edge. A loop of parents is
cut at the lowest pane id, with a "cycle" badge. `src/lib/graph-layout.ts` lays it out as a layered tree on
desktop and as an indented outline on the narrow layout (below 768px, the sidebar overlay breakpoint); there is no layout library, and the view is a lazy chunk.
Gate, on a private tmux server only: `scripts/graph-gate.sh <own port> [screenshot-dir]`.

### Browser gate

`scripts/sidebar-gate.mjs` checks the sidebar against a running viewer at 1440 and 390 wide, dark and light
(28px rows, no rails, scopes, URL, reload, keyboard, the console shell's width, drag limits, persistence and collapse, mobile overlay, no console errors or
warnings). It only clicks the UI. Usage: `PI_VIEWER_URL=http://127.0.0.1:5199/ node scripts/sidebar-gate.mjs [screenshot-dir]`;
set `PLAYWRIGHT_MODULE` and `CHROMIUM_PATH` if playwright or its browser are not installed here.

## Scope and URL

Each sidebar level is a scope, and the thread, All events, composer and @-mention list all follow it:

| click | scope | thread |
|---|---|---|
| a session row | session | the combined Channel of every agent in that tmux session (the default on a fresh page: `xx`, else the first session with agents) |
| a window row | window | only that window's agents, on the same settle-time timeline |
| a pane row | pane | one agent; the composer is addressed to it |

A row selects its scope; the chevron (or ArrowRight / ArrowLeft) expands and collapses. Enter and Space select the focused row.
The composer's **To** picker and the @-mention list show the agents of the scope (a window lists that window's
agents; a pane lists itself), and the composer addresses the pane itself, else the most recently active agent
of the scope. All events and its agent tabs show only the scope's agents. In a pane scope the pane's own
intercom cards stay, sent and received. The thread endpoint pages history for the selected window or pane.

The scope is in the URL, so a reload, a bookmark and Back/Forward keep it:

```
?s=xx                    session scope
?s=xx&w=%403             window scope (tmux window id @3, percent-encoded)
?s=xx&w=%403&p=%2527     pane scope: pane id %27, last seen in window @3
?h=laptop&s=xx&p=%2527   pane scope on host laptop
?h=laptop&t=%2Ftmp%2Fthreads.sock&s=xx&p=%2527   pane scope on a named socket
```

`p` needs a `%`-prefixed pane id and `w` a tmux window id (`@N`); old URLs with a numeric window index still
resolve once and are rewritten to the stable id. A malformed value is ignored and the URL degrades to the nearest
valid scope. A scope whose target has vanished falls back one level: a vanished pane to its window (the stable
window id is why the pane scope carries it), a vanished window to its session, a vanished session to the default.
A click on the sidebar adds a history entry; a fallback replaces the current one. Clicking the pane that is
already selected adds none (a pane is identified by its id; `w` is only where it was last seen), and Back or
Forward to a stale or invalid URL rewrites the address bar to the scope it resolved to.
An explicit `h` restricts the link to the named host. An explicit `t` selects a tmux socket by its path.
When the location is unavailable, the viewer keeps the link and reports the missing thread. A link
without either parameter opens on the local viewer's default socket.

Polls do not move the scope on a hiccup. The page-open URL is read only until a scope has resolved, so it never
replaces a later selection. A poll that finds no agent at all (an empty or failed discovery) changes nothing. A
scope whose target is absent is kept for two polls and degrades along the chain on the third consecutive absent
poll; if the target is back before that, nothing happened. Any poll counts: the 1.5 s thread poll and the 10 s discovery poll.

## Views

**Channel** is the default. It is a timeline: operator messages appear at their
send time, and each agent turn appears at the event that settles it (the final
assistant reply). A turn that is still running is always last. This keeps
overlapping agents in causal order when one prompt is sent while another agent
is still working. Tool calls, tool results, thinking, and notices are collapsed
under the final reply behind a chevron. The channel follows the active branch of
each session file, so rewound or compacted-away events stay out of the
conversation.

**All events** is a flat chronological inspection list. Each row is one raw
JSONL event with time, agent, kind, and a one-line summary. Select a row to see
the complete tool input, output, and raw JSON. Filter to one agent with the
quiet tabs above the list.

The composer sends to the selected agent pane with:

```bash
tmux send-keys -t <pane-id> -l -- <text>
tmux send-keys -t <pane-id> Enter
```

Newlines are flattened to spaces for this version. `@` opens an agent list.
The user message is appended optimistically and disappears when the matching
user event appears in the session file.

## Claude Code agents

A tmux pane that runs `claude` appears beside the pi panes with `provider: "claude"`.
The viewer reads the transcript under `<config>/projects/<cwd, non-alphanumerics as "-">/<session-id>.jsonl`
(`CLAUDE_CONFIG_DIR` of the claude process, else `~/.claude`). It never attaches.

Pane to transcript matching, in order:

1. **registry**: `<config>/sessions/<pid>.json` names the session id of that claude pid. The entry counts
   only when its `procStart` equals the process start time in `/proc/<pid>/stat`.
2. **newest-since-start**: otherwise the newest transcript in the cwd's project directory that was written
   after the process started and that no other pane or live claude process owns.

Transcript records are converted to the Pi event model in `server/claude.ts`: one assistant message spread
over several records becomes one event; each `tool_use` gets its own event and its `tool_result` pairs by
`tool_use_id`; `isSidechain` records are off-branch (All events only); hook and `<system-reminder>` user
records are meta; the `<cross-session-message>` envelope goes through `server/intercom.ts`; wire telemetry
(`api-request*`, `data-flow-*`, `mode`, …) is dropped. The pane name is the transcript's `custom-title`,
else `agent-name`, else the cwd basename plus the short session id.

A prompt typed into a busy pane is queued by Claude. `queue-operation` enqueue with content becomes a
queued operator row; `remove` plus a `queued_command` attachment of mode `prompt` updates that row in place
at the attachment time; `dequeue` plus a normal user record shows only the normal turn. A queued row carries
the `Queued` delivery mark, and its key does not change on delivery, so the bubble is never remounted.

Pi keeps steering and follow-up prompts in memory until it delivers them. Its transcript has no queue
record, so a prompt typed into a busy pi pane appears only on delivery, as a normal operator message.
The composer's optimistic row covers sends made from the viewer.

## Roles

The launcher records a role in the pane option `@agent_role`. The viewer reads it
with the pane list and shows a chip beside the agent name: **Manager** blue,
**Lead** green, **Worker** gray, each solid with white text. `coordinator` uses
the manager tone. Any other role (`debugger`, `executor`, `reviewer`, …) gets a
dimmed neutral chip; a pane with no role gets no chip. Nothing is inferred from
the session file, so a changed role appears on the next sessions poll.

## Agent messages

Peer traffic is not folded into tool activity. Pi's `SendMessage` tool, the
older `intercom` tool, and the legacy `intercom_sent` / `intercom_received`
custom entries become `intercom` events.

Incoming messages are recognised in both formats: the current
`<cross-session-message>` envelope used by Pi and Claude sessions, and the
older `**From <name>**` header. The full body is kept (up to 40,000
characters) and rendered as Markdown. The Channel card shows three rendered
lines with a `Show more` control; the full body remains available in the
expanded card and in All events.

A send's tool result is attached back to its card by tool call id. A failed
send stays in the thread: the card gets a red delivery mark and an inline
failure reason, instead of disappearing into the meta stream. Each card keeps
its own delivery state, including when one entry issued several messages. Successful delivery
gets a green check; a send without a result yet gets a muted check.

A sent message appears under the sender's reply. A received message appears
before the turn it triggered. When both sides of the same message are in the
channel, one card is shown: the send keeps its timestamp and position, and the
receiver supplies the message id. Matching uses the message id, or the agent
pair plus the normalised body within a 30-minute window (receivers can hold a
message while they finish a turn).

`uds:/run/user/1000/cc-socks/<pid>.sock` targets resolve to a name through
`~/.claude/sessions/<pid>.json`, so Pi-to-Claude traffic shows the Claude
session name instead of a socket path.

This version discovers pi panes only. Intercom messages that arrive in a pi
session are shown; a full Claude Code transcript channel is not included.

## Data model

1. `tmux list-panes -a` finds panes.
2. Each pane's process descendants are checked for a `pi` process.
3. The pi process cwd is encoded to the session directory format
   (`--home-user-dev-project--`) under `~/.pi/agent/sessions`.
4. The newest session file is used, or the file whose `session_info.name`
   matches the pane title.
5. Session JSONL is parsed incrementally. The active branch is the parentId
   chain from the last entry.
6. The browser reads the newest 150 turns first, then polls sequentially with
   `since=<cursor>&revision=<id>`; a poll returns only new or changed events.
   `limit` bounds a window and `before=<cursor>` loads the previous page. The
   client never starts a poll while one is in flight and backs off after a slow
   response (5 s over 800 ms, 10 s over 2 s). All-event detail is loaded on
   demand.

Each agent transcript is normalized once and then updated entry-by-entry
(Claude's in-place entry mutation is tracked by entry revision). The session
cache keeps a sorted event list and one monotonic cursor per event, so an
unchanged poll is a few bytes. A revision change (server restart, file shrink,
agent set change) makes the client reload the window instead of merging across
a broken cursor space. The Channel payload omits meta events; the inspection
payload carries summaries only (and a 160-character intercom prefix for pairing).
JSON responses are gzip-compressed when the client accepts it. Event detail is
served from the window the server already holds: an expand re-reads that event's
source bytes by offset and normalizes them on the spot, so it costs one bounded
read and no extra copy, and a record that moved since it was read is reported as
missing rather than shown as someone else's bytes.

## Retention bounds

A transcript can be hundreds of megabytes and grows while the viewer reads it. The
server does not hold a whole transcript. Two environment variables bound it, and both
are read on every call, so a host can be tuned without a code change:

| Variable | Shipped default | Meaning |
| --- | --- | --- |
| `THREADS_TAIL_BYTES` | `1048576` (1 MiB) | Bytes of the transcript tail parsed into the visible window. |
| `THREADS_CACHE_BYTES` | `134217728` (128 MiB) | Global ledger budget for every cached chunk and projection, all agents and all sessions, with LRU eviction. |

The visible window is the tail plus any pages the browser asked for with
`before=<cursor>`; older pages are re-read from disk on demand and are never pinned.
A record too large for the window cannot be rendered: the page names it (`skipped`) and
`GET /api/health` counts it under `cache.skipped`, both read from one per-file
accumulation, so for the same file a page and `/api/health` cannot disagree. The process
total also counts files no page shows, so it can be the larger of the two. Two
figures there can be floors rather than counts: when a gap between records is wider than
the 64 MiB scan cap its boundaries are unreachable, so the gap is booked as one record
with the cap as its minimum length. A probe that cannot read the byte near a booked record
marks the same flag: the count then says what could be proved, not what an unread record
might hold. The page then carries `skipped.partial: true` and prints "at least" in front
of both figures, and `/api/health` reports the same floor, so an operator reading the
numbers knows a gap may hold more records than it says. The
reader steps back over a run of such records one record boundary at a time, so a
history page keeps making progress behind the run instead of stopping after a fixed
number of attempts; a page answers "end of history" only when no readable record is
left behind the cursor.
An activation row in the specialists panel reads a tail window like everything else.
When the activation transcript is longer than one window, the row prints its turn count
and token spend as lower bounds (`10+ turns`), and it reads the worktree from the file's
first `session` record, which no tail window holds. The same marker covers a header the
server could not reach: when the file is larger than the 512 KiB header read and no
`session` record appears inside it, the row is marked partial too, so a missing worktree
reads as "not in the part we read", never as "this activation has none". Opening the
activation reads the whole file.
`GET /api/health` reports `rss`, `cache.bytes`, `cache.budget`, per-file chunk count,
and p50/p95 for the discovery, transcript-delta, specialists-join and serialise stages,
so retention is observable from a running host.

Measured cost of a seeded eight-pane host (one 90.9 MB Claude transcript plus seven Pi
transcripts, 200.5 MiB total, twelve rounds per pass, RSS read from `VmRSS` in
`/proc/self/status`):

| Tail | Ledger | Peak RSS | Thread p50 / p95 |
| --- | --- | --- | --- |
| 4 MiB | 256 MiB | 441.3 MiB | not recorded |
| 4 MiB | 128 MiB | 435.5 MiB | not recorded |
| 1 MiB | 96 MiB | 390.6 MiB | — / 296 ms (thrash) |
| 1 MiB | 128 MiB | 231.5 MiB | 3.6 / 18.8 ms |

Peak RSS is the one figure in that table that depends on the host as well as on the code:
repeated runs of this workload across the branch read between 225 and 245 MiB, so the row
above is one pointed measurement and not a best case. The thread p95 moves with it (17–59
ms across runs); p50 stays within 3–13 ms because it does not see the queue.

Both variables are validated the same way: a value that is not a whole number of bytes
and at least `4096` is refused, named once on stderr with the value that was set, and
raised to `4096`. An unset or empty variable uses the shipped default. The rule matters
because a smaller window cannot hold a record: it would render an empty thread with no
trace of why.

The 1 MiB tail with the 128 MiB ledger is the shipped pair because it is the only
measured row under the 400 MB per-host ceiling that keeps the thread p95 flat. Reproduce
a row by pinning both variables for the run:

```bash
cd packages/threads
THREADS_TAIL_BYTES=1048576 THREADS_CACHE_BYTES=134217728 \
  node scripts/measure-retention.mjs ~/.claude/projects/<project>/<session>.jsonl \
  --panes 8 --port 5210 --iterations 12 --pi <a.jsonl>,<b.jsonl>,<c.jsonl>,<d.jsonl>,<e.jsonl>,<f.jsonl>,<g.jsonl>
```

The operator's per-host ceiling (currently 400 MB RSS with eight panes) outranks the
design-time defaults above: set the variables to the smaller pair when a host must stay
below a tighter ceiling.

## Layout

```
server/
  api.ts        HTTP routes, payload shaping, send-keys
  discover.ts   tmux panes -> pi processes -> session files
  intercom.ts   agent-message normalisation (Pi and Claude envelopes)
  peers.ts      Claude/Pi socket address resolution
  session.ts    incremental JSONL parsing and event normalisation
  thread-cache.ts  agent/session caches, cursors and turn paging
  plugin.ts     Vite dev/preview middleware
src/
  components/   channel, all-events, composer, activity disclosure, primitives
  lib/          api client, turn grouping, formatting, details
  shared/       wire types
```

UI primitives follow the shadcn AI Elements chat patterns (`Message`,
`MessageScroller`, `Bubble`, `Collapsible`) and use the `--x-*` console tokens
from `packages/xtrm-app/src/styles.css`.

## Writes are same-origin only

Two routes change something: `POST /api/send` types into a pane and `POST /api/stop` interrupts one.
Both are a security boundary, so `server/guard.ts` refuses anything that did not come from this
machine's own viewer, with a `403`:

- the body must be `Content-Type: application/json`, which a form, a link, an image or a
  `mode: "no-cors"` fetch cannot send;
- `Sec-Fetch-Site`, when the browser sends it, must be `same-origin` or `none`;
- `Origin`, when present, must name a loopback host.

Every `/api` route — reads included — also requires `Host` to be `127.0.0.1`, `localhost` or `[::1]`,
with an optional port. A page on another domain can be rebound to 127.0.0.1 after it loads, so its
requests then look same-origin; they still carry `Host: that-domain`, which this check refuses, so a
rebound page cannot read transcripts either (XTRM-1109 round 2).

The loopback bind, Vite's host check and CORS do not stop a *simple* cross-origin write, which is why
the routes check the request itself (XTRM-1109). Control characters are stripped from sent text before
it reaches `tmux send-keys`, and every line-break form — `CR`, `LF`, `CRLF`, runs of them — collapses to
one space, because a lone `CR` handed to `send-keys -l` submits the prompt early. A refused write logs
one `console.warn` with its reason. On top of that, a transcript that
vanishes or turns unreadable degrades to that one agent instead of failing every route, and both
thread caches are pruned against each discovery so they track what is running.

CI: `.github/workflows/threads.yml` runs `npm ci`, `npm run typecheck`, `npm test` and
`npm run build` for changes under this package.

## Checks

```bash
npm test
npm run typecheck
npm run build
npm run test:anchor
npm run test:follow
npm run test:flicker   # send → echo must reuse one bubble
npm run test:queue     # queued prompt → delivered keeps one row
npm run test:stop      # Stop while working sends one /api/stop, Esc on an empty box does the same
npm run test:mermaid   # a ```mermaid fence draws, in tokens only; a broken fence keeps its source
npm run test:docs      # every design-doc styles.css citation lands on the CSS it names
npm run measure:load http://127.0.0.1:5199/   # cold-load numbers, see Run
```

`npm run test:docs` checks `styles.css` citations in `docs/design/DESIGN.md`,
`docs/design/palette-console.md`, and `docs/design/tokens.md`. A cited range must exist, start on CSS,
and contain a token or selector named on the same line when that line names one. The check validates
the citation target. Compare the documented values with the stylesheet separately (XTRM-1180).

`npm run test:mermaid` runs the app with a mocked API and a reply carrying seven fences: a flowchart, a
journey, a sequence and a deliberately over-wide flowchart that draw, two that declare their own fill
(`classDef … fill:#fde8e8` and a dark counterpart), one carrying a `%%{init}%%` directive that tries to
replace `themeCSS` with a magenta fill and switch the theme, and one mermaid cannot parse. The variety is there on
purpose — a journey and a sequence paint through their own renderer stylesheets, so a gate that draws only
a flowchart never sees their colours; and a drawing narrower than the lane never exercises the scroll box.
At 1440 and 390 wide, dark and light, it asserts that every parsable fence draws with its own labels inside
the code frame's one-line meta row; that the frames the *theme* painted carry no colour outside the
document's token set (frames are classified by measuring their paints, not by their position in the
fixture) and that no gradient appears; that a theme switch redraws all of them against the new tokens and
never withdraws an old drawing while it does; that the same holds in the Console and Desktop palettes;
that every label reads at 4.5:1 or better on the fill actually painted behind it — including the two frames
where the reply supplies its own fill and the theme cannot colour the label; that no diagram label is under
`11px`; that the broken fence keeps its source with a quiet note and never leaves an empty box; that the
**wide** drawing scrolls inside its own box — `scrollWidth` beyond `clientWidth`, computed
`overflow-x: auto`, and a `scrollLeft` that actually reaches the far edge, which is what distinguishes
scrolling from a clipped picture; that the directive's magenta appears in no drawing (the render's
`secure` list drops the directive's `themeCSS` and `theme` before the draw); and that the console stays
clean. The visual rule it enforces is
DESIGN.md §6.6a and §2 principle 1.

`npm test` covers the ordering invariant (settle anchors, pending last, stable
ties), intercom pairing, and the incremental/earlier page merge. `npm run test:anchor` starts an isolated Vite
instance on port 5198 with a deterministic fixture and drives headless Chromium
to prove that a poll growing or appending content above the viewport does not
move the reader's anchor, and that the bottom stays pinned. `npm run test:flicker`
sends into a mocked thread and fails if the optimistic bubble is removed and
re-added when the transcript echo arrives. `npm run test:queue` drives a mocked
Claude queue: a queued row must show the Queued mark, keep the same DOM node when
the attachment arrives, and show once. `npm run test:stop` mocks the send path and
proves the stop ruling (XTRM-1088): a working target offers Stop, one click and one
Esc on the empty box each send exactly one `/api/stop` for the target's own pane, and
an idle target offers none; the server-side mapping (`send-keys … Escape`, listed
panes only) is unit-tested in `test/stop.test.ts`, so no check here can reach a pane. Both need the Playwright Chromium download
(`npx playwright install chromium`).

Live API checks:

```bash
curl -s http://127.0.0.1:5199/api/sessions
curl -s 'http://127.0.0.1:5199/api/thread?session=xx&meta=1'
curl -s 'http://127.0.0.1:5199/api/thread?session=xx&limit=5'
curl -s 'http://127.0.0.1:5199/api/thread?session=xx&since=<cursor>&revision=<id>'
```
